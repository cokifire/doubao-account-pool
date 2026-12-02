import fs from "node:fs/promises";
import path from "node:path";
import { BrowserWindow, app, session } from "electron";
import type { AppDatabase } from "./database.js";
import { AccountTaskScheduler } from "./account-scheduler.js";
import { buildFingerprintPreloadScript } from "./fingerprint.js";
import { appTypeLabel, chatUrlForAppType } from "./app-site.js";
import { GEMINI_PROXY_BYPASS, validateGeminiProxyUrl } from "./gemini-proxy.js";
import { waitForReadiness } from "./readiness.js";
import {
  classifyGeminiFailure,
  pickNewImageUrls,
  shouldRefundGeminiQuota,
  type GeminiFailureCode
} from "./gemini-page-state.js";
import {
  GEMINI_COMPOSER_SELECTOR,
  GEMINI_FILE_INPUT_SELECTOR,
  GEMINI_SEND_SELECTOR
} from "./gemini-selectors.js";
import { toPublicImageRequest } from "./public-api.js";
import type { Account, ApiRequestStatus, AppSettings, ImageRequest } from "./types.js";

type DataChangedCallback = () => void;

const COMPOSER_WAIT_MS = 12000;
const IMAGE_RESULT_TIMEOUT_BASE_MS = 60 * 1000;
const CALLBACK_TIMEOUT_MS = 5000;

class GeminiPageFailureError extends Error {
  readonly refundQuota: boolean;

  constructor(message: string, readonly code: GeminiFailureCode) {
    super(message);
    this.name = "GeminiPageFailureError";
    this.refundQuota = shouldRefundGeminiQuota(code);
  }
}

export class GeminiImageExecutor {
  private readonly scheduler: AccountTaskScheduler<{ key: string; requestId: string; accountId: number }>;
  private readonly activeWindows = new Map<string, BrowserWindow>();
  private stuckTaskTimer: ReturnType<typeof setInterval> | null = null;
  private readonly stuckTaskTimeoutMs = 30 * 60 * 1000;

  constructor(
    private readonly database: AppDatabase,
    private readonly onDataChanged: DataChangedCallback
  ) {
    this.scheduler = new AccountTaskScheduler(
      () => this.database.getSettings().maxConcurrentAccounts,
      async (item) => this.execute(item.requestId),
      (error) => console.error("Gemini 图片执行器异常", error)
    );
  }

  startStuckTaskWatcher(intervalMs = 60 * 1000) {
    if (this.stuckTaskTimer) return;
    // 重启后执行窗口已被销毁，遗留的 accepted/running 任务不再可能继续，
    // 一律标记失败并退回额度、释放账号，避免账号被永久卡在 busy。
    this.failOrphanedTasksOnStartup();
    this.scanStuckTasks();
    this.stuckTaskTimer = setInterval(() => this.scanStuckTasks(), intervalMs);
  }

  private failOrphanedTasksOnStartup() {
    const orphaned = this.database
      .listImageRequests(1000)
      .filter((request) => request.status === "accepted" || request.status === "running");
    for (const request of orphaned) {
      try {
        this.database.refundImageQuota(request.accountId!);
      } catch {
        // 额度退回失败不阻断清理。
      }
      this.database.updateImageRequest({
        requestId: request.requestId,
        status: "failed",
        message: "服务重启，任务被中断"
      });
      if (request.accountId) {
        this.database.updateAccount({ id: request.accountId, currentStatus: "idle" });
      }
    }
  }

  stopStuckTaskWatcher() {
    if (this.stuckTaskTimer) {
      clearInterval(this.stuckTaskTimer);
      this.stuckTaskTimer = null;
    }
  }

  private scanStuckTasks() {
    const now = Date.now();
    const stuck = this.database
      .listImageRequests(1000)
      .filter((request) => {
        if (request.status !== "running") return false;
        const updatedAt = Date.parse(request.updatedAt);
        if (Number.isNaN(updatedAt)) return false;
        return now - updatedAt > this.stuckTaskTimeoutMs;
      });

    for (const request of stuck) {
      try {
        this.database.refundImageQuota(request.accountId!);
      } catch {
        // 额度退回失败不阻断任务结束。
      }
      this.database.updateImageRequest({
        requestId: request.requestId,
        status: "failed",
        message: "任务运行超过 30 分钟无返回数据，已自动结束"
      });
      this.database.updateAccount({ id: request.accountId!, currentStatus: "idle" });
      const win = this.activeWindows.get(request.requestId);
      if (win && !win.isDestroyed()) win.close();
      this.activeWindows.delete(request.requestId);
    }
  }

  enqueue(requestId: string) {
    const request = this.database.getImageRequest(requestId);
    if (!request?.accountId) return false;
    return this.scheduler.enqueue({ key: requestId, requestId, accountId: request.accountId });
  }

  private async execute(requestId: string) {
    const request = this.database.getImageRequest(requestId);
    if (!request) return;
    if (!request.accountId) {
      await this.failRequest(request, "请求没有分配账号", false);
      return;
    }

    const account = this.database.getAccount(request.accountId);
    if (!account) {
      await this.failRequest(request, "分配账号不存在", false);
      return;
    }

    const settings = this.database.getSettings();
    let win: BrowserWindow | null = null;
    let submitted = false;
    let keepWindowOpen = false;

    try {
      await this.updateProgress(requestId, "running", "正在打开 Gemini 执行窗口");
      this.database.updateAccount({ id: account.id, currentStatus: "busy" });

      win = await this.createExecutionWindow(account, settings);
      this.activeWindows.set(requestId, win);
      await loadUrl(win, chatUrlForAppType(settings, account.appType));
      await wait(2500);

      if (await looksLoggedOut(win)) {
        this.database.updateAccount({
          id: account.id,
          loginStatus: "logged_out",
          currentStatus: "login_required"
        });
        keepWindowOpen = true;
        if (!win.isVisible()) win.show();
        throw new Error("Gemini 账号未登录，已打开登录窗口，请登录后重试");
      }

      await this.updateProgress(requestId, "running", "正在定位 Gemini 输入框");
      const referenceImagePaths = request.referenceImagePaths;
      if (referenceImagePaths.length) {
        await uploadReferenceImage(win, referenceImagePaths);
      }

      // 指定比例时，先进入图片生成模式（点「建立图像」），再设置比例，最后输入提示词。
      if (request.aspectRatio) {
        await this.updateProgress(requestId, "running", "正在切换到图片生成模式");
        await enterImageMode(win);
        await this.updateProgress(requestId, "running", `正在设置图片比例 ${request.aspectRatio}`);
        await setImageAspectRatio(win, request.aspectRatio);
      }

      const baselineUrls = await collectPageImageUrls(win);
      await fillPrompt(win, request.prompt);

      await this.updateProgress(requestId, "running", "正在提交 Gemini 图片生成");

      // 提交 + 确认，最多尝试 3 次（回车/点按钮可能因渲染时序偶发未生效）。
      let sent = false;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        await submitPrompt(win);
        await wait(1200);
        if (await promptSubmitted(win)) {
          sent = true;
          break;
        }
      }

      if (!sent) {
        const state = await describeComposerState(win);
        throw new GeminiPageFailureError(`提交后未检测到提示词已发送。${state}`, "submission_failed");
      }
      submitted = true;

      await this.updateProgress(requestId, "running", "已提交，等待 Gemini 生成图片");
      const newImageUrls = await waitForResultImages(win, baselineUrls, settings.generationTimeoutSeconds);
      if (!newImageUrls.length) {
        throw new GeminiPageFailureError("Gemini 未返回可下载的生成图片", "generation_failed");
      }

      await this.updateProgress(requestId, "running", `已获取 ${newImageUrls.length} 张图片，正在保存到本地`);
      const outputImagePaths = await downloadImages(win, settings, requestId, newImageUrls);
      if (!outputImagePaths.length) {
        throw new GeminiPageFailureError("图片下载或保存失败", "generation_failed");
      }

      await this.updateProgress(requestId, "success", `图片生成完成，已保存 ${outputImagePaths.length} 张到本地`, outputImagePaths);
      this.database.updateAccount({ id: account.id, currentStatus: "idle" });

      if (settings.autoCloseExecutorWindow && !settings.showExecutorWindow) {
        win.close();
      }
    } catch (error) {
      const message = errorMessage(error);
      const code: GeminiFailureCode = error instanceof GeminiPageFailureError ? error.code : "unknown";
      const refundQuota = !submitted || (code !== "unknown" && shouldRefundGeminiQuota(code));
      if (refundQuota) {
        this.database.refundImageQuota(account.id);
      }
      await this.failRequest(request, message, refundQuota);
      this.database.updateAccount({
        id: account.id,
        currentStatus: /未登录|登录/.test(message) ? "login_required" : "idle"
      });
      this.onDataChanged();
      if (win && !settings.showExecutorWindow && !keepWindowOpen && !win.isDestroyed()) {
        win.close();
      }
    } finally {
      this.activeWindows.delete(requestId);
    }
  }

  private async createExecutionWindow(account: Account, settings: AppSettings): Promise<BrowserWindow> {
    const ses = session.fromPartition(account.partition);
    const validation = validateGeminiProxyUrl(settings.geminiProxyUrl);
    if (!validation.ok) throw new Error(validation.error);
    ses.setProxy({ proxyRules: validation.rules, proxyBypassRules: GEMINI_PROXY_BYPASS });
    ses.setUserAgent(account.userAgent);

    const preloadDir = path.join(app.getPath("userData"), "fingerprint-preloads");
    await fs.mkdir(preloadDir, { recursive: true });
    const preloadPath = path.join(preloadDir, `${account.id}.cjs`);
    await fs.writeFile(preloadPath, buildFingerprintPreloadScript(account, { aggressive: settings.aggressiveFingerprint }), "utf-8");
    ses.setPreloads([preloadPath]);

    const titleName = account.remark || account.name;
    const siteLabel = appTypeLabel(account.appType);
    return new BrowserWindow({
      width: 1320,
      height: 860,
      show: settings.showExecutorWindow,
      title: `${siteLabel}执行器 - ${titleName}`,
      webPreferences: {
        partition: account.partition,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        backgroundThrottling: false
      }
    });
  }

  private async updateProgress(
    requestId: string,
    status: ApiRequestStatus,
    message: string,
    outputImagePaths?: string[]
  ) {
    const updated = this.database.updateImageRequest({
      requestId,
      status,
      message,
      outputImagePaths
    });
    this.database.appendOperationLog({
      requestId,
      accountId: updated.accountId,
      action: imageOperationAction(message, status),
      status: status === "failed" ? "failed" : status === "success" ? "success" : "info",
      message,
      targetUrl: null
    });
    this.onDataChanged();
    postCallback(updated);
    return updated;
  }

  private async failRequest(request: ImageRequest, message: string, refunded: boolean) {
    const suffix = refunded ? "，已退回预扣额度" : "";
    return this.updateProgress(request.requestId, "failed", `${message}${suffix}`);
  }
}

// —— 页面交互 ——

async function loadUrl(win: BrowserWindow, url: string, timeoutMs = 30000) {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const cleanup = () => {
      win.webContents.removeListener("did-finish-load", onFinish);
      win.webContents.removeListener("did-fail-load", onFail);
      if (timer) clearTimeout(timer);
    };
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback();
    };
    const onFinish = () => finish(resolve);
    const onFail = (_event: Electron.Event, _code: number, description: string) => {
      finish(() => reject(new Error(`Gemini 页面加载失败：${description}`)));
    };
    win.webContents.once("did-finish-load", onFinish);
    win.webContents.once("did-fail-load", onFail);
    timer = setTimeout(() => {
      finish(() => reject(new Error(`Gemini 页面加载超时（${Math.ceil(timeoutMs / 1000)} 秒）`)));
      if (!win.isDestroyed()) win.webContents.stop();
    }, timeoutMs);
    void win.loadURL(url).catch((error) => {
      finish(() => reject(error instanceof Error ? error : new Error(String(error))));
    });
  });
}

async function looksLoggedOut(win: BrowserWindow) {
  return runPageScript<boolean>(win, `
    (() => {
      const text = document.body?.innerText || "";
      return /Sign in to Gemini|Sign in|请先登录|登录 Gemini/.test(text);
    })()
  `);
}

async function collectPageImageUrls(win: BrowserWindow) {
  return runPageScript<string[]>(win, `
    (() => Array.from(document.querySelectorAll('img'))
      .filter((img) => {
        const rect = img.getBoundingClientRect();
        return rect.width >= 160 && rect.height >= 160;
      })
      .map((img) => img.currentSrc || img.src || "")
      .filter(Boolean)
      .filter((src) => /^(https?|blob|data):/i.test(src)))()
  `);
}

async function uploadReferenceImage(win: BrowserWindow, imagePaths: string[]) {
  const resolvedPaths = imagePaths.map((p) => path.resolve(p));
  for (const resolvedPath of resolvedPaths) {
    const stat = await fs.stat(resolvedPath).catch(() => null);
    if (!stat?.isFile()) throw new Error(`参考图不存在：${resolvedPath}`);
  }

  // 打开附件/上传菜单，再对出现的 file input 批量注入文件。
  await clickByKeywords(win, ["上传", "添加图片", "附件", "Attach", "upload image", "image"]);
  await wait(1000);

  if (await setFileInputs(win, resolvedPaths)) {
    await wait(2000 + Math.min(resolvedPaths.length, 10) * 800);
    return;
  }

  throw new Error("没有找到 Gemini 页面的图片上传控件");
}

async function setFileInputs(win: BrowserWindow, filePaths: string[]): Promise<boolean> {
  const debug = win.webContents.debugger;
  let attachedHere = false;
  try {
    if (!debug.isAttached()) {
      debug.attach("1.3");
      attachedHere = true;
    }
    const documentResult = await debug.sendCommand("DOM.getDocument", { depth: -1, pierce: true }) as {
      root: { nodeId: number };
    };
    const inputs = await debug.sendCommand("DOM.querySelectorAll", {
      nodeId: documentResult.root.nodeId,
      selector: GEMINI_FILE_INPUT_SELECTOR
    }) as { nodeIds: number[] };

    if (!inputs.nodeIds.length) return false;
    await debug.sendCommand("DOM.setFileInputFiles", {
      nodeId: inputs.nodeIds[0],
      files: filePaths
    });
    return true;
  } finally {
    if (attachedHere && debug.isAttached()) debug.detach();
  }
}

const GEMINI_ASPECT_RATIOS = ["1:1", "9:16", "3:4", "4:3", "16:9"] as const;

/** 进入图片生成模式：先点模型选择器展开菜单，再点「建立图像 / Create image」。 */
async function enterImageMode(win: BrowserWindow) {
  if (!(await clickModelPicker(win))) {
    const controls = await describePageControls(win);
    throw new Error(`未找到模型选择器按钮。可见控件：${controls}`);
  }
  await wait(900);

  if (await clickByExactText(win, [
    "建立圖像", "建立图像", "創建圖像", "创建图像", "生成圖像", "生成图像", "生成圖片", "生成图片", "Create image"
  ])) return;
  const controls = await describePageControls(win);
  throw new Error(`未找到「建立图像」图片模式控件。可见控件：${controls}`);
}

/** 点模型选择器按钮：稳定结构 simplified-input-menu > gem-icon-button。 */
async function clickModelPicker(win: BrowserWindow): Promise<boolean> {
  return runPageScript<boolean>(win, `
    (() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 4 && rect.height > 4 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const picker = document.querySelector('simplified-input-menu gem-icon-button');
      if (picker) { picker.click(); return true; }
      const candidates = Array.from(document.querySelectorAll('gem-icon-button, button, [role="button"]')).filter(visible);
      const target = candidates.find((el) => {
        const text = [el.innerText, el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')]
          .filter(Boolean).join(' ').toLowerCase();
        return /模型|model/.test(text);
      });
      if (!target) return false;
      target.click();
      return true;
    })()
  `);
}

/** 在图片模式下设置比例：先等比例控件出现，再点它展开下拉，最后选比例选项（带重试）。 */
async function setImageAspectRatio(win: BrowserWindow, ratio: string) {
  await waitForRatioControl(win);

  if (!(await clickRatioControl(win))) {
    const controls = await describePageControls(win);
    throw new Error(`未找到图片比例控件。可见控件：${controls}`);
  }

  // 下拉可能因动画/渲染延迟未立即展开，尝试多次：点开 → 选选项。
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await wait(attempt === 0 ? 1200 : 800);
    if (await clickAspectRatioOption(win, ratio)) {
      await wait(900);
      return;
    }
    // 选项没出现，再点一次比例控件展开下拉。
    await clickRatioControl(win).catch(() => undefined);
  }

  const state = await describeRatioState(win);
  throw new Error(`未找到比例选项 ${ratio}。${state}`);
}

/** 针对比例控件做专项诊断：列出 input-companion 里的 chip 与页面上所有比例样文本元素。 */
async function describeRatioState(win: BrowserWindow): Promise<string> {
  return runPageScript<string>(win, `
    (() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 4 && rect.height > 4 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const companion = document.querySelector('input-companion');
      const chips = companion
        ? Array.from(companion.querySelectorAll('input-companion-chip')).map((el) => {
            return (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 20) || '(无文本)';
          }).join(' , ')
        : '(无 input-companion)';
      const ratioRe = /\\d+:\\d+/;
      const ratioEls = Array.from(document.querySelectorAll('*'))
        .filter((el) => ratioRe.test((el.innerText || '').replace(/\\s+/g, ' ').trim()))
        .slice(0, 40)
        .map((el) => {
          const tag = el.tagName.toLowerCase();
          const text = (el.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 16);
          return tag + '=' + text + (visible(el) ? '' : '(隐藏)');
        });
      return 'chips: ' + chips + ' || 比例元素: ' + (ratioEls.join(' | ') || '(无)');
    })()
  `);
}

/** 有界等待比例控件挂载（点「建立图像」后页面异步渲染 input-companion）。 */
async function waitForRatioControl(win: BrowserWindow) {
  try {
    await waitForReadiness({
      stage: "gemini_ratio_control",
      stableSamples: 1,
      timeoutMs: 8000,
      probe: async () => runPageScript<boolean>(win, `(() => Boolean(document.querySelector('input-companion-chip > gem-button')))()`)
    });
  } catch {
    // 超时也继续，clickRatioControl 会用详细诊断报错。
  }
}

/** 点击比例控件：定位到「顯示比例 / 比例 / aspect」chip 里的 gem-button，用 CDP 真实点击。 */
async function clickRatioControl(win: BrowserWindow): Promise<boolean> {
  const point = await runPageScript<{ x: number; y: number } | null>(win, `
    (() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 8 && rect.height > 8 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const chips = Array.from(document.querySelectorAll('input-companion-chip')).filter(visible);
      const ratioChip = chips.find((el) => /比例|顯示比例|显示比例|aspect ratio|aspect/i.test((el.innerText || el.textContent || '')))
        || chips[0];
      if (!ratioChip) return null;
      const btn = ratioChip.querySelector('gem-button');
      const target = btn || ratioChip;
      const rect = target.getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    })()
  `);
  if (!point) return false;
  await cdpMouseClick(win, point.x, point.y);
  return true;
}

async function clickAspectRatioOption(win: BrowserWindow, ratio: string): Promise<boolean> {
  const point = await runPageScript<{ x: number; y: number } | null>(win, `
    (() => {
      const ratio = ${JSON.stringify(ratio)};
      const normalize = (s) => (s || '').replace(/\\s+/g, ' ').trim();
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 4 && rect.height > 4 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const candidates = Array.from(document.querySelectorAll(
        'gem-menu-item, gem-menu-item-content, [role="option"], [role="menuitem"], input-companion-chip, button, [role="button"], li, div, span, a'
      )).filter(visible);
      const target = candidates.find((el) => normalize(el.innerText || el.textContent) === ratio)
        || candidates.find((el) => normalize(el.innerText || el.textContent).includes(ratio));
      if (!target) return null;
      const rect = target.getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    })()
  `);
  if (!point) return false;
  await cdpMouseClick(win, point.x, point.y);
  return true;
}

/** 按精确文本点击一个可见控件（用于「建立图像」这类菜单项）。 */
async function clickByExactText(win: BrowserWindow, labels: string[]): Promise<boolean> {
  return runPageScript<boolean>(win, `
    (() => {
      const labels = ${JSON.stringify(labels)};
      const normalize = (s) => (s || '').replace(/\\s+/g, ' ').trim();
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 4 && rect.height > 4 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const candidates = Array.from(document.querySelectorAll(
        'gem-menu-item, gem-menu-item-content, [role="option"], [role="menuitem"], button, [role="button"], li, div, span, a'
      )).filter(visible);
      const target = candidates.find((el) => labels.some((l) => normalize(el.innerText || el.textContent) === l));
      if (!target) return false;
      target.click();
      return true;
    })()
  `);
}

/** 失败时把页面上可见的可点击控件和文本选项 dump 出来，用于定位真实选择器。 */
async function describePageControls(win: BrowserWindow): Promise<string> {
  return runPageScript<string>(win, `
    (() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 8 && rect.height > 8 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const nodes = Array.from(document.querySelectorAll(
        'gem-menu-item, gem-menu-item-content, gem-button, gem-icon-button, simplified-input-menu, input-companion-chip, button, [role="button"], [role="option"], [role="menuitem"], [role="listbox"], select, [aria-label], [title]'
      )).filter(visible);
      const lines = nodes.slice(0, 80).map((el) => {
        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute('role') || '';
        const text = (el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || el.value || '')
          .replace(/\\s+/g, ' ').trim();
        return tag + (role ? '[' + role + ']' : '') + '=' + (text ? text.slice(0, 24) : '(无文本)');
      });
      return lines.join(' | ') || '(无可点击控件)';
    })()
  `);
}

async function fillPrompt(win: BrowserWindow, prompt: string) {
  const typedPrompt = prompt.replace(/\s*\n+\s*/g, "，").trim();
  const target = await waitForComposerTarget(win);
  if (!target) throw new Error("没有找到 Gemini 提示词输入框");

  await sendMouseClick(win, target.x, target.y);
  await focusComposer(win);
  await sendKeyboard(win, "A", ["control"], 100);
  await sendKeyboard(win, "A", ["meta"], 100);
  await sendKeyboard(win, "Backspace", undefined, 100);
  await win.webContents.insertText(typedPrompt);
  await wait(900);
}

async function submitPrompt(win: BrowserWindow) {
  // 1. 回车提交（composer 此时仍聚焦，Gemini 中 Enter=发送）。
  await cdpKeyEnter(win);
  await wait(800);

  // 2. 再点发送按钮兜底（若回车未生效）。
  const point = await findSendButtonPoint(win);
  if (point) {
    await cdpMouseClick(win, point.x, point.y);
  }
}

/** 按文本定位发送按钮（傳送/发送/發送/送出/send），返回中心坐标。 */
async function findSendButtonPoint(win: BrowserWindow): Promise<{ x: number; y: number } | null> {
  return runPageScript<{ x: number; y: number } | null>(win, `
    (() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 8 && rect.height > 8 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const candidates = Array.from(document.querySelectorAll('button, [role="button"], gem-icon-button, gem-button')).filter(visible);
      const target = candidates.find((el) => {
        if (el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
        const text = [el.innerText, el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')]
          .filter(Boolean).join(' ').toLowerCase();
        return /傳送|发送|發送|送出|send/i.test(text);
      });
      if (!target) return null;
      const rect = target.getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    })()
  `);
}

async function promptSubmitted(win: BrowserWindow) {
  return runPageScript<boolean>(win, `
    (() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 8 && rect.height > 8 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const editors = Array.from(document.querySelectorAll(${JSON.stringify(GEMINI_COMPOSER_SELECTOR)}));
      const visibleEditors = editors.filter(visible);
      const editable = visibleEditors.find((el) => el.isContentEditable || el.tagName === 'TEXTAREA' || el.getAttribute('role') === 'textbox')
        || visibleEditors[0];
      if (!editable) return true;
      const text = (editable.value ?? editable.innerText ?? editable.textContent ?? '').trim();
      return text.length === 0;
    })()
  `);
}

/** 提交失败时 dump 输入框内容与页面上可见的按钮（重点看发送按钮）。 */
async function describeComposerState(win: BrowserWindow): Promise<string> {
  return runPageScript<string>(win, `
    (() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 4 && rect.height > 4 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const editors = Array.from(document.querySelectorAll('textarea, [contenteditable], [role="textbox"], input[type="text"]'));
      const editorText = editors.map((el) => {
        const t = (el.value ?? el.innerText ?? el.textContent ?? '').trim();
        return el.tagName.toLowerCase() + '=' + (t ? t.slice(0, 40) : '(空)');
      }).join(' ; ') || '(无输入框)';

      const buttons = Array.from(document.querySelectorAll('button, [role="button"], gem-button, gem-icon-button')).filter(visible)
        .map((el) => {
          const t = [el.innerText, el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')]
            .filter(Boolean).join(' ').replace(/\\s+/g, ' ').trim();
          const disabled = el.disabled || el.getAttribute('aria-disabled') === 'true';
          return el.tagName.toLowerCase() + '=' + (t ? t.slice(0, 20) : '(无文本)') + (disabled ? '[禁用]' : '');
        });
      return '输入框: ' + editorText + ' || 按钮: ' + buttons.join(' | ');
    })()
  `);
}

async function waitForComposerTarget(win: BrowserWindow): Promise<{ x: number; y: number } | null> {
  try {
    await waitForReadiness({
      stage: "gemini_composer",
      stableSamples: 1,
      timeoutMs: COMPOSER_WAIT_MS,
      probe: async () => Boolean(await findComposerPoint(win))
    });
    return findComposerPoint(win);
  } catch {
    return null;
  }
}

async function findComposerPoint(win: BrowserWindow): Promise<{ x: number; y: number } | null> {
  return runPageScript<{ x: number; y: number } | null>(win, `
    (() => {
      const editors = Array.from(document.querySelectorAll(${JSON.stringify(GEMINI_COMPOSER_SELECTOR)}));
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 8 && rect.height > 8 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const visibleEditors = editors.filter(visible);
      const target = visibleEditors.find((el) => el.isContentEditable || el.tagName === 'TEXTAREA' || el.getAttribute('role') === 'textbox')
        || visibleEditors[0];
      if (!target) return null;
      const rect = target.getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    })()
  `);
}

async function focusComposer(win: BrowserWindow) {
  await runPageScript(win, `
    (() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 8 && rect.height > 8 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const editors = Array.from(document.querySelectorAll(${JSON.stringify(GEMINI_COMPOSER_SELECTOR)}));
      const visibleEditors = editors.filter(visible);
      const target = visibleEditors.find((el) => el.isContentEditable || el.tagName === 'TEXTAREA' || el.getAttribute('role') === 'textbox')
        || visibleEditors[0];
      if (target) {
        target.focus();
        const range = document.createRange();
        range.selectNodeContents(target);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
    })()
  `);
}

async function waitForResultImages(win: BrowserWindow, baselineUrls: string[], timeoutSeconds: number) {
  const timeoutMs = Math.min(Math.max(timeoutSeconds, 60), 3600) * 1000;
  const start = Date.now();
  let stableCount = 0;
  let lastNewUrls: string[] = [];

  while (Date.now() - start < timeoutMs) {
    const currentUrls = await collectPageImageUrls(win);
    const newUrls = pickNewImageUrls(currentUrls, baselineUrls);

    if (newUrls.length) {
      // 结果图通常是 blob:（生成中）→ http（完成），要求 URL 集合连续 3 次采样不变，才算稳定完成。
      const same = newUrls.length === lastNewUrls.length
        && newUrls.every((url) => lastNewUrls.includes(url));
      stableCount = same ? stableCount + 1 : 1;
      lastNewUrls = newUrls;
      if (stableCount >= 3) return newUrls;
    } else {
      stableCount = 0;
      lastNewUrls = [];
    }

    // 检查是否出现明确失败文案，立即结束空等。
    const text = await getPageText(win);
    const code = classifyGeminiFailure(text);
    if (code !== "unknown") {
      throw new GeminiPageFailureError(`Gemini 返回失败：${text.slice(0, 160)}`, code);
    }

    // 超过 180 秒仍未检测到稳定结果图片，dump 诊断后失败，避免空等 30 分钟。
    if (Date.now() - start > 180 * 1000) {
      const diag = await describeResultImages(win);
      throw new GeminiPageFailureError(`等待 180 秒未检测到结果图片。${diag}`, "generation_failed");
    }
    await wait(3000);
  }
  return lastNewUrls;
}

/** dump 页面上所有 img / canvas / 大背景图，用于定位结果图片的真实渲染方式。 */
async function describeResultImages(win: BrowserWindow): Promise<string> {
  return runPageScript<string>(win, `
    (() => {
      const imgs = Array.from(document.querySelectorAll('img')).map((img) => {
        const r = img.getBoundingClientRect();
        const src = img.currentSrc || img.src || img.getAttribute('data-src') || '';
        return 'img[' + Math.round(r.width) + 'x' + Math.round(r.height) + ']=' + src.slice(0, 90) + (r.width > 4 ? '' : '(隐藏)');
      });
      const canvases = Array.from(document.querySelectorAll('canvas')).map((c) => {
        const r = c.getBoundingClientRect();
        return 'canvas[' + Math.round(r.width) + 'x' + Math.round(r.height) + ']' + (r.width > 4 ? '' : '(隐藏)');
      });
      const bigBg = Array.from(document.querySelectorAll('*')).filter((el) => {
        const bg = getComputedStyle(el).backgroundImage;
        return bg && bg !== 'none' && /url\\(/.test(bg);
      }).slice(0, 20).map((el) => {
        const bg = getComputedStyle(el).backgroundImage;
        return el.tagName.toLowerCase() + '[bg]=' + bg.slice(0, 90);
      });
      const text = (document.body.innerText || '').replace(/\\s+/g, ' ').slice(-160);
      return '图片: ' + (imgs.join(' | ') || '(无)') + ' || 画布: ' + (canvases.join(' | ') || '(无)')
        + ' || 背景图: ' + (bigBg.join(' | ') || '(无)') + ' || 尾部文本: ' + text;
    })()
  `);
}

async function downloadImages(
  win: BrowserWindow,
  settings: AppSettings,
  requestId: string,
  urls: string[]
): Promise<string[]> {
  const outputDir = resolveImageOutputDir(settings);
  await fs.mkdir(outputDir, { recursive: true });
  const results: string[] = [];

  for (let index = 0; index < urls.length; index += 1) {
    const url = urls[index];
    const savePath = path.join(outputDir, `${requestId}-${String(index + 1).padStart(2, "0")}.jpg`);
    let saved: string | null = null;
    if (/^https?:/i.test(url)) {
      saved = await downloadViaWebContents(win, url, savePath).catch(() => null);
    } else {
      // blob: / data: URL 无法走 downloadURL，改为在渲染进程 fetch 后转 base64 落盘。
      saved = (await downloadBlobImage(win, url, savePath)) ? savePath : null;
    }
    if (saved) results.push(savePath);
  }

  return results;
}

/** 在渲染进程里把 blob:/data: 图片导出为 data URL，再由主进程写盘。 */
async function downloadBlobImage(win: BrowserWindow, url: string, savePath: string): Promise<boolean> {
  const dataUrl = await runPageScript<string | null>(win, `
    (async () => {
      const targetUrl = ${JSON.stringify(url)};
      // 方案1：从对应 img 元素用 canvas 导出（即使 blob 被 revoke 也能拿到已解码像素）。
      try {
        const img = Array.from(document.querySelectorAll('img')).find((el) => (el.currentSrc || el.src || '') === targetUrl);
        if (img && img.naturalWidth > 0 && img.naturalHeight > 0) {
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0);
          return canvas.toDataURL('image/jpeg', 0.92);
        }
      } catch (e) {
        // 画布被污染等场景，继续尝试 fetch。
      }
      // 方案2：直接 fetch blob。
      try {
        const res = await fetch(targetUrl);
        if (!res.ok) return null;
        const buf = await res.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return 'data:' + (res.headers.get('content-type') || 'image/jpeg') + ';base64,' + btoa(binary);
      } catch (e) {
        return null;
      }
    })()
  `);
  if (!dataUrl) return false;
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return false;
  await fs.writeFile(savePath, Buffer.from(dataUrl.slice(comma + 1), "base64"));
  return true;
}

function resolveImageOutputDir(settings: AppSettings) {
  const configured = settings.imageOutputDir?.trim();
  return configured || path.join(app.getPath("userData"), "generated-images");
}

function downloadViaWebContents(win: BrowserWindow, url: string, savePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const downloadSession = win.webContents.session;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      downloadSession.removeListener("will-download", handler);
      reject(new Error(`图片下载超时：${url}`));
    }, 60000);

    const handler = (_event: Electron.Event, item: Electron.DownloadItem) => {
      item.setSavePath(savePath);
      item.once("done", (_doneEvent, state) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        downloadSession.removeListener("will-download", handler);
        if (state === "completed") resolve(savePath);
        else reject(new Error(`图片下载失败：${state}`));
      });
    };

    downloadSession.once("will-download", handler);
    win.webContents.downloadURL(url);
  });
}

async function getPageText(win: BrowserWindow) {
  return runPageScript<string>(win, `(document.body?.innerText || "").replace(/\\s+/g, " ").trim()`);
}

async function runPageScript<T>(win: BrowserWindow, script: string): Promise<T> {
  return win.webContents.executeJavaScript(script, true) as Promise<T>;
}

async function clickBySelector(win: BrowserWindow, selector: string): Promise<boolean> {
  return runPageScript<boolean>(win, `
    (() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      (el instanceof HTMLElement ? el : el).click();
      return true;
    })()
  `);
}

async function clickByKeywords(win: BrowserWindow, keywords: string[]): Promise<boolean> {
  return runPageScript<boolean>(win, `
    (() => {
      const keywords = ${JSON.stringify(keywords)};
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 8 && rect.height > 8 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const candidates = Array.from(document.querySelectorAll('button, [role="button"], [aria-label], [title]')).filter(visible);
      const target = candidates.find((el) => {
        const text = [el.innerText, el.textContent, el.getAttribute('aria-label'), el.getAttribute('title')]
          .filter(Boolean).join(' ').toLowerCase();
        return keywords.some((keyword) => text.includes(keyword.toLowerCase()));
      });
      if (!target) return false;
      target.click();
      return true;
    })()
  `);
}

async function sendMouseClick(win: BrowserWindow, x: number, y: number) {
  win.webContents.sendInputEvent({ type: "mouseMove", x, y });
  await wait(80);
  win.webContents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
  win.webContents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
  await wait(200);
}

/** 用 CDP Input.dispatchMouseEvent 派发真实鼠标点击（隐藏窗口下也比 sendInputEvent 可靠）。 */
async function cdpMouseClick(win: BrowserWindow, x: number, y: number): Promise<void> {
  const debug = win.webContents.debugger;
  let attachedHere = false;
  try {
    if (!debug.isAttached()) {
      debug.attach("1.3");
      attachedHere = true;
    }
    await debug.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await debug.sendCommand("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
    await debug.sendCommand("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
  } finally {
    if (attachedHere && debug.isAttached()) debug.detach();
  }
}

/** 用 CDP Input.dispatchKeyEvent 派发回车（composer 聚焦时提交）。 */
async function cdpKeyEnter(win: BrowserWindow): Promise<void> {
  const debug = win.webContents.debugger;
  let attachedHere = false;
  try {
    if (!debug.isAttached()) {
      debug.attach("1.3");
      attachedHere = true;
    }
    await debug.sendCommand("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
    await debug.sendCommand("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 });
  } finally {
    if (attachedHere && debug.isAttached()) debug.detach();
  }
}

async function sendKeyboard(
  win: BrowserWindow,
  keyCode: string,
  modifiers?: Array<"control" | "meta" | "shift" | "alt">,
  settleMs = 700
) {
  win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
  await wait(80);
  win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
  await wait(settleMs);
}

function imageOperationAction(message: string, status?: ApiRequestStatus): string {
  if (status === "success") return "图片任务完成";
  if (status === "failed") return "图片任务失败";
  if (message.includes("参考图")) return "上传参考图";
  if (message.includes("提交")) return "提交图片任务";
  if (message.includes("保存")) return "保存图片";
  if (message.includes("等待")) return "等待图片结果";
  return "图片任务进度";
}

function postCallback(request: ImageRequest) {
  if (!request.callbackUrl) return;
  void fetch(request.callbackUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(toPublicImageRequest(request)),
    signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS)
  }).catch(() => undefined);
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "Gemini 图片执行器未知错误";
}

function wait(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
