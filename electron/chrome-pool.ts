/**
 * ChromePool：用真实 Chrome 执行 Gemini，每个 Gemini 账号一个独立的持久 profile。
 *
 * - 隔离：每账号一个 `--user-data-dir` 持久 profile，Cookie/localStorage 完全隔离。
 * - 持久：登录态直接存在 profile 的 Cookie 数据库里，跨 Chrome / 应用重启天然保留，
 *   不再依赖「Cookie 快照 + 回灌」（Google 会拒绝回灌的会话 Cookie）。
 * - 指纹：同一真实 Chrome 引擎，canvas/WebGL/UA/屏幕一致。
 * - 代理：启动时按全局 geminiProxyUrl 注入 `--proxy-server`。
 * - 懒加载：账号首次使用时才拉起对应 Chrome；退出应用时统一关闭。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { app } from "electron";
import log from "electron-log/main.js";
import {
  BrowserSession,
  PageSession,
  browserWsUrl,
  sleep,
  type NetworkCookie
} from "./chrome-cdp.js";
import { GEMINI_PROXY_BYPASS, validateGeminiProxyUrl } from "./gemini-proxy.js";
import { authUrlForAppType, hasLoginSessionCookies } from "./app-site.js";
import type { Account, AppSettings } from "./types.js";

/**
 * 在真实 Chrome 页面上下文里（经 `--proxy-server` 走代理出口）请求公开 IP 地理库，
 * 取回代理出口 IP 对应的 IANA 时区。依次尝试多个来源，任一成功即返回，全部失败返回 null。
 * 请求必须放进页面执行，才会走该账号 Chrome 的代理；主进程直连会拿到本机 IP 的时区。
 */
const TIMEZONE_RESOLVE_SCRIPT = `(async () => {
  var endpoints = [
    { url: "https://ipapi.co/json/", get: function (j) { return j && typeof j.timezone === "string" && j.timezone ? j.timezone : null; } },
    { url: "https://ipinfo.io/json", get: function (j) { return j && typeof j.timezone === "string" && j.timezone ? j.timezone : null; } },
    { url: "https://ipwho.is/", get: function (j) { return j && j.timezone && typeof j.timezone.id === "string" && j.timezone.id ? j.timezone.id : null; } }
  ];
  for (var i = 0; i < endpoints.length; i++) {
    var ep = endpoints[i];
    try {
      var res = await fetch(ep.url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) continue;
      var data = await res.json();
      var tz = ep.get(data);
      if (tz) return tz;
    } catch (e) {}
  }
  return null;
})()`;

interface AccountChrome {
  child: ChildProcess;
  port: number;
  browser: BrowserSession;
  headless: boolean;
  proxyAuth?: { username: string; password: string };
  /** 该账号代理出口 IP 对应时区的解析结果（惰性解析一次，失败缓存为 null）。 */
  timezonePromise?: Promise<string | null>;
}

function findChromeExecutable(): string | null {
  const candidates = [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe") : "",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe"
  ].filter(Boolean);
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/** 从 profile 目录读取 Chrome 实际分配的调试端口（--remote-debugging-port=0 时动态分配）。 */
async function readDebugPort(profileDir: string): Promise<number | null> {
  try {
    const content = await fs.readFile(path.join(profileDir, "DevToolsActivePort"), "utf8");
    const port = Number(content.trim().split(/\r?\n/)[0]);
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

export class ChromePool {
  private settings: AppSettings | null = null;
  private readonly instances = new Map<number, AccountChrome>();
  private readonly profilesDir: string;

  constructor() {
    this.profilesDir = path.join(app.getPath("userData"), "chrome-pool", "profiles");
  }

  async init(settings: AppSettings): Promise<void> {
    this.settings = settings;
  }

  get ready(): boolean {
    return true;
  }

  private profileDir(accountId: number): string {
    return path.join(this.profilesDir, String(accountId));
  }

  private async isUp(port: number): Promise<boolean> {
    try {
      await browserWsUrl(port);
      return true;
    } catch {
      return false;
    }
  }

  private async stopChrome(accountId: number, instance: AccountChrome): Promise<void> {
    this.instances.delete(accountId);
    const exited = new Promise<void>((resolve) => instance.child.once("exit", () => resolve()));
    try {
      instance.child.kill();
    } catch {
      // ignore
    }
    instance.browser.close();
    await Promise.race([exited, sleep(3000)]);
  }

  private async ensureChrome(account: Account, headless = !this.settings?.showExecutorWindow): Promise<AccountChrome> {
    const existing = this.instances.get(account.id);
    if (existing && (await this.isUp(existing.port))) {
      if (existing.headless === headless) return existing;
      await this.stopChrome(account.id, existing);
    } else if (existing) {
      this.instances.delete(account.id);
      existing.browser.close();
    }
    return this.launchAccountChrome(account, headless);
  }

  /** 登录检测和 Cookie 写入复用已有实例，避免把用户正在登录的有头浏览器切回无头。 */
  private async ensureChromeForBackgroundTask(account: Account): Promise<AccountChrome> {
    const existing = this.instances.get(account.id);
    return this.ensureChrome(account, existing?.headless ?? !this.settings?.showExecutorWindow);
  }

  private async launchAccountChrome(account: Account, headless: boolean): Promise<AccountChrome> {
    const chrome = findChromeExecutable();
    if (!chrome) throw new Error("未找到 Chrome / Edge 可执行文件，无法用真实浏览器执行 Gemini");

    const profile = this.profileDir(account.id);
    await fs.mkdir(profile, { recursive: true });

    // 关键：--remote-debugging-port 会让 Chrome 158 把 navigator.webdriver 置为 true，
    // Google 登录据此拒绝（「此浏览器或应用可能不安全」）。用 AutomationControlled 关掉该标记。
    // 其余 --disable-* 精简掉，让浏览器指纹尽量接近普通 Chrome，降低被风控的概率。
    const args = [
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-blink-features=AutomationControlled",
      "--window-size=1320,860",
      "about:blank"
    ];

    let proxyAuth: { username: string; password: string } | undefined;
    if (this.settings) {
      const proxy = validateGeminiProxyUrl(this.settings.geminiProxyUrl);
      if (proxy.ok) {
        // --proxy-server 不接受凭据（Chromium 会报 net::ERR_NO_SUPPORTED_PROXIES），
        // 只注入 host:port，凭据在页面创建时通过 CDP 鉴权挑战回填。
        args.push(`--proxy-server=${proxy.rules}`);
        args.push(`--proxy-bypass-list=${GEMINI_PROXY_BYPASS}`);
        if (proxy.username !== undefined && proxy.password !== undefined) {
          proxyAuth = { username: proxy.username, password: proxy.password };
        }
      }
    }

    // 任务默认无头执行；真实浏览器登录始终使用有头模式。
    if (headless) args.push("--headless=new");

    log.info(`启动 Gemini 账号 ${account.id} 的真实 Chrome（独立 profile，${headless ? "无头" : "有头"}）`);
    const child = spawn(chrome, args, { stdio: "ignore" });
    child.on("exit", (code, signal) => {
      log.warn(`账号 ${account.id} Chrome 进程退出 code=${code} signal=${signal}`);
      const instance = this.instances.get(account.id);
      if (instance && instance.child === child) this.instances.delete(account.id);
    });
    child.on("error", (error) => log.error(`账号 ${account.id} Chrome 启动失败:`, error.message));

    const port = await this.waitForDebugPort(profile, 30000);
    const browser = new BrowserSession(port, await browserWsUrl(port));
    await browser.connect();

    const instance: AccountChrome = { child, port, browser, headless, proxyAuth };
    this.instances.set(account.id, instance);
    log.info(`账号 ${account.id} Chrome 已就绪，端口 ${port}`);
    return instance;
  }

  private async waitForDebugPort(profileDir: string, timeoutMs: number): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const port = await readDebugPort(profileDir);
      // 文件可能残留上次进程的旧端口（旧 Chrome 已退出），必须校验端口确实响应才返回。
      if (port && (await this.isUp(port))) return port;
      if (Date.now() > deadline) throw new Error("Chrome 启动超时（未生成可用调试端口）");
      await sleep(200);
    }
  }

  /**
   * 解析该账号代理出口 IP 的时区并记忆为 Promise：并发调用共享同一次解析，
   * 每个 Chrome 会话只解析一次，失败解析为 null 后不再重试（下次启动 Chrome 再解析）。
   */
  private resolveTimezone(account: Account, instance: AccountChrome): Promise<string | null> {
    if (!instance.timezonePromise) {
      instance.timezonePromise = this.lookupTimezone(instance).catch((error) => {
        log.warn(`Gemini 账号 ${account.id} 时区解析失败，沿用操作系统时区：`, error instanceof Error ? error.message : error);
        return null;
      });
    }
    return instance.timezonePromise;
  }

  /** 用临时后台标签页执行地理库请求（走代理出口 IP），返回 IANA 时区字符串或 null。 */
  private async lookupTimezone(instance: AccountChrome): Promise<string | null> {
    const page = await instance.browser.createPage(undefined, "about:blank", true, instance.proxyAuth);
    try {
      const timezone = await Promise.race([
        page.evaluate<string>(TIMEZONE_RESOLVE_SCRIPT),
        sleep(15000).then(() => null)
      ]);
      return typeof timezone === "string" && /^[A-Za-z][A-Za-z0-9_+./-]*$/.test(timezone) ? timezone : null;
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  /** 创建标签页并应用账号时区覆盖（时区跟随代理出口 IP，而非操作系统）。 */
  private async createPage(account: Account, instance: AccountChrome, url: string, background: boolean): Promise<PageSession> {
    const timezone = await this.resolveTimezone(account, instance);
    const page = await instance.browser.createPage(undefined, url, background, instance.proxyAuth);
    if (timezone) {
      await page.setTimezone(timezone).catch((error) => {
        log.warn(`Gemini 账号 ${account.id} 应用时区 ${timezone} 失败：`, error instanceof Error ? error.message : error);
      });
    }
    return page;
  }

  /** 在账号的独立 Chrome 里打开一个标签页（调用方负责关闭）。 */
  async openPage(account: Account, url: string): Promise<PageSession> {
    const instance = await this.ensureChrome(account);
    return this.createPage(account, instance, url, false);
  }

  /** 打开一个有头标签页并断开 CDP（标签页保留给用户操作，如登录）。 */
  async openDetachedTab(account: Account, url: string): Promise<void> {
    const instance = await this.ensureChrome(account, false);
    const page = await this.createPage(account, instance, url, false);
    page.detach();
  }

  /** 按登录 Cookie 组合判断账号是否已登录（用后台标签页，不抢焦点、不产生可见标签页）。 */
  async detectLogin(account: Account): Promise<boolean> {
    try {
      const instance = await this.ensureChromeForBackgroundTask(account);
      const page = await this.createPage(account, instance, authUrlForAppType(account.appType), true);
      try {
        const cookies = await page.getCookies();
        return hasLoginSessionCookies(account.appType, cookies.map((cookie) => cookie.name));
      } finally {
        await page.close().catch(() => undefined);
      }
    } catch (error) {
      log.warn(`检测 Gemini 账号 ${account.id} 登录状态失败：`, error instanceof Error ? error.message : error);
      return false;
    }
  }

  /** 向账号的持久 profile 写入一组 Cookie（导入浏览器导出的 JSON 时使用）。 */
  async setContextCookies(account: Account, cookies: NetworkCookie[]): Promise<number> {
    const instance = await this.ensureChromeForBackgroundTask(account);
    const page = await this.createPage(account, instance, authUrlForAppType(account.appType), true);
    try {
      await page.setCookies(cookies);
      return cookies.length;
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  /** 清空账号登录态：关闭其 Chrome 并删除 profile。 */
  async resetAccount(account: Account): Promise<void> {
    const instance = this.instances.get(account.id);
    if (instance) {
      try {
        instance.child.kill();
      } catch {
        // ignore
      }
      instance.browser.close();
      this.instances.delete(account.id);
    }
    await fs.rm(this.profileDir(account.id), { recursive: true, force: true }).catch(() => undefined);
  }

  async shutdown(): Promise<void> {
    for (const instance of this.instances.values()) {
      try {
        instance.child.kill();
      } catch {
        // ignore
      }
      instance.browser.close();
    }
    this.instances.clear();
  }
}
