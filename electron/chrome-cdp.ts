/**
 * 轻量 CDP（Chrome DevTools Protocol）客户端：用 Node 自带 WebSocket 连接真实 Chrome，
 * 提供浏览器级（上下文/标签管理）与页面级（evaluate / 输入 / DOM / Cookie）两类会话。
 *
 * 不依赖任何第三方库，只使用 Electron 主进程自带的 WebSocket 与 fetch（均已验证可用）。
 */

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface TargetInfo {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

export interface NetworkCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  session?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
}

interface CreateTargetResult {
  targetId: string;
}

/** 底层 WebSocket 封装：命令编号 → Promise，事件走 EventTarget 风格订阅。 */
export class CdpConnection {
  private ws: WebSocket | null = null;
  private nextId = 0;
  private readonly pending = new Map<number, PendingCall>();
  private readonly listeners = new Map<string, Set<(params: unknown) => void>>();
  private opened: Promise<void>;
  private resolveOpened!: () => void;
  private rejectOpened!: (error: Error) => void;

  constructor(readonly wsUrl: string) {
    this.opened = new Promise<void>((resolve, reject) => {
      this.resolveOpened = resolve;
      this.rejectOpened = reject;
    });
  }

  async connect(): Promise<void> {
    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;
    ws.addEventListener("open", () => this.resolveOpened());
    ws.addEventListener("message", (event) => this.handleMessage(event));
    ws.addEventListener("error", () => this.rejectOpened(new Error(`CDP 连接失败：${this.wsUrl}`)));
    ws.addEventListener("close", () => this.handleClose());
    await this.opened;
  }

  private handleMessage(event: MessageEvent): void {
    const raw = typeof event.data === "string" ? event.data : String(event.data ?? "");
    if (!raw) return;
    let message: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: unknown };
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }

    if (typeof message.id === "number") {
      const call = this.pending.get(message.id);
      if (!call) return;
      this.pending.delete(message.id);
      if (message.error) {
        call.reject(new Error(message.error.message || "CDP 命令失败"));
      } else {
        call.resolve(message.result);
      }
      return;
    }

    if (message.method) {
      const set = this.listeners.get(message.method);
      if (set) {
        for (const listener of set) listener(message.params);
      }
    }
  }

  private handleClose(): void {
    for (const call of this.pending.values()) {
      call.reject(new Error("CDP 连接已关闭"));
    }
    this.pending.clear();
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.ws!.send(JSON.stringify({ id, method, params }));
    });
  }

  on(method: string, listener: (params: unknown) => void): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    set.add(listener);
    return () => {
      set!.delete(listener);
    };
  }

  close(): void {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

/** 通过 HTTP 端点查询/操作调试端口（打开标签、列出目标、关标签）。 */
export async function httpGetJson<T = unknown>(url: string): Promise<T> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`CDP HTTP ${response.status}: ${url}`);
  return (await response.json()) as T;
}

export async function browserWsUrl(port: number): Promise<string> {
  const version = await httpGetJson<{ webSocketDebuggerUrl?: string }>(`http://127.0.0.1:${port}/json/version`);
  if (!version.webSocketDebuggerUrl) throw new Error("Chrome 未返回浏览器级 WebSocket 地址");
  return version.webSocketDebuggerUrl;
}

export async function listTargets(port: number): Promise<TargetInfo[]> {
  return httpGetJson<TargetInfo[]>(`http://127.0.0.1:${port}/json/list`);
}

export async function waitForTarget(port: number, targetId: string, timeoutMs = 15000): Promise<TargetInfo> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const targets = await listTargets(port);
    const target = targets.find((item) => item.id === targetId && item.webSocketDebuggerUrl);
    if (target) return target;
    if (Date.now() >= deadline) throw new Error(`等待标签页就绪超时：${targetId}`);
    await sleep(200);
  }
}

export async function closeTarget(port: number, targetId: string): Promise<void> {
  await fetch(`http://127.0.0.1:${port}/json/close/${targetId}`).catch(() => undefined);
}

/** 浏览器级会话：创建/销毁隔离上下文、新建标签页。 */
export class BrowserSession {
  private readonly connection: CdpConnection;

  constructor(readonly port: number, wsUrl: string) {
    this.connection = new CdpConnection(wsUrl);
  }

  async connect(): Promise<void> {
    await this.connection.connect();
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.connection.send<T>(method, params);
  }

  async createBrowserContext(): Promise<string> {
    const result = await this.send<{ browserContextId: string }>("Target.createBrowserContext", {});
    return result.browserContextId;
  }

  async disposeBrowserContext(browserContextId: string): Promise<void> {
    await this.send("Target.disposeBrowserContext", { browserContextId }).catch(() => undefined);
  }

  /**
   * 在指定上下文里新建标签页，返回可独立通信的 PageSession。
   * 传入 proxyAuth 时先用 about:blank 建页、启用代理鉴权后再导航到目标地址，
   * 避免目标页面首个请求在鉴权未就绪时就被 407 打回。
   */
  async createPage(
    browserContextId: string | undefined,
    url: string,
    background = false,
    proxyAuth?: { username: string; password: string }
  ): Promise<PageSession> {
    const initialUrl = proxyAuth ? "about:blank" : url;
    let result: CreateTargetResult;
    try {
      // 优先复用该上下文已有窗口（newWindow:false）。新建隐身上下文尚无窗口时会报
      // "no browser is open"，此时回退到 newWindow:true 为其创建第一个窗口。
      result = await this.send<CreateTargetResult>("Target.createTarget", {
        url: initialUrl,
        browserContextId,
        newWindow: false,
        background
      });
    } catch (error) {
      if (String(error instanceof Error ? error.message : error).includes("no browser is open")) {
        result = await this.send<CreateTargetResult>("Target.createTarget", {
          url: initialUrl,
          browserContextId,
          newWindow: true,
          background
        });
      } else {
        throw error;
      }
    }
    const target = await waitForTarget(this.port, result.targetId);
    const page = new PageSession(this.port, target.id, target.webSocketDebuggerUrl!);
    await page.connect();
    await page.enable();
    if (proxyAuth) {
      await page.enableProxyAuth(proxyAuth.username, proxyAuth.password);
      await page.navigate(url);
    }
    return page;
  }

  close(): void {
    this.connection.close();
  }
}

/** 页面级会话：在单个标签页上执行脚本、派发输入、操作 DOM 与 Cookie。 */
export class PageSession {
  private readonly connection: CdpConnection;

  constructor(
    readonly port: number,
    readonly targetId: string,
    wsUrl: string
  ) {
    this.connection = new CdpConnection(wsUrl);
  }

  async connect(): Promise<void> {
    await this.connection.connect();
  }

  async enable(): Promise<void> {
    await this.connection.send("Page.enable", {});
    await this.connection.send("Runtime.enable", {});
    await this.connection.send("DOM.enable", {});
  }

  /** 覆盖该页面的时区为指定 IANA 时区（与操作系统时区无关，用于跟随代理出口 IP）。 */
  async setTimezone(timezone: string): Promise<void> {
    await this.connection.send("Emulation.setTimezoneOverride", { timezoneId: timezone });
  }

  /**
   * 让页面自动应答代理的鉴权挑战（407）。
   *
   * Fetch.enable 不带 patterns 会拦截所有请求（requestPaused），必须逐个
   * continueRequest 放行，否则主文档请求会永远暂停、Page.navigate 也无法返回。
   * handleAuthRequests 则让鉴权挑战走 authRequired 事件，这里只接管代理挑战并
   * 回填凭据，网站自身的登录挑战交回浏览器默认流程。
   */
  async enableProxyAuth(username: string, password: string): Promise<void> {
    await this.connection.send("Fetch.enable", { handleAuthRequests: true });
    this.connection.on("Fetch.requestPaused", (params) => {
      const p = params as { requestId?: string; responseStatusCode?: number; responseErrorReason?: string };
      if (!p.requestId) return;
      const atResponseStage = p.responseStatusCode !== undefined || p.responseErrorReason !== undefined;
      const method = atResponseStage ? "Fetch.continueResponse" : "Fetch.continueRequest";
      void this.connection.send(method, { requestId: p.requestId }).catch(() => undefined);
    });
    this.connection.on("Fetch.authRequired", (params) => {
      const p = params as { requestId?: string; authChallenge?: { source?: string } };
      if (!p.requestId) return;
      const response =
        p.authChallenge?.source === "Proxy"
          ? { response: "ProvideCredentials", username, password }
          : { response: "Default" };
      void this.connection
        .send("Fetch.continueWithAuth", { requestId: p.requestId, authChallengeResponse: response })
        .catch(() => undefined);
    });
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.connection.send<T>(method, params);
  }

  on(method: string, listener: (params: unknown) => void): () => void {
    return this.connection.on(method, listener);
  }

  /** 在页面里求值一段脚本并取回值。默认 awaitPromise + returnByValue。 */
  async evaluate<T = unknown>(
    expression: string,
    options: { awaitPromise?: boolean } = {}
  ): Promise<T> {
    const result = await this.connection.send<{
      result: { type: string; value?: T; subtype?: string };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression,
      awaitPromise: options.awaitPromise ?? true,
      returnByValue: true,
      userGesture: true
    });
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception?.description || result.exceptionDetails.text || "脚本执行异常";
      throw new Error(`页面脚本异常：${detail}`);
    }
    return result.result.value as T;
  }

  async navigate(url: string): Promise<void> {
    await this.connection.send("Page.navigate", { url });
  }

  /** 等待 document 完整加载；interactive 时 SPA 可能仍在 hydration，不能作为可交互就绪信号。 */
  async waitForLoad(timeoutMs = 45000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const state = await this.evaluate<string>(
        `document.readyState`,
        { awaitPromise: false }
      ).catch(() => "loading");
      if (state === "complete") return;
      if (Date.now() >= deadline) throw new Error("页面加载超时");
      await sleep(300);
    }
  }

  async navigateAndWait(url: string, timeoutMs = 30000): Promise<void> {
    await this.navigate(url);
    await this.waitForLoad(timeoutMs);
  }

  async mouseClick(x: number, y: number): Promise<void> {
    await this.connection.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await this.connection.send("Input.dispatchMouseEvent", {
      type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1
    });
    await this.connection.send("Input.dispatchMouseEvent", {
      type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1
    });
  }

  /** 派发一次按键（keyDown/keyUp 成对）。modifiers 用 DOM 位掩码：1=Alt 2=Ctrl 4=Meta 8=Shift。 */
  async keyEvent(
    type: "keyDown" | "keyUp",
    key: string,
    options: { code?: string; windowsVirtualKeyCode?: number; modifiers?: number } = {}
  ): Promise<void> {
    await this.connection.send("Input.dispatchKeyEvent", {
      type,
      key,
      code: options.code ?? key,
      windowsVirtualKeyCode: options.windowsVirtualKeyCode ?? key.charCodeAt(0),
      nativeVirtualKeyCode: options.windowsVirtualKeyCode ?? key.charCodeAt(0),
      modifiers: options.modifiers ?? 0
    });
  }

  async keyPress(key: string, options: { code?: string; modifiers?: number } = {}): Promise<void> {
    const code = options.code ?? key;
    const modifiers = options.modifiers ?? 0;
    await this.keyEvent("keyDown", key, { code, modifiers });
    await this.keyEvent("keyUp", key, { code, modifiers });
  }

  async insertText(text: string): Promise<void> {
    await this.connection.send("Input.insertText", { text });
  }

  /** 向页面里第一个匹配选择器的 file input 注入本地文件（用于上传参考图）。 */
  async setFileInputFiles(selector: string, filePaths: string[]): Promise<boolean> {
    const documentResult = await this.connection.send<{ root: { nodeId: number } }>(
      "DOM.getDocument",
      { depth: -1, pierce: true }
    );
    const inputs = await this.connection.send<{ nodeIds: number[] }>("DOM.querySelectorAll", {
      nodeId: documentResult.root.nodeId,
      selector
    });
    if (!inputs.nodeIds.length) return false;
    await this.connection.send("DOM.setFileInputFiles", {
      nodeId: inputs.nodeIds[0],
      files: filePaths
    });
    return true;
  }

  /** 读取该标签页所在上下文（隔离上下文）里的 Cookie。 */
  async getCookies(urls?: string[]): Promise<NetworkCookie[]> {
    const result = await this.connection.send<{ cookies: NetworkCookie[] }>("Storage.getCookies", {
      ...(urls ? { urls } : {})
    });
    return result.cookies;
  }

  async setCookies(cookies: NetworkCookie[]): Promise<void> {
    await this.connection.send("Storage.setCookies", { cookies });
  }

  /** 该上下文中清空指定域的 Cookie（配合重新登录）。 */
  async clearCookies(urls?: string[]): Promise<void> {
    const cookies = await this.getCookies(urls);
    await this.connection.send("Storage.clearCookies", {
      ...(urls ? { urls } : {})
    }).catch(async () => {
      // 不支持批量 clear 时逐条删除。
      for (const cookie of cookies) {
        await this.connection.send("Network.deleteCookies", {
          name: cookie.name,
          domain: cookie.domain,
          path: cookie.path
        }).catch(() => undefined);
      }
    });
  }

  /** 只断开 CDP 连接、保留标签页打开（用于「打开登录页后交给用户操作」）。 */
  detach(): void {
    this.connection.close();
  }

  async close(): Promise<void> {
    await closeTarget(this.port, this.targetId);
    this.connection.close();
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
