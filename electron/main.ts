import http, { type IncomingMessage, type Server, type ServerResponse } from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { app, BrowserWindow, ipcMain, session, shell } from "electron";
import log from "electron-log/main.js";
import { AppDatabase } from "./database.js";
import { DoubaoExecutor } from "./executor.js";
import { GeminiImageExecutor } from "./gemini-image-executor.js";
import { toPublicApiRequest } from "./public-api.js";
import { normalizeGenerateInput, normalizeReferenceImagePaths } from "./input-contract.js";
import { normalizeImageAspectRatioInput } from "./image-input-contract.js";
import { buildFingerprintPreloadScript } from "./fingerprint.js";
import {
  appTypeLabel,
  authUrlForAppType,
  chatUrlForAppType,
  hasLoginSessionCookies,
  loginCookieReForAppType
} from "./app-site.js";
import { GEMINI_PROXY_BYPASS, validateGeminiProxyUrl } from "./gemini-proxy.js";
import { ChromePool } from "./chrome-pool.js";
import type { NetworkCookie } from "./chrome-cdp.js";
import type {
  Account,
  AccountCreateInput,
  AccountUpdateInput,
  ApiRequest,
  ApiServerStatus,
  AppSettings,
  AppSettingsUpdateInput,
  CookieImportResult,
  DoubaoModel,
  GenerateRequestBody,
  ImageRequest
} from "./types.js";
import { getImage } from "./image-store.js";
import { resolveCleanVideoUrl } from "./watermark.js";

const MAX_REFERENCE_IMAGES = 10;
const MAX_REFERENCE_IMAGE_BYTES = 5 * 1024 * 1024;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

let mainWindow: BrowserWindow | null = null;
let db: AppDatabase;
let executor: DoubaoExecutor;
let imageExecutor: GeminiImageExecutor;
let apiServer: LocalApiServer;
let chromePool: ChromePool;

// 为每个账号的 partition session 应用固定的设备指纹（UA + 基础硬件参数），
// 并为 Gemini 账号应用全局专用代理。每个 persist: partition 拥有独立 session，
// 因此指纹按账号隔离、互不相同。timezone / locale / language 保持 Chromium 默认。
const fingerprintPreloadDir = path.join(app.getPath("userData"), "fingerprint-preloads");

/** Gemini 账号必须先有可用代理，否则拒绝直连。 */
function applyGeminiProxyForAccount(ses: Electron.Session, settings: AppSettings): void {
  const validation = validateGeminiProxyUrl(settings.geminiProxyUrl);
  if (!validation.ok) throw new Error(validation.error);
  ses.setProxy({ proxyRules: validation.rules, proxyBypassRules: GEMINI_PROXY_BYPASS });
}

/** 从当前配置里解析代理凭据（http/https 代理才有），用于应答 Electron 会话的 407 挑战。 */
function geminiProxyCredentials(): { username: string; password: string } | null {
  const validation = validateGeminiProxyUrl(db.getSettings().geminiProxyUrl);
  if (!validation.ok || validation.username === undefined || validation.password === undefined) return null;
  return { username: validation.username, password: validation.password };
}

async function applyAccountSession(account: Account): Promise<void> {
  const settings = db.getSettings();
  const ses = session.fromPartition(account.partition);
  if (account.appType === "gemini") {
    applyGeminiProxyForAccount(ses, settings);
  }
  ses.setUserAgent(account.userAgent);
  const preloadPath = path.join(fingerprintPreloadDir, `${account.id}.cjs`);
  await fs.mkdir(fingerprintPreloadDir, { recursive: true });
  await fs.writeFile(preloadPath, buildFingerprintPreloadScript(account, { aggressive: settings.aggressiveFingerprint }), "utf-8");
  ses.setPreloads([preloadPath]);
}

/** 将当前全局 Gemini 代理应用到所有已存在的 Gemini 账号 Session。 */
function applyProxyToGeminiSessions(): void {
  const settings = db.getSettings();
  for (const account of db.listAccounts()) {
    if (account.appType !== "gemini") continue;
    const ses = session.fromPartition(account.partition);
    const validation = validateGeminiProxyUrl(settings.geminiProxyUrl);
    if (validation.ok) {
      ses.setProxy({ proxyRules: validation.rules, proxyBypassRules: GEMINI_PROXY_BYPASS });
    }
    // 未配置或非法时保持现状，不静默改成直连；新的 Gemini 窗口/任务会 fail-fast。
  }
}

// 在某些环境下（例如 npm-run-all + cross-env 的并行组合）
// VITE_DEV_SERVER_URL 不会被传到 electron 子进程，导致主窗口回落到
// `loadFile(dist/index.html)` 而显示空白。这里加一个兜底：环境变量缺失时，
// 探测 5173 端口是否被 Vite 占用，仍然当作 dev 模式加载。
async function probeViteDevServer(host = "127.0.0.1", port = 5173, timeoutMs = 500): Promise<string | null> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let done = false;
    const finish = (url: string | null) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(url);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(`http://${host}:${port}`));
    socket.once("error", () => finish(null));
    socket.once("timeout", () => finish(null));
  });
}

const envUrl = process.env.VITE_DEV_SERVER_URL;
const probedUrl = envUrl && envUrl.trim().length > 0 ? envUrl : await probeViteDevServer();
const isDev = Boolean(probedUrl);
if (isDev) {
  process.env.VITE_DEV_SERVER_URL = probedUrl!;
}

// 默认后台运行：主窗口照常创建但不显示，本地 API、额度重置与后台任务执行不受影响。
// 需要打开界面做配置或调试时，显式传 --show-window 或设置 DOUBAO_SHOW_WINDOW=1/true。
const SHOW_WINDOW_FLAG = "--show-window";
const envShowWindow = ["1", "true"].includes((process.env.DOUBAO_SHOW_WINDOW ?? "").trim().toLowerCase());
const showWindowAtStartup = envShowWindow || process.argv.includes(SHOW_WINDOW_FLAG);

class LocalApiServer {
  private server: Server | null = null;
  private status: ApiServerStatus = {
    version: app.getVersion(),
    enabled: false,
    running: false,
    port: 0,
    url: null,
    message: "未启动"
  };

  constructor(
    private readonly database: AppDatabase,
    private readonly requestExecutor: DoubaoExecutor,
    private readonly imageRequestExecutor: GeminiImageExecutor
  ) {}

  async applySettings(settings: AppSettings) {
    await this.stop();

    this.status = {
      version: app.getVersion(),
      enabled: settings.apiServiceEnabled,
      running: false,
      port: settings.apiPort,
      url: null,
      message: settings.apiServiceEnabled ? "启动中" : "已关闭"
    };

    if (!settings.apiServiceEnabled) return this.status;

    this.server = http.createServer((request, response) => {
      void this.handleRequest(request, response);
    });

    await new Promise<void>((resolve) => {
      this.server!.once("error", (error) => {
        this.status = {
          version: app.getVersion(),
          enabled: true,
          running: false,
          port: settings.apiPort,
          url: null,
          message: `启动失败：${error.message}`
        };
        resolve();
      });

      this.server!.listen(settings.apiPort, "127.0.0.1", () => {
        this.status = {
          version: app.getVersion(),
          enabled: true,
          running: true,
          port: settings.apiPort,
          url: `http://127.0.0.1:${settings.apiPort}`,
          message: "运行中"
        };
        resolve();
      });
    });

    return this.status;
  }

  async stop() {
    if (!this.server) return;
    await new Promise<void>((resolve) => {
      this.server!.close(() => resolve());
    });
    this.server = null;
  }

  getStatus() {
    return this.status;
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse) {
    const requestUrl = new URL(request.url || "/", "http://127.0.0.1");
    const settings = this.database.getSettings();

    try {
      if (request.method === "OPTIONS") {
        sendJson(response, 204, null);
        return;
      }

      if (request.method === "GET" && requestUrl.pathname === "/health") {
        sendJson(response, 200, {
          ok: true,
          service: "doubao-account-pool",
          api: this.getStatus()
        });
        return;
      }

      // 图片结果 URL 直接可访问（无需鉴权），用于 OpenAI 兼容接口返回的 url 字段。
      const imageFileMatch = requestUrl.pathname.match(/^\/v1\/images\/files\/([^/]+)$/);
      if (request.method === "GET" && imageFileMatch) {
        const stored = getImage(decodeURIComponent(imageFileMatch[1]));
        if (!stored) {
          sendJson(response, 404, { error: "image not found" });
          return;
        }
        response.writeHead(200, {
          "Content-Type": stored.contentType || "image/jpeg",
          "Cache-Control": "no-store",
          "Access-Control-Allow-Origin": "*"
        });
        response.end(stored.bytes);
        return;
      }

      if (!isAuthorized(request, settings.apiKey)) {
        sendJson(response, 401, { error: "Unauthorized" });
        return;
      }

      if (request.method === "GET" && requestUrl.pathname === "/api/accounts") {
        sendJson(response, 200, { accounts: this.database.listAccounts() });
        return;
      }

      if (request.method === "POST" && requestUrl.pathname === "/api/generate") {
        const requestId = `doubao-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
        const body = await readGenerateRequest(request, requestId);
        // 入参一律先过契约：multipart/JSON 都会把字段变成字符串，脏值不能流进队列。
        const input = normalizeGenerateInput(body, {
          defaultModel: settings.defaultModel,
          maxReferenceImages: MAX_REFERENCE_IMAGES
        });
        if (!input.ok) {
          sendJson(response, 400, { error: input.error });
          return;
        }
        const { model, prompt } = input.value;

        const referenceImagePath = await prepareReferenceImage(body, requestId);
        // 契约里没传参考图列表时退回单张字段，保持既有行为。
        const referenceImagePaths = input.value.referenceImagePaths.length
          ? input.value.referenceImagePaths
          : (referenceImagePath ? [referenceImagePath] : []);
        const account = settings.executorEnabled
          ? this.database.reserveAvailableAccount(model)
          : this.database.findAvailableAccount(model);
        const cost = model === "seedance_2_0_mini" ? settings.miniCost : settings.fastCost;

        if (!account) {
          const failed = this.database.createApiRequest({
            requestId,
            source: input.value.source,
            model,
            status: "failed",
            message: "没有可用账号，或该模型剩余额度不足",
            prompt,
            referenceImagePath,
            referenceImagePaths,
            removeWatermark: true,
            callbackUrl: input.value.callbackUrl,
            duration: input.value.duration,
            aspectRatio: input.value.aspectRatio
          });
          this.database.appendOperationLog({
            requestId,
            action: "分配账号",
            status: "failed",
            message: failed.message
          });
          notifyDataChanged();
          void postCallback(failed);
          sendJson(response, 409, toPublicApiRequest(failed));
          return;
        }

        this.database.deductQuota(account.id, model);
        const created = this.database.createApiRequest({
          requestId,
          source: input.value.source,
          model,
          accountId: account.id,
          status: "accepted",
          message: settings.executorEnabled
            ? `已接收，已预扣 ${cost} 额度，已进入执行队列`
            : `已接收，已预扣 ${cost} 额度，自动执行已关闭`,
          prompt,
          referenceImagePath,
          referenceImagePaths,
          removeWatermark: true,
          callbackUrl: input.value.callbackUrl,
          duration: input.value.duration,
          aspectRatio: input.value.aspectRatio
        });
        if (settings.executorEnabled) {
          this.requestExecutor.enqueue(created.requestId);
        }
        this.database.appendOperationLog({
          requestId,
          accountId: account.id,
          action: "接收接口请求",
          status: "success",
          message: created.message
        });
        notifyDataChanged();
        void postCallback(created);
        sendJson(response, 202, toPublicApiRequest(created));
        return;
      }

      // OpenAI 兼容图片生成接口：POST /v1/images/generations
      if (request.method === "POST" && requestUrl.pathname === "/v1/images/generations") {
        const body = await readJsonBody<Record<string, unknown>>(request);
        const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
        if (!prompt) {
          sendOpenAiError(response, 400, "prompt is required", "invalid_request_error");
          return;
        }

        const n = body.n === undefined ? 1 : Number(body.n);
        if (!Number.isInteger(n) || n < 1) {
          sendOpenAiError(response, 400, "n must be a positive integer", "invalid_request_error");
          return;
        }
        if (n > 1) {
          sendOpenAiError(response, 400, "n > 1 is not supported (single image per request)", "invalid_request_error");
          return;
        }

        const responseFormat = body.response_format === "b64_json" ? "b64_json" : "url";
        const ratioResult = normalizeImageAspectRatioInput({ size: body.size, aspect_ratio: body.aspect_ratio });
        if (!ratioResult.ok) {
          sendOpenAiError(response, 400, ratioResult.error, "invalid_request_error");
          return;
        }

        const requestId = `gemini-${randomUUID().replaceAll("-", "").slice(0, 16)}`;

        // 参考图：支持 OpenAI 风格 `image`（字符串 / 字符串数组 / [{url}]）与项目字段
        // referenceImagePath / referenceImagePaths / referenceImageUrl，统一落地为本机路径。
        let referenceImagePaths: string[];
        try {
          referenceImagePaths = await resolveImageReferencePaths(body, requestId);
        } catch (error) {
          sendOpenAiError(response, 400, errorMessageOf(error), "invalid_request_error");
          return;
        }

        if (!settings.executorEnabled) {
          sendOpenAiError(response, 503, "后台自动执行未开启", "server_error");
          return;
        }

        const account = this.database.reserveAvailableImageAccount();
        if (!account) {
          sendOpenAiError(response, 503, "没有可用的 Gemini 账号，或剩余额度不足", "server_error");
          return;
        }

        this.database.deductImageQuota(account.id);
        const created = this.database.createImageRequest({
          requestId,
          source: "openai-images",
          model: "gemini_image",
          accountId: account.id,
          status: "accepted",
          message: referenceImagePaths.length
            ? `已接收（含 ${referenceImagePaths.length} 张参考图），进入图片执行队列`
            : "已接收，进入图片执行队列",
          prompt,
          referenceImagePaths,
          callbackUrl: null,
          aspectRatio: ratioResult.aspectRatio
        });
        this.imageRequestExecutor.enqueue(requestId);
        this.database.appendOperationLog({
          requestId,
          accountId: account.id,
          action: "接收图片接口请求",
          status: "success",
          message: created.message
        });
        notifyDataChanged();

        let finished: ImageRequest;
        try {
          finished = await waitForImageCompletion(
            this.database,
            requestId,
            Math.max(60, settings.generationTimeoutSeconds) * 1000
          );
        } catch (error) {
          sendOpenAiError(response, 500, errorMessageOf(error), "server_error");
          return;
        }

        if (finished.status !== "success") {
          sendOpenAiError(response, 500, finished.message || "图片生成失败", "server_error");
          return;
        }

        const data: Array<{ url?: string; b64_json?: string }> = [];
        for (const rel of finished.outputImagePaths) {
          const id = rel.split("/").filter(Boolean).pop() || rel;
          const stored = getImage(id);
          if (!stored) continue;
          if (responseFormat === "b64_json") {
            data.push({ b64_json: stored.bytes.toString("base64") });
          } else {
            data.push({ url: `http://127.0.0.1:${settings.apiPort}${rel}` });
          }
        }

        if (!data.length) {
          sendOpenAiError(response, 500, "图片结果缺失", "server_error");
          return;
        }

        sendJson(response, 200, { created: Math.floor(Date.now() / 1000), data });
        return;
      }

      const recoveryMatch = requestUrl.pathname.match(/^\/api\/requests\/([^/]+)\/retry-result$/);
      if (request.method === "POST" && recoveryMatch) {
        const requestId = decodeURIComponent(recoveryMatch[1]);
        const apiRequest = this.database.getApiRequest(requestId);
        if (!apiRequest) {
          sendJson(response, 404, { error: "request not found" });
          return;
        }
        if (!apiRequest.accountId) {
          sendJson(response, 409, { error: "request has no assigned account" });
          return;
        }
        this.requestExecutor.enqueueRecovery(requestId);
        this.database.appendOperationLog({
          requestId,
          accountId: apiRequest.accountId,
          action: "恢复视频结果",
          status: "info",
          message: "已进入结果恢复队列，不会重新提交视频生成"
        });
        sendJson(response, 202, {
          requestId,
          status: "accepted",
          message: "已进入结果恢复队列，不会重新提交视频生成"
        });
        return;
      }

      if (request.method === "GET" && requestUrl.pathname.startsWith("/api/requests/")) {
        const requestId = decodeURIComponent(requestUrl.pathname.replace("/api/requests/", ""));
        const apiRequest = this.database.getApiRequest(requestId);
        if (!apiRequest) {
          sendJson(response, 404, { error: "request not found" });
          return;
        }
        sendJson(response, 200, toPublicApiRequest(apiRequest));
        return;
      }

      if (request.method === "POST" && requestUrl.pathname === "/api/watermark/parse") {
        const body = await readJsonBody<{ url?: string }>(request);
        const sourceUrl = body.url?.trim();
        if (!sourceUrl) {
          sendJson(response, 400, { error: "url is required" });
          return;
        }
        try {
          const cleanVideoUrl = await resolveCleanVideoUrl(settings, sourceUrl);
          recordOperation(null, null, "独立去水印解析", "success", "已验证真实 MP4 地址", sourceUrl);
          sendJson(response, 200, {
            status: "success",
            message: "去水印 MP4 地址已验证",
            cleanVideoUrl,
            outputVideoPath: null
          });
        } catch (error) {
          recordOperation(
            null,
            null,
            "独立去水印解析",
            "failed",
            error instanceof Error ? error.message : "去水印解析失败",
            sourceUrl
          );
          sendJson(response, 422, {
            status: "failed",
            message: error instanceof Error ? error.message : "去水印解析失败",
            cleanVideoUrl: null,
            outputVideoPath: null
          });
        }
        return;
      }

      sendJson(response, 404, { error: "not found" });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Unknown error";
      sendJson(response, 500, { error: message });
    }
  }
}

function createMainWindow(show = showWindowAtStartup) {
  mainWindow = new BrowserWindow({
    width: 1298,
    height: 760,
    minWidth: 980,
    minHeight: 640,
    // 构造时就设为隐藏，避免启动瞬间闪一下窗口。
    show,
    title: "豆包账号池接口服务",
    webPreferences: {
      preload: path.join(__dirname, "preload/preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  if (isDev) {
    void mainWindow.loadURL(process.env.VITE_DEV_SERVER_URL!);
  } else {
    void mainWindow.loadFile(path.join(__dirname, "../dist/index.html"));
  }
}

async function createAccountWindow(accountId: number) {
  const account = db.getAccount(accountId);
  if (!account) throw new Error("Account not found");

  // 应用该账号固定的设备指纹与（Gemini 的）代理，与 partition 一一对应。
  await applyAccountSession(account);

  const siteLabel = appTypeLabel(account.appType);
  const titleName = account.remark || account.name;
  const win = new BrowserWindow({
    width: 1320,
    height: 860,
    title: `${siteLabel} - ${titleName}`,
    webPreferences: {
      partition: account.partition,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  void win.loadURL(chatUrlForAppType(db.getSettings(), account.appType));
}

async function detectLoginStatus(accountId: number) {
  const account = db.getAccount(accountId);
  if (!account) throw new Error("Account not found");

  const activeRequest =
    db.listApiRequests(1000).some((request) =>
      request.accountId === accountId && (request.status === "accepted" || request.status === "running")
    ) ||
    db.listImageRequests(1000).some((request) =>
      request.accountId === accountId && (request.status === "accepted" || request.status === "running")
    );

  if (account.appType === "gemini") {
    // 账号正在执行图片任务时跳过登录检测：检测会新开标签页读 Cookie，会打断生成中的页面。
    if (activeRequest) {
      return db.updateAccount({ id: accountId, currentStatus: "busy" });
    }
    const hasSessionCookie = await chromePool.detectLogin(account);
    return db.updateAccount({
      id: accountId,
      loginStatus: hasSessionCookie ? "logged_in" : "logged_out",
      currentStatus: hasSessionCookie ? "idle" : "login_required"
    });
  }

  const accountSession = session.fromPartition(account.partition);
  const cookies = await accountSession.cookies.get({ url: authUrlForAppType(account.appType) });

  // 真正登录后才会写入的会话标识 cookie（未登录状态不含这些）。
  // 豆包/Dola 共用字节跳动的 passport 体系。
  const hasSessionCookie = hasLoginSessionCookies(account.appType, cookies.map((c) => c.name));

  return db.updateAccount({
    id: accountId,
    loginStatus: hasSessionCookie ? "logged_in" : "logged_out",
    currentStatus: hasSessionCookie
      ? activeRequest
        ? "busy"
        : "idle"
      : "login_required"
  });
}

async function detectAllLoginStatuses() {
  const accounts = db.listAccounts();
  for (const account of accounts) {
    await detectLoginStatus(account.id);
  }
  return db.listAccounts();
}

async function clearAccountSession(accountId: number) {
  const account = db.getAccount(accountId);
  if (!account) throw new Error("Account not found");

  if (account.appType === "gemini") {
    await chromePool.resetAccount(account);
    return db.updateAccount({
      id: accountId,
      loginStatus: "logged_out",
      currentStatus: "login_required"
    });
  }

  const accountSession = session.fromPartition(account.partition);
  await accountSession.clearStorageData();
  await accountSession.clearCache();
  return db.updateAccount({
    id: accountId,
    loginStatus: "logged_out",
    currentStatus: "login_required"
  });
}

// —— 系统浏览器登录 + Cookie 回灌 ——
//
// Google 会拦截"嵌入在其他应用中"的浏览器（Electron 内嵌窗口即属此类），站内
// Google 登录因此不可用。绕法：用系统真实浏览器完成登录，再把该站点的 Cookie
// 导回这个账号自己的隔离分区，之后自动化执行仍走 Electron 窗口，不受影响。

/** 常见 Cookie 导出工具（EditThisCookie / Cookie Editor 等）的单条记录。 */
interface ExportedCookie {
  name?: unknown;
  value?: unknown;
  domain?: unknown;
  path?: unknown;
  secure?: unknown;
  httpOnly?: unknown;
  expirationDate?: unknown;
  sameSite?: unknown;
  session?: unknown;
  hostOnly?: unknown;
}

/** 把导出记录的字段名统一成小写键。不同导出工具大小写不一（value / Value），必须兼容。 */
function normalizeCookieKeys(entry: Record<string, unknown>): ExportedCookie {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(entry)) {
    out[key.toLowerCase()] = val;
  }
  return out as ExportedCookie;
}

function normalizeSameSite(value: unknown): "unspecified" | "no_restriction" | "lax" | "strict" {
  const raw = String(value ?? "").toLowerCase();
  if (raw === "no_restriction" || raw === "none") return "no_restriction";
  if (raw === "lax") return "lax";
  if (raw === "strict") return "strict";
  return "unspecified";
}

/** 由 domain 反推 cookies.set 必需的 url；domain 常带前导点（.dola.com）。 */
function urlForCookieDomain(domain: string, cookiePath: string): string | null {
  const host = domain.replace(/^\./, "").trim();
  if (!host) return null;
  const safePath = cookiePath.startsWith("/") ? cookiePath : "/";
  try {
    return new URL(`https://${host}${safePath}`).toString();
  } catch {
    return null;
  }
}

/**
 * 解析导入文本。支持 Cookie 导出工具的 JSON 数组，
 * 也容忍 { cookies: [...] } 包裹，以及单条对象。
 */
function parseExportedCookies(raw: string): ExportedCookie[] {
  const text = raw.trim();
  if (!text) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Cookie 内容不是合法 JSON，请粘贴从浏览器导出的 JSON 数组");
  }
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { cookies?: unknown[] } | null)?.cookies)
      ? (parsed as { cookies: unknown[] }).cookies
      : [parsed];
  return list
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
    .map(normalizeCookieKeys);
}

/** 把导出的 Cookie（EditThisCookie 格式）转成 CDP Network.Cookie。 */
function toNetworkCookie(entry: ExportedCookie): NetworkCookie | null {
  const name = typeof entry.name === "string" ? entry.name : "";
  const value = typeof entry.value === "string" ? entry.value : "";
  const domain = typeof entry.domain === "string" ? entry.domain : "";
  if (!name || !value || !domain) return null;

  const rawExpiry = typeof entry.expirationDate === "number" ? entry.expirationDate : null;
  const expires = rawExpiry !== null && entry.session !== true
    ? (rawExpiry > 1e12 ? Math.round(rawExpiry / 1000) : Math.round(rawExpiry))
    : undefined;

  const sameSiteMap: Record<string, "Strict" | "Lax" | "None"> = {
    no_restriction: "None",
    none: "None",
    lax: "Lax",
    strict: "Strict"
  };
  const rawSameSite = String(entry.sameSite ?? "").toLowerCase();

  const cookie: NetworkCookie = {
    name,
    value,
    domain,
    path: typeof entry.path === "string" && entry.path ? entry.path : "/",
    secure: entry.secure === true,
    httpOnly: entry.httpOnly === true
  };
  if (expires !== undefined) cookie.expires = expires;
  if (entry.session === true) cookie.session = true;
  if (sameSiteMap[rawSameSite]) cookie.sameSite = sameSiteMap[rawSameSite];
  return cookie;
}

/** Gemini 账号：把 Cookie 写入真实浏览器的隔离上下文，并快照持久化。 */
async function importGeminiCookies(account: Account, raw: string): Promise<CookieImportResult> {
  const entries = parseExportedCookies(raw);
  if (entries.length === 0) throw new Error("没有解析到任何 Cookie");

  const cookies = entries
    .map(toNetworkCookie)
    .filter((cookie): cookie is NetworkCookie => cookie !== null);

  if (cookies.length === 0) {
    throw new Error("Cookie 全部写入失败，请确认导出的 JSON 里每条都有非空的 name、value、domain");
  }

  await chromePool.setContextCookies(account, cookies);
  const loggedIn = await chromePool.detectLogin(account);

  return {
    imported: cookies.length,
    failed: entries.length - cookies.length,
    domains: [...new Set(cookies.map((cookie) => cookie.domain))].sort(),
    loginStatus: loggedIn ? "logged_in" : "logged_out",
    sessionCookieNames: [...new Set(
      cookies.filter((cookie) => /^(?:SID|__Secure-[13]PSID)$/i.test(cookie.name)).map((cookie) => cookie.name)
    )].sort()
  };
}

/** 把导入的 Cookie 写入该账号的隔离分区，并重新检测登录状态。 */
async function importAccountCookies(accountId: number, raw: string): Promise<CookieImportResult> {
  const account = db.getAccount(accountId);
  if (!account) throw new Error("Account not found");

  if (account.appType === "gemini") {
    return importGeminiCookies(account, raw);
  }

  const entries = parseExportedCookies(raw);
  if (entries.length === 0) throw new Error("没有解析到任何 Cookie");

  const accountSession = session.fromPartition(account.partition);
  const domains = new Set<string>();
  let imported = 0;
  let failed = 0;

  for (const entry of entries) {
    const name = typeof entry.name === "string" ? entry.name : "";
    const value = typeof entry.value === "string" ? entry.value : "";
    // name 和 value 必须都非空。空 value 的 Cookie 写进去也无效，
    // 还会让"导入成功"的假象掩盖真实问题（曾因导出工具用 "Value" 大写键踩过）。
    if (!name || !value) {
      failed += 1;
      continue;
    }
    const domain = typeof entry.domain === "string" ? entry.domain : "";
    const cookiePath = typeof entry.path === "string" && entry.path ? entry.path : "/";
    const url = urlForCookieDomain(domain, cookiePath);
    if (!url) {
      failed += 1;
      continue;
    }

    const details: Electron.CookiesSetDetails = {
      url,
      name,
      value,
      path: cookiePath,
      secure: entry.secure === true,
      httpOnly: entry.httpOnly === true,
      sameSite: normalizeSameSite(entry.sameSite)
    };
    if (domain) {
      // hostOnly=true 表示该 Cookie 只属于这个主机（domain 不带前导点）；
      // 否则补上前导点变成域 Cookie，子域名（www.dola.com）也能收到。
      details.domain = entry.hostOnly === true || domain.startsWith(".")
        ? domain
        : `.${domain}`;
    }

    // expirationDate：Chrome 扩展导出的是秒，少数工具给毫秒，这里统一成秒。
    // 会话 Cookie（没有 expirationDate，或 export 工具标了 session:true）在 Electron 里
    // 不会跨重启持久化，导致「导入后当前可用、一重启登录就失效」。这里给这类 Cookie
    // 补一个远期过期时间（1 年），让登录状态能跨重启保留；Google 侧的短期 Cookie
    // 之后会由页面自行刷新，不受影响。
    const rawExpiry = typeof entry.expirationDate === "number" ? entry.expirationDate : null;
    if (rawExpiry !== null && entry.session !== true) {
      details.expirationDate = rawExpiry > 1e12 ? Math.round(rawExpiry / 1000) : Math.round(rawExpiry);
    } else {
      details.expirationDate = Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60;
    }

    try {
      await accountSession.cookies.set(details);
      imported += 1;
      if (domain) domains.add(domain.replace(/^\./, ""));
    } catch {
      failed += 1;
    }
  }

  if (imported === 0) {
    throw new Error(
      `Cookie 全部写入失败（${failed} 条）。请确认导出的 JSON 里每条都有非空的 name 和 value 字段`
    );
  }

  // 回读分区，确认登录凭证 Cookie 是否真的落地（诊断"导入成功但仍未登录"）。
  const written = await accountSession.cookies.get({ url: authUrlForAppType(account.appType) });
  const sessionCookieNames = written
    .filter((cookie) => loginCookieReForAppType(account.appType).test(cookie.name))
    .map((cookie) => cookie.name);

  const updated = await detectLoginStatus(accountId);
  return {
    imported,
    failed,
    domains: [...domains].sort(),
    loginStatus: updated.loginStatus,
    sessionCookieNames: [...new Set(sessionCookieNames)].sort()
  };
}

function registerIpc() {
  ipcMain.handle("accounts:list", () => db.listAccounts());
  ipcMain.handle("accounts:create", (_event, input?: AccountCreateInput | string) => {
    const account = db.createAccount(typeof input === "string" ? { remark: input } : input || {});
    recordOperation(null, account.id, "创建账号", "success", `已创建 ${account.partition}`);
    return account;
  });
  ipcMain.handle("accounts:update", (_event, input: AccountUpdateInput) => {
    const account = db.updateAccount(input);
    recordOperation(null, account.id, "修改账号设置", "success", "已保存账号备注和额度设置");
    return account;
  });
  ipcMain.handle("accounts:set-enabled", (_event, id: number, enabled: boolean) => {
    const account = db.setAccountEnabled(id, Boolean(enabled));
    recordOperation(null, id, "修改账号状态", "success", enabled ? `已启用 ${account?.partition || id}` : `已禁用 ${account?.partition || id}`);
    return account;
  });
  ipcMain.handle("accounts:delete", async (_event, id: number) => {
    const account = db.getAccount(id);
    await clearAccountSession(id);
    db.deleteAccount(id);
    recordOperation(null, id, "删除账号", "success", `已删除 ${account?.partition || id}`);
    return true;
  });
  ipcMain.handle("accounts:open", async (_event, id: number) => {
    const account = db.getAccount(id);
    await createAccountWindow(id);
    const siteLabel = account ? appTypeLabel(account.appType) : "账号";
    recordOperation(null, id, `打开${siteLabel}窗口`, "success", `已打开独立${siteLabel}窗口`);
  });
  ipcMain.handle("accounts:relogin", async (_event, id: number) => {
    await clearAccountSession(id);
    const account = db.getAccount(id);
    await createAccountWindow(id);
    const siteLabel = account ? appTypeLabel(account.appType) : "账号";
    recordOperation(null, id, "重新登录账号", "success", `已清空登录状态并打开${siteLabel}登录窗口`);
    return true;
  });
  // 在系统默认浏览器里打开该账号站点的登录页，绕开 Google 对嵌入式浏览器的封堵。
  ipcMain.handle("accounts:open-external-login", async (_event, id: number) => {
    const account = db.getAccount(id);
    if (!account) throw new Error("Account not found");
    const url = chatUrlForAppType(db.getSettings(), account.appType);
    await shell.openExternal(url);
    const siteLabel = appTypeLabel(account.appType);
    recordOperation(null, id, `系统浏览器登录${siteLabel}`, "success", `已在系统浏览器打开 ${url}`);
    return url;
  });
  // Gemini：在该账号的真实浏览器隔离上下文里打开登录页（Chrome 可直接登录，无需导出 Cookie）。
  ipcMain.handle("accounts:open-pool-login", async (_event, id: number) => {
    const account = db.getAccount(id);
    if (!account) throw new Error("Account not found");
    const url = chatUrlForAppType(db.getSettings(), account.appType);
    await chromePool.openDetachedTab(account, url);
    recordOperation(null, id, "打开 Gemini 登录页", "success", `已在真实浏览器打开 ${url}`);
    return url;
  });
  ipcMain.handle("accounts:import-cookies", async (_event, id: number, raw: string) => {
    const result = await importAccountCookies(id, String(raw || ""));
    const account = db.getAccount(id);
    const siteLabel = account ? appTypeLabel(account.appType) : "账号";
    recordOperation(
      null,
      id,
      `导入${siteLabel} Cookie`,
      "success",
      `成功 ${result.imported} 条，失败 ${result.failed} 条，登录状态：${result.loginStatus}`
    );
    notifyDataChanged();
    return result;
  });
  ipcMain.handle("accounts:detect-login", async (_event, id: number) => {
    const account = await detectLoginStatus(id);
    recordOperation(null, id, "检测登录状态", "success", `当前状态：${account.loginStatus}`);
    return account;
  });
  ipcMain.handle("accounts:detect-all", async () => {
    const accounts = await detectAllLoginStatuses();
    recordOperation(null, null, "检测全部账号", "success", `已检测 ${accounts.length} 个账号`);
    return accounts;
  });
  ipcMain.handle("accounts:reset-quota", (_event, id: number) => {
    const accounts = db.resetAccountQuota(id);
    recordOperation(null, id, "重置账号额度", "success", "已重置今日额度");
    return accounts;
  });
  ipcMain.handle("accounts:reset-all-quotas", () => {
    const accounts = db.resetAllQuotas();
    recordOperation(null, null, "重置全部额度", "success", `已重置 ${accounts.length} 个账号`);
    return accounts;
  });

  ipcMain.handle("settings:get", () => db.getSettings());
  ipcMain.handle("settings:update", async (_event, input: AppSettingsUpdateInput) => {
    const settings = db.updateSettings(input);
    applyProxyToGeminiSessions();
    await apiServer.applySettings(settings);
    recordOperation(null, null, "保存配置", "success", "配置已保存并应用");
    return settings;
  });

  ipcMain.handle("api-server:status", () => apiServer.getStatus());
  ipcMain.handle("api-server:restart", async () => {
    try {
      const status = await apiServer.applySettings(db.getSettings());
      recordOperation(null, null, "重启 API 服务", status.running ? "success" : "failed", status.message);
      notifyDataChanged();
      return status;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      recordOperation(null, null, "重启 API 服务", "failed", message);
      throw error;
    }
  });

  ipcMain.handle("api-requests:list", (_event, limit?: number) => db.listApiRequests(limit || 100));
  ipcMain.handle("api-requests:clear", () => {
    db.clearApiRequests();
    return true;
  });
  ipcMain.handle("image-requests:list", (_event, limit?: number) => db.listImageRequests(limit || 100));
  ipcMain.handle("image-requests:clear", () => {
    db.clearImageRequests();
    return true;
  });
  ipcMain.handle("operation-logs:list", (_event, limit?: number) => db.listOperationLogs(limit || 500));
  ipcMain.handle("operation-logs:clear", () => {
    db.clearOperationLogs();
    return true;
  });
}

function recordOperation(
  requestId: string | null,
  accountId: number | null,
  action: string,
  status: "info" | "success" | "failed",
  message: string,
  targetUrl?: string | null
) {
  db.appendOperationLog({ requestId, accountId, action, status, message, targetUrl });
  notifyDataChanged();
}

function notifyDataChanged() {
  mainWindow?.webContents.send("data:changed");
}

function isAuthorized(request: IncomingMessage, apiKey: string) {
  if (!apiKey.trim()) return true;
  return request.headers.authorization === `Bearer ${apiKey}`;
}

async function readGenerateRequest(request: IncomingMessage, requestId: string): Promise<GenerateRequestBody> {
  const contentType = String(request.headers["content-type"] || "");
  if (contentType.includes("multipart/form-data")) {
    return parseMultipartGenerateRequest(await readBufferBody(request), contentType, requestId);
  }
  return readJsonBody<GenerateRequestBody>(request);
}

async function readJsonBody<T>(request: IncomingMessage): Promise<T> {
  const raw = (await readBufferBody(request)).toString("utf8");
  if (!raw.trim()) return {} as T;
  return JSON.parse(raw) as T;
}

async function readBufferBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

async function parseMultipartGenerateRequest(buffer: Buffer, contentType: string, requestId: string): Promise<GenerateRequestBody> {
  const boundary = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/)?.[1] || contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/)?.[2];
  if (!boundary) throw new Error("multipart boundary is required");

  const fields: Record<string, string> = {};
  const uploadedReferenceImagePaths: string[] = [];
  const delimiter = Buffer.from(`--${boundary}`);

  for (const rawPart of splitBuffer(buffer, delimiter)) {
    let part = rawPart;
    if (part.length === 0 || part.subarray(0, 2).toString() === "--") continue;
    if (part.subarray(0, 2).toString() === "\r\n") part = part.subarray(2);
    if (part.subarray(part.length - 2).toString() === "\r\n") part = part.subarray(0, part.length - 2);

    const headerEnd = part.indexOf(Buffer.from("\r\n\r\n"));
    if (headerEnd < 0) continue;

    const headerText = part.subarray(0, headerEnd).toString("utf8");
    const body = part.subarray(headerEnd + 4);
    const headers = parsePartHeaders(headerText);
    const disposition = parseContentDisposition(headers["content-disposition"] || "");
    if (!disposition.name) continue;

    if (disposition.filename) {
      if (body.length === 0) continue;
      if (uploadedReferenceImagePaths.length >= MAX_REFERENCE_IMAGES) {
        throw new Error(`参考图数量超出限制，最多 ${MAX_REFERENCE_IMAGES} 张`);
      }
      if (body.length > MAX_REFERENCE_IMAGE_BYTES) {
        throw new Error(`参考图 ${disposition.filename} 超过单张大小限制 ${MAX_REFERENCE_IMAGE_BYTES / (1024 * 1024)}M`);
      }
      const savedPath = await saveUploadedFile({
        requestId,
        fieldName: `${disposition.name}-${uploadedReferenceImagePaths.length}`,
        filename: disposition.filename,
        contentType: headers["content-type"],
        bytes: body
      });
      uploadedReferenceImagePaths.push(savedPath);
      continue;
    }

    fields[disposition.name] = body.toString("utf8");
  }

  const firstPath = uploadedReferenceImagePaths[0] || fields.referenceImagePath || null;
  const referenceImagePaths = uploadedReferenceImagePaths.length
    ? uploadedReferenceImagePaths
    : (splitReferenceImagePaths(fields.referenceImagePaths));

  return {
    model: fields.model as DoubaoModel | undefined,
    prompt: fields.prompt || "",
    referenceImagePath: firstPath,
    referenceImagePaths,
    referenceImageUrl: fields.referenceImageUrl || null,
    removeWatermark: parseOptionalBoolean(fields.removeWatermark),
    callbackUrl: fields.callbackUrl || null,
    source: fields.source || "multipart-api",
    duration: fields.duration,
    aspectRatio: fields.aspectRatio
  };
}

function splitReferenceImagePaths(raw?: string): string[] {
  if (!raw) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed.filter((p): p is string => typeof p === "string");
  } catch {
    // not JSON, treat as comma-separated list
  }
  return trimmed.split(",").map((p) => p.trim()).filter(Boolean);
}

/** 本地日期 YYYY-MM-DD（按运行时时区，而非 UTC）。 */
function localDateStr(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** 从 OpenAI 风格的 `image` 字段提取 URL / 路径字符串列表（字符串 / 字符串数组 / [{url}] / [{image_url:{url}}]）。 */
function normalizeImageField(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const entries: unknown[] = typeof raw === "string" ? [raw] : Array.isArray(raw) ? raw : [];
  const urls: string[] = [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      if (entry.trim()) urls.push(entry.trim());
      continue;
    }
    if (typeof entry === "object" && entry !== null) {
      const obj = entry as Record<string, unknown>;
      const nested = obj.image_url;
      const candidate =
        typeof obj.url === "string"
          ? obj.url
          : typeof nested === "string"
            ? nested
            : typeof nested === "object" && nested !== null
              ? (nested as Record<string, unknown>).url
              : undefined;
      if (typeof candidate === "string" && candidate.trim()) urls.push(candidate.trim());
    }
  }
  return urls;
}

/** 把单条参考图（http(s)/data URL 或本机绝对路径）落地为本机文件路径。 */
async function resolveSingleReferenceImage(item: string, requestId: string, index: number): Promise<string> {
  const trimmed = item.trim();
  if (/^(https?:\/\/|data:)/i.test(trimmed)) {
    return downloadReferenceImage(trimmed, requestId, index);
  }
  return trimmed;
}

/** 下载 http(s)/data URL 参考图到本机上传目录，返回绝对路径。 */
async function downloadReferenceImage(source: string, requestId: string, index: number): Promise<string> {
  let bytes: Buffer;
  let contentType = "";
  if (/^data:/i.test(source)) {
    const comma = source.indexOf(",");
    if (comma < 0) throw new Error("参考图 data URL 格式无效");
    contentType = source.slice(5, comma).split(";")[0] || "";
    bytes = Buffer.from(source.slice(comma + 1), "base64");
  } else {
    const response = await fetch(source);
    if (!response.ok) throw new Error(`参考图下载失败：HTTP ${response.status}`);
    contentType = response.headers.get("content-type") || "";
    bytes = Buffer.from(await response.arrayBuffer());
  }
  if (!bytes.length) throw new Error("参考图内容为空");
  if (bytes.length > MAX_REFERENCE_IMAGE_BYTES) {
    throw new Error(`参考图超过单张大小限制 ${MAX_REFERENCE_IMAGE_BYTES / (1024 * 1024)}M`);
  }
  const ext = extensionFromContentType(contentType) || ".png";
  const uploadDir = path.join(app.getPath("userData"), "uploads", localDateStr());
  await fs.mkdir(uploadDir, { recursive: true });
  const imagePath = path.join(uploadDir, `${requestId}-reference-${index}${ext}`);
  await fs.writeFile(imagePath, bytes);
  return imagePath;
}

/** 汇总图片生成请求的参考图，统一解析为本地绝对路径列表（去重、限数量）。 */
async function resolveImageReferencePaths(body: Record<string, unknown>, requestId: string): Promise<string[]> {
  const candidates: string[] = [];

  candidates.push(...normalizeImageField(body.image));

  const singlePath = typeof body.referenceImagePath === "string" ? body.referenceImagePath.trim() : "";
  if (singlePath) candidates.push(singlePath);

  const refPaths = normalizeReferenceImagePaths(body.referenceImagePaths);
  if (refPaths === null) {
    throw new Error("referenceImagePaths must be an array or comma separated string");
  }
  candidates.push(...refPaths);

  const refUrlsRaw = body.referenceImageUrl;
  if (typeof refUrlsRaw === "string") {
    candidates.push(...splitReferenceImagePaths(refUrlsRaw));
  } else if (Array.isArray(refUrlsRaw)) {
    for (const u of refUrlsRaw) {
      if (typeof u === "string" && u.trim()) candidates.push(u.trim());
    }
  }

  const unique = Array.from(new Set(candidates.filter(Boolean)));
  if (unique.length > MAX_REFERENCE_IMAGES) {
    throw new Error(`参考图数量超出限制，最多 ${MAX_REFERENCE_IMAGES} 张`);
  }

  const resolved: string[] = [];
  for (let i = 0; i < unique.length; i += 1) {
    resolved.push(await resolveSingleReferenceImage(unique[i], requestId, i));
  }
  return resolved;
}

async function prepareReferenceImage(
  body: Pick<GenerateRequestBody, "referenceImagePath" | "referenceImageUrl">,
  requestId: string
) {
  if (body.referenceImagePath?.trim()) return body.referenceImagePath.trim();
  const imageUrl = body.referenceImageUrl?.trim();
  if (!imageUrl) return null;

  const response = await fetch(imageUrl);
  if (!response.ok) {
    throw new Error(`参考图下载失败：HTTP ${response.status}`);
  }

  const contentType = response.headers.get("content-type") || "";
  const urlExt = path.extname(new URL(imageUrl).pathname);
  const ext = urlExt || extensionFromContentType(contentType) || ".png";
  const uploadDir = path.join(app.getPath("userData"), "uploads", localDateStr());
  await fs.mkdir(uploadDir, { recursive: true });
  const imagePath = path.join(uploadDir, `${requestId}-reference${ext}`);
  await fs.writeFile(imagePath, Buffer.from(await response.arrayBuffer()));
  return imagePath;
}

async function saveUploadedFile(input: {
  requestId: string;
  fieldName: string;
  filename: string;
  contentType?: string;
  bytes: Buffer;
}) {
  const safeName = sanitizeFilename(input.filename || `${input.fieldName}${extensionFromContentType(input.contentType) || ".png"}`);
  const uploadDir = path.join(app.getPath("userData"), "uploads", localDateStr());
  await fs.mkdir(uploadDir, { recursive: true });
  const filePath = path.join(uploadDir, `${input.requestId}-${input.fieldName}-${safeName}`);
  await fs.writeFile(filePath, input.bytes);
  return filePath;
}

function splitBuffer(buffer: Buffer, delimiter: Buffer) {
  const parts: Buffer[] = [];
  let start = 0;
  let index = buffer.indexOf(delimiter, start);
  while (index !== -1) {
    if (index > start) {
      parts.push(buffer.subarray(start, index));
    }
    start = index + delimiter.length;
    index = buffer.indexOf(delimiter, start);
  }
  if (start < buffer.length) parts.push(buffer.subarray(start));
  return parts;
}

function parsePartHeaders(value: string) {
  const headers: Record<string, string> = {};
  for (const line of value.split("\r\n")) {
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    headers[line.slice(0, separator).trim().toLowerCase()] = line.slice(separator + 1).trim();
  }
  return headers;
}

function parseContentDisposition(value: string) {
  const result: { name?: string; filename?: string } = {};
  for (const item of value.split(";")) {
    const [rawKey, ...rawValue] = item.trim().split("=");
    const key = rawKey.trim().toLowerCase();
    const unquoted = rawValue.join("=").trim().replace(/^"|"$/g, "");
    if (key === "name") result.name = unquoted;
    if (key === "filename") result.filename = unquoted;
  }
  return result;
}

function parseOptionalBoolean(value: string | undefined) {
  if (value == null || value === "") return undefined;
  return !["0", "false", "no", "off"].includes(value.toLowerCase());
}

function extensionFromContentType(contentType?: string) {
  if (!contentType) return null;
  if (contentType.includes("jpeg")) return ".jpg";
  if (contentType.includes("png")) return ".png";
  if (contentType.includes("webp")) return ".webp";
  if (contentType.includes("gif")) return ".gif";
  return null;
}

function sanitizeFilename(value: string) {
  const cleaned = value.replace(/[/\\?%*:|"<>]/g, "_").trim();
  return cleaned.slice(0, 120) || "reference-image";
}

function sendJson(response: ServerResponse, statusCode: number, payload: unknown) {
  response.writeHead(statusCode, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, content-type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Content-Type": "application/json; charset=utf-8"
  });
  if (statusCode === 204) {
    response.end();
    return;
  }
  response.end(JSON.stringify(payload, null, 2));
}

/** OpenAI 风格错误响应。 */
function sendOpenAiError(response: ServerResponse, statusCode: number, message: string, type: string) {
  sendJson(response, statusCode, {
    error: { message, type, param: null, code: null }
  });
}

/** 轮询图片任务直到结束；超时抛错。 */
async function waitForImageCompletion(database: AppDatabase, requestId: string, timeoutMs: number): Promise<ImageRequest> {
  const start = Date.now();
  for (;;) {
    const req = database.getImageRequest(requestId);
    if (req && (req.status === "success" || req.status === "failed" || req.status === "stopped")) {
      return req;
    }
    if (Date.now() - start >= timeoutMs) {
      throw new Error("图片生成超时");
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

function errorMessageOf(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function postCallback(payload: ApiRequest) {
  if (!payload.callbackUrl) return;
  await fetch(payload.callbackUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(toPublicApiRequest(payload))
  }).catch(() => undefined);
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, argv) => {
    // 后台模式下不带参数的重复启动保持静默，只有显式要求显示界面才唤起窗口。
    if (!argv.includes(SHOW_WINDOW_FLAG)) return;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    log.initialize();
    db = new AppDatabase();
    // 代理 407 挑战：只接管代理鉴权并回填凭据，网站自身的登录挑战交给默认流程。
    app.on("login", (event, _webContents, _details, authInfo, callback) => {
      if (!authInfo.isProxy) return;
      const credentials = geminiProxyCredentials();
      if (!credentials) return;
      event.preventDefault();
      callback(credentials.username, credentials.password);
    });
    applyProxyToGeminiSessions();
    chromePool = new ChromePool();
    try {
      await chromePool.init(db.getSettings());
    } catch (error) {
      log.error("真实浏览器初始化失败，Gemini 图片任务将不可用:", error);
    }
    executor = new DoubaoExecutor(db, notifyDataChanged);
    imageExecutor = new GeminiImageExecutor(db, notifyDataChanged, chromePool);
    apiServer = new LocalApiServer(db, executor, imageExecutor);
    registerIpc();
    await apiServer.applySettings(db.getSettings());
    log.info(
      showWindowAtStartup
        ? "启动参数指定显示主界面"
        : "默认后台启动：主界面保持隐藏，本地服务与后台任务照常运行"
    );
    createMainWindow();

    // 启动卡死任务巡视：自动结束超过 30 分钟无返回数据的 running 任务，
    // 并清理重启前遗留的卡死任务（如豆包端早已结束但界面仍显示执行中的情况）。
    executor.startStuckTaskWatcher();
    imageExecutor.startStuckTaskWatcher();

    // 自动每日额度重置：启动时立即检查一次，之后每分钟轮询。
    const runDailyQuotaReset = () => {
      try {
        const resetCount = db.resetExpiredQuotas(db.getSettings());
        if (resetCount > 0) {
          log.info(`自动重置了 ${resetCount} 个账号的每日额度`);
          notifyDataChanged();
        }
      } catch (error) {
        log.error("每日额度自动重置失败:", error);
      }
    };
    runDailyQuotaReset();
    setInterval(runDailyQuotaReset, 60 * 1000);

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        // macOS 点击 Dock 重建窗口属于用户主动请求，直接显示可见界面。
        createMainWindow(true);
      }
    });
  }).catch((error) => {
    log.error(error);
  });
}

app.on("before-quit", async () => {
  executor?.stopStuckTaskWatcher();
  imageExecutor?.stopStuckTaskWatcher();
  await chromePool?.shutdown();
  await apiServer?.stop();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
