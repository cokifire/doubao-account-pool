import fs from "node:fs/promises";
import path from "node:path";
import type { AppDatabase } from "./database.js";
import { AccountTaskScheduler } from "./account-scheduler.js";
import { chatUrlForAppType } from "./app-site.js";
import { putImage } from "./image-store.js";
import { waitForReadiness } from "./readiness.js";
import type { PageSession } from "./chrome-cdp.js";
import type { ChromePool } from "./chrome-pool.js";
import {
  classifyGeminiFailure,
  pickNewImageUrls,
  shouldRefundGeminiQuota,
  type GeminiFailureCode
} from "./gemini-page-state.js";
import {
  GEMINI_COMPOSER_SELECTOR,
  GEMINI_FILE_INPUT_SELECTOR,
  GEMINI_IMAGE_FILE_INPUT_SELECTOR,
  GEMINI_UPLOAD_BUTTON_SELECTOR
} from "./gemini-selectors.js";
import { toPublicImageRequest } from "./public-api.js";
import type { Account, ApiRequestStatus, AppSettings, ImageRequest } from "./types.js";

type DataChangedCallback = () => void;

const PAGE_LOAD_TIMEOUT_MS = 45000;
const SESSION_WAIT_MS = 45000;
const COMPOSER_WAIT_MS = 20000;
const SUBMIT_CONFIRM_TIMEOUT_MS = 20000;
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
  private readonly activePages = new Map<string, PageSession>();
  private stuckTaskTimer: ReturnType<typeof setInterval> | null = null;
  private readonly stuckTaskTimeoutMs = 30 * 60 * 1000;

  constructor(
    private readonly database: AppDatabase,
    private readonly onDataChanged: DataChangedCallback,
    private readonly chromePool: ChromePool
  ) {
    this.scheduler = new AccountTaskScheduler(
      () => this.database.getSettings().maxConcurrentAccounts,
      async (item) => this.execute(item.requestId),
      (error) => console.error("Gemini 图片执行器异常", error)
    );
  }

  startStuckTaskWatcher(intervalMs = 60 * 1000) {
    if (this.stuckTaskTimer) return;
    // 重启后执行标签页已被销毁，遗留的 accepted/running 任务不再可能继续，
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
      const page = this.activePages.get(request.requestId);
      if (page) void page.close().catch(() => undefined);
      this.activePages.delete(request.requestId);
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
    let page: PageSession | null = null;
    let submitted = false;
    let keepWindowOpen = false;

    try {
      await this.updateProgress(requestId, "running", "正在打开 Gemini 执行页面");
      this.database.updateAccount({ id: account.id, currentStatus: "busy" });

      const entryUrl = chatUrlForAppType(settings, account.appType);
      page = await this.chromePool.openPage(account, entryUrl);
      this.activePages.set(requestId, page);
      await page.waitForLoad(PAGE_LOAD_TIMEOUT_MS);

      // 必须等 SPA 完整渲染出可交互输入框和页面控件，不能仅凭 interactive 状态的空 textarea 判定就绪。
      const sessionState = await waitForGeminiSession(page, SESSION_WAIT_MS);
      if (sessionState === "logged_out") {
        this.database.updateAccount({
          id: account.id,
          loginStatus: "logged_out",
          currentStatus: "login_required"
        });
        keepWindowOpen = true;
        throw new Error("Gemini 账号未登录，已打开登录标签页，请在真实浏览器登录后重试");
      }
      if (sessionState === "unknown") {
        const state = await describeComposerState(page);
        throw new Error(`Gemini 页面未在 ${SESSION_WAIT_MS / 1000} 秒内渲染就绪。${state}`);
      }

      await this.updateProgress(requestId, "running", "正在定位 Gemini 输入框");
      const referenceImagePaths = request.referenceImagePaths;
      if (referenceImagePaths.length) {
        await uploadReferenceImage(page, referenceImagePaths);
      }

      if (request.aspectRatio) {
        await this.updateProgress(requestId, "running", "正在切换到图片生成模式");
        await enterImageMode(page);
      }

      const baselineUrls = await collectPageImageUrls(page);
      await fillPrompt(page, request.prompt);

      // Gemini 新版页面只有在提示词写入后才会显示图片比例控件。
      if (request.aspectRatio) {
        await this.updateProgress(requestId, "running", `正在设置图片比例 ${request.aspectRatio}`);
        await setImageAspectRatio(page, request.aspectRatio);
      }

      await this.updateProgress(requestId, "running", "正在提交 Gemini 图片生成");

      // 每次只执行一个提交动作，并轮询确认；页面加载/切换期间不重复提交。
      let sent = false;
      let lastSubmissionState: Awaited<ReturnType<typeof waitForSubmission>> = "pending";
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await submitPrompt(page);
        lastSubmissionState = await waitForSubmission(page, request.prompt, SUBMIT_CONFIRM_TIMEOUT_MS);
        if (lastSubmissionState === "submitted") {
          sent = true;
          break;
        }
        if (lastSubmissionState === "pending") break;
      }

      if (!sent) {
        const state = await describeComposerState(page);
        const reason = lastSubmissionState === "pending"
          ? "提交后页面持续加载，未继续重复提交"
          : "提示词仍停留在输入框";
        throw new GeminiPageFailureError(`提交后未检测到提示词已发送（${reason}）。${state}`, "submission_failed");
      }
      submitted = true;

      await this.updateProgress(requestId, "running", "已提交，等待 Gemini 生成图片");
      const newImageUrls = await waitForResultImages(page, baselineUrls, settings.generationTimeoutSeconds);
      if (!newImageUrls.length) {
        throw new GeminiPageFailureError("Gemini 未返回可下载的生成图片", "generation_failed");
      }

      await this.updateProgress(requestId, "running", `已获取 ${newImageUrls.length} 张图片，正在处理`);
      const outputImagePaths = await captureImages(page, requestId, newImageUrls);
      if (!outputImagePaths.length) {
        throw new GeminiPageFailureError("图片下载或保存失败", "generation_failed");
      }

      await this.updateProgress(requestId, "success", `图片生成完成，已生成 ${outputImagePaths.length} 张图片`, outputImagePaths);
      this.database.updateAccount({ id: account.id, currentStatus: "idle" });

      if (settings.autoCloseExecutorWindow && !settings.showExecutorWindow) {
        await page.close().catch(() => undefined);
        page = null;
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
        currentStatus: /未登录|未登入|not logged in/i.test(message) ? "login_required" : "idle"
      });
      this.onDataChanged();
      if (page && !settings.showExecutorWindow && !keepWindowOpen) {
        await page.close().catch(() => undefined);
        page = null;
      }
    } finally {
      this.activePages.delete(requestId);
    }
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

interface GeminiComposerState {
  tag: string;
  text: string;
  interactive: boolean;
  disabled: boolean;
  readOnly: boolean;
}

interface GeminiPageState {
  readyState: string;
  bodyText: string;
  mainText: string;
  hasShellControls: boolean;
  loggedOut: boolean;
  generationStarted: boolean;
  composer: GeminiComposerState | null;
  controls: string[];
}

/** 一次采样页面加载、登录、输入框与生成状态，避免多个脚本之间页面发生变化。 */
async function readGeminiPageState(page: PageSession): Promise<GeminiPageState> {
  return runPageScript<GeminiPageState>(page, `
    (() => {
      const normalize = (value) => (value || '').replace(/\\s+/g, ' ').trim();
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 8 && rect.height > 8 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const bodyText = normalize(document.body?.innerText || '');
      const mainText = normalize(document.querySelector('chat-window')?.innerText || bodyText);
      const controlNodes = Array.from(document.querySelectorAll('button, [role="button"], gem-button, gem-icon-button')).filter(visible);
      const controls = controlNodes.slice(-20).map((el) => {
        const label = normalize(el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('title'));
        const disabled = Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true');
        return el.tagName.toLowerCase() + '=' + (label || '(无文本)') + (disabled ? '[禁用]' : '');
      });
      const loggedOut = /Sign in to Gemini|请先登录|请先登入|登录 Gemini|登入 Gemini|(?:登录|登入|登錄)即可(?:保存|体验)/.test(bodyText)
        || controlNodes.some((el) => /^(?:登录|登入|登錄|Sign in)$/i.test(normalize(el.textContent)));
      const editors = Array.from(document.querySelectorAll(${JSON.stringify(GEMINI_COMPOSER_SELECTOR)})).filter(visible);
      const editable = editors.find((el) => el.isContentEditable || el.tagName === 'TEXTAREA' || el.getAttribute('role') === 'textbox')
        || editors[0];
      const composer = editable ? {
        tag: editable.tagName.toLowerCase(),
        text: normalize(editable.value ?? editable.innerText ?? editable.textContent),
        interactive: Boolean(editable.isContentEditable || editable.tagName === 'TEXTAREA' || editable.getAttribute('role') === 'textbox')
          && !editable.disabled && !editable.readOnly && editable.getAttribute('aria-disabled') !== 'true',
        disabled: Boolean(editable.disabled || editable.getAttribute('aria-disabled') === 'true'),
        readOnly: Boolean(editable.readOnly)
      } : null;
      const generationStarted = /Creating your image|正在建立(?:你的)?圖片|正在生成图片|Gemini 正在(?:輸入|输入)|Gemini is thinking|停止回覆|Stop response/i.test(mainText);
      return {
        readyState: document.readyState,
        bodyText: bodyText.slice(-1200),
        mainText: mainText.slice(-1200),
        hasShellControls: controls.length >= 2 && bodyText.length > 0,
        loggedOut,
        generationStarted,
        composer,
        controls
      };
    })()
  `);
}

/** 等待 Gemini 完整渲染并判定会话状态；未登录页面也可能有输入框，不能只看输入框。 */
async function waitForGeminiSession(page: PageSession, timeoutMs: number): Promise<"ready" | "logged_out" | "unknown"> {
  const deadline = Date.now() + timeoutMs;
  let stableSamples = 0;
  for (;;) {
    const state = await readGeminiPageState(page);
    const shellReady = state.readyState === "complete" && state.hasShellControls;
    if (shellReady && state.loggedOut) return "logged_out";
    if (shellReady && state.composer?.interactive) {
      stableSamples += 1;
      if (stableSamples >= 2) return "ready";
    } else {
      stableSamples = 0;
    }
    if (Date.now() >= deadline) return "unknown";
    await wait(500);
  }
}

async function collectPageImageUrls(page: PageSession) {
  return runPageScript<string[]>(page, `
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

async function uploadReferenceImage(page: PageSession, imagePaths: string[]) {
  const resolvedPaths = imagePaths.map((p) => path.resolve(p));
  for (const resolvedPath of resolvedPaths) {
    const stat = await fs.stat(resolvedPath).catch(() => null);
    if (!stat?.isFile()) throw new Error(`参考图不存在：${resolvedPath}`);
  }

  // 图片 file input 只有在点开「上傳與工具」菜单后才会出现在 DOM 里；先直接尝试注入，失败再点开菜单。
  if (await setFileInputs(page, resolvedPaths)) {
    await wait(2500 + Math.min(resolvedPaths.length, 10) * 800);
    return;
  }

  if (!(await clickUploadButton(page))) {
    const controls = await describePageControls(page);
    throw new Error(`未找到 Gemini 上传按钮。可见控件：${controls}`);
  }
  await wait(1200);

  if (await setFileInputs(page, resolvedPaths)) {
    await wait(2500 + Math.min(resolvedPaths.length, 10) * 800);
    return;
  }

  const controls = await describePageControls(page);
  throw new Error(`没有找到 Gemini 页面的图片上传控件。可见控件：${controls}`);
}

async function setFileInputs(page: PageSession, filePaths: string[]): Promise<boolean> {
  // 优先注入图片专用 input（accept 含 image），避免误命中「文档/代码」类的隐藏 input。
  if (await page.setFileInputFiles(GEMINI_IMAGE_FILE_INPUT_SELECTOR, filePaths)) return true;
  return page.setFileInputFiles(GEMINI_FILE_INPUT_SELECTOR, filePaths);
}

/** 点击加号上传按钮（simplified-input-menu 里的 gem-icon-button，与 enterImageMode 用同一个入口）。 */
async function clickUploadButton(page: PageSession): Promise<boolean> {
  return runPageScript<boolean>(page, `
    (() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 6 && rect.height > 6 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const picker = Array.from(document.querySelectorAll('simplified-input-menu gem-icon-button')).find(visible);
      if (picker) { picker.click(); return true; }
      const byLabel = Array.from(document.querySelectorAll(${JSON.stringify(GEMINI_UPLOAD_BUTTON_SELECTOR)})).find(visible);
      if (byLabel) { byLabel.click(); return true; }
      return false;
    })()
  `);
}

/** 进入图片生成模式：先点模型选择器展开菜单，再点「建立图像 / Create image」。 */
async function enterImageMode(page: PageSession) {
  // 冷加载时模型选择器（simplified-input-menu）会晚于输入框出现，轮询重试最多 ~10s。
  let clicked = false;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (await clickModelPicker(page)) {
      clicked = true;
      break;
    }
    await wait(1000);
  }
  if (!clicked) {
    const controls = await describePageControls(page);
    throw new Error(`未找到模型选择器按钮。可见控件：${controls}`);
  }

  // 菜单项异步渲染，轮询重试点击图片模式项（覆盖简繁英及新版「图片/圖片」）。
  const imageModeLabels = [
    "建立圖像", "建立图像", "創建圖像", "创建图像", "生成圖像", "生成图像",
    "生成圖片", "生成图片", "圖片", "图片", "图像", "Create image", "Image", "Image generation"
  ];
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (await clickByExactText(page, imageModeLabels)) return;
    await wait(1000);
  }
  const controls = await describePageControls(page);
  throw new Error(`未找到「建立图像」图片模式控件。可见控件：${controls}`);
}

/** 点模型选择器按钮：稳定结构 simplified-input-menu > gem-icon-button。 */
async function clickModelPicker(page: PageSession): Promise<boolean> {
  return runPageScript<boolean>(page, `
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
async function setImageAspectRatio(page: PageSession, ratio: string) {
  await waitForRatioControl(page);

  // 冷加载时比例控件（input-companion-chip）晚于图片模式出现，轮询重试最多 ~20s。
  let ratioControlClicked = false;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (await clickRatioControl(page)) {
      ratioControlClicked = true;
      break;
    }
    await wait(1000);
  }

  if (!ratioControlClicked) {
    const controls = await describePageControls(page);
    throw new Error(`未找到图片比例控件。可见控件：${controls}`);
  }

  // 下拉可能因动画/渲染延迟未立即展开，尝试多次：点开 → 选选项。
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await wait(attempt === 0 ? 1200 : 800);
    if (await clickAspectRatioOption(page, ratio)) {
      await wait(900);
      return;
    }
    // 选项没出现，再点一次比例控件展开下拉。
    await clickRatioControl(page).catch(() => undefined);
  }

  const state = await describeRatioState(page);
  throw new Error(`未找到比例选项 ${ratio}。${state}`);
}

/** 针对比例控件做专项诊断：列出 input-companion 里的 chip 与页面上所有比例样文本元素。 */
async function describeRatioState(page: PageSession): Promise<string> {
  return runPageScript<string>(page, `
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
async function waitForRatioControl(page: PageSession) {
  try {
    await waitForReadiness({
      stage: "gemini_ratio_control",
      stableSamples: 1,
      timeoutMs: 8000,
      probe: async () => runPageScript<boolean>(page, `(() => Boolean(document.querySelector('input-companion-chip > gem-button')))()`)
    });
  } catch {
    // 超时也继续，clickRatioControl 会用详细诊断报错。
  }
}

/** 点击比例控件：定位到「顯示比例 / 比例 / aspect」chip 里的 gem-button，用 CDP 真实点击。 */
async function clickRatioControl(page: PageSession): Promise<boolean> {
  const point = await runPageScript<{ x: number; y: number } | null>(page, `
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
  await cdpMouseClick(page, point.x, point.y);
  return true;
}

async function clickAspectRatioOption(page: PageSession, ratio: string): Promise<boolean> {
  const point = await runPageScript<{ x: number; y: number } | null>(page, `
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
  await cdpMouseClick(page, point.x, point.y);
  return true;
}

/** 按精确文本点击一个可见控件（用于「建立图像」这类菜单项）。 */
async function clickByExactText(page: PageSession, labels: string[]): Promise<boolean> {
  return runPageScript<boolean>(page, `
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
async function describePageControls(page: PageSession): Promise<string> {
  return runPageScript<string>(page, `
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

async function fillPrompt(page: PageSession, prompt: string) {
  const typedPrompt = prompt.replace(/\s*\n+\s*/g, "，").trim();
  const target = await waitForComposerTarget(page);
  if (!target) throw new Error("没有找到可交互的 Gemini 提示词输入框");

  await sendMouseClick(page, target.x, target.y);
  if (!(await focusComposer(page))) throw new Error("Gemini 提示词输入框无法获得焦点");
  await sendKeyboard(page, "A", ["control"], 100);
  await sendKeyboard(page, "Backspace", undefined, 100);
  await page.insertText(typedPrompt);

  // insertText 后输入法/框架可能异步更新 value，必须回读确认提示词真正落入输入框。
  if (!(await waitForPromptText(page, typedPrompt, 10000))) {
    const state = await describeComposerState(page);
    throw new Error(`提示词写入输入框后未回读到预期内容。${state}`);
  }
}

async function submitPrompt(page: PageSession) {
  // 优先点击已渲染且可用的发送按钮；按钮尚未出现时先等待，避免 Enter 在页面半成品状态误提交。
  const point = await waitForSendButtonPoint(page, 10000);
  if (point) {
    await cdpMouseClick(page, point.x, point.y);
    return;
  }

  // 按钮始终未出现时，确认输入框仍可交互，再用 Enter 兜底。
  if (!(await focusComposer(page))) throw new Error("提交时 Gemini 提示词输入框不可用");
  await cdpKeyEnter(page);
}

/** 按文本定位发送按钮（傳送/发送/發送/送出/send），返回中心坐标。 */
async function findSendButtonPoint(page: PageSession): Promise<{ x: number; y: number } | null> {
  return runPageScript<{ x: number; y: number } | null>(page, `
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

/** 等待发送按钮出现并可用；Gemini 会在提示词写入后异步启用它。 */
async function waitForSendButtonPoint(page: PageSession, timeoutMs: number): Promise<{ x: number; y: number } | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const point = await findSendButtonPoint(page);
    if (point) return point;
    if (Date.now() >= deadline) return null;
    await wait(300);
  }
}

/** 回读输入框，确认提示词已完整写入。 */
async function waitForPromptText(page: PageSession, prompt: string, timeoutMs: number): Promise<boolean> {
  const expected = prompt.replace(/\s+/g, " ").trim();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await readGeminiPageState(page);
    if (state.composer && state.composer.text.includes(expected)) return true;
    if (Date.now() >= deadline) return false;
    await wait(300);
  }
}

/**
 * 提交后确认状态：
 * - submitted：输入框已清空，或页面已进入输入/生成状态；
 * - pending：页面仍在加载/切换，不能再次提交；
 * - not_submitted：页面稳定后提示词仍在输入框，可安全重试一次。
 */
async function waitForSubmission(
  page: PageSession,
  prompt: string,
  timeoutMs: number
): Promise<"submitted" | "pending" | "not_submitted"> {
  const expected = prompt.replace(/\s+/g, " ").trim();
  const deadline = Date.now() + timeoutMs;
  const notBefore = Date.now() + 5000;
  let stablePromptSamples = 0;

  for (;;) {
    const state = await readGeminiPageState(page);
    const shellReady = state.readyState === "complete" && state.hasShellControls;

    if (shellReady && state.generationStarted) return "submitted";
    if (shellReady && state.composer && !state.composer.text) return "submitted";
    if (shellReady && state.composer && !state.composer.text.includes(expected)) return "submitted";

    if (shellReady && state.composer && state.composer.text.includes(expected)) {
      stablePromptSamples += 1;
      if (stablePromptSamples >= 3 && Date.now() >= notBefore) return "not_submitted";
    } else {
      stablePromptSamples = 0;
    }

    if (Date.now() >= deadline) return "pending";
    await wait(500);
  }
}

/** 失败时 dump 页面加载状态、输入框与可见控件，区分“未加载”与“未提交”。 */
async function describeComposerState(page: PageSession): Promise<string> {
  const state = await readGeminiPageState(page);
  const editor = state.composer
    ? `${state.composer.tag}=${state.composer.text ? state.composer.text.slice(0, 60) : "(空)"}${state.composer.interactive ? "" : "[不可编辑]"}`
    : "(无可见输入框)";
  return `readyState=${state.readyState} || 输入框: ${editor} || 控件: ${state.controls.join(" | ") || "(无)"} || 页面文本: ${state.mainText.slice(-120) || "(空)"}`;
}

async function waitForComposerTarget(page: PageSession): Promise<{ x: number; y: number } | null> {
  try {
    await waitForReadiness({
      stage: "gemini_composer",
      stableSamples: 2,
      timeoutMs: COMPOSER_WAIT_MS,
      probe: async () => Boolean(await findComposerPoint(page))
    });
    return findComposerPoint(page);
  } catch {
    return null;
  }
}

async function findComposerPoint(page: PageSession): Promise<{ x: number; y: number } | null> {
  return runPageScript<{ x: number; y: number } | null>(page, `
    (() => {
      const editors = Array.from(document.querySelectorAll(${JSON.stringify(GEMINI_COMPOSER_SELECTOR)}));
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 8 && rect.height > 8 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const visibleEditors = editors.filter(visible);
      const target = visibleEditors.find((el) => {
        const editable = el.isContentEditable || el.tagName === 'TEXTAREA' || el.getAttribute('role') === 'textbox';
        return editable && !el.disabled && !el.readOnly && el.getAttribute('aria-disabled') !== 'true';
      });
      if (!target) return null;
      const rect = target.getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    })()
  `);
}

async function focusComposer(page: PageSession): Promise<boolean> {
  return runPageScript<boolean>(page, `
    (() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 8 && rect.height > 8 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const editors = Array.from(document.querySelectorAll(${JSON.stringify(GEMINI_COMPOSER_SELECTOR)}));
      const visibleEditors = editors.filter(visible);
      const target = visibleEditors.find((el) => {
        const editable = el.isContentEditable || el.tagName === 'TEXTAREA' || el.getAttribute('role') === 'textbox';
        return editable && !el.disabled && !el.readOnly && el.getAttribute('aria-disabled') !== 'true';
      });
      if (!target) return false;
      target.focus();
      if (typeof target.setSelectionRange === 'function') {
        target.setSelectionRange(0, target.value.length);
      } else {
        const range = document.createRange();
        range.selectNodeContents(target);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      }
      return document.activeElement === target;
    })()
  `);
}

async function waitForResultImages(page: PageSession, baselineUrls: string[], timeoutSeconds: number) {
  const timeoutMs = Math.min(Math.max(timeoutSeconds, 60), 3600) * 1000;
  const start = Date.now();
  let stableCount = 0;
  let lastNewUrls: string[] = [];

  while (Date.now() - start < timeoutMs) {
    const currentUrls = await collectPageImageUrls(page);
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
    const text = await getPageText(page);
    const code = classifyGeminiFailure(text);
    if (code !== "unknown") {
      throw new GeminiPageFailureError(`Gemini 返回失败：${text.slice(0, 160)}`, code);
    }

    // 超过 180 秒仍未检测到稳定结果图片，dump 诊断后失败，避免空等 30 分钟。
    if (Date.now() - start > 180 * 1000) {
      const diag = await describeResultImages(page);
      throw new GeminiPageFailureError(`等待 180 秒未检测到结果图片。${diag}`, "generation_failed");
    }
    await wait(3000);
  }
  return lastNewUrls;
}

/** dump 页面上所有 img / canvas / 大背景图，用于定位结果图片的真实渲染方式。 */
async function describeResultImages(page: PageSession): Promise<string> {
  return runPageScript<string>(page, `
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

/** 抓取图片字节并存内存，返回可经本地 HTTP 访问的相对路径。 */
async function captureImages(
  page: PageSession,
  requestId: string,
  urls: string[]
): Promise<string[]> {
  const results: string[] = [];
  for (let index = 0; index < urls.length; index += 1) {
    const captured = await captureImageBytes(page, urls[index]);
    if (!captured) continue;
    const id = `${requestId}-${index}`;
    putImage(id, captured.bytes, captured.contentType);
    results.push(`/v1/images/files/${id}`);
  }
  return results;
}

async function captureImageBytes(
  page: PageSession,
  url: string
): Promise<{ bytes: Buffer; contentType: string } | null> {
  if (/^https?:/i.test(url)) return captureHttpBytes(page, url);
  return captureBlobBytes(page, url);
}

/** 在页面里把 blob:/data: 图片导出为 data URL，转成字节返回。 */
async function captureBlobBytes(
  page: PageSession,
  url: string
): Promise<{ bytes: Buffer; contentType: string } | null> {
  const dataUrl = await runPageScript<string | null>(page, `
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
  if (!dataUrl) return null;
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return null;
  const contentType = dataUrl.slice(5, comma).split(";")[0] || "image/jpeg";
  return { bytes: Buffer.from(dataUrl.slice(comma + 1), "base64"), contentType };
}

/** http 图片在页面上下文里 fetch（带 Cookie 与代理），转 base64 返回。 */
async function captureHttpBytes(
  page: PageSession,
  url: string
): Promise<{ bytes: Buffer; contentType: string } | null> {
  const dataUrl = await runPageScript<string | null>(page, `
    (async () => {
      try {
        const res = await fetch(${JSON.stringify(url)}, { credentials: "include" });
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
  if (!dataUrl) return null;
  const comma = dataUrl.indexOf(",");
  if (comma < 0) return null;
  const contentType = dataUrl.slice(5, comma).split(";")[0] || "image/jpeg";
  return { bytes: Buffer.from(dataUrl.slice(comma + 1), "base64"), contentType };
}

async function getPageText(page: PageSession) {
  return runPageScript<string>(page, `(document.body?.innerText || "").replace(/\\s+/g, " ").trim()`);
}

async function runPageScript<T>(page: PageSession, script: string): Promise<T> {
  return page.evaluate<T>(script);
}

async function clickByKeywords(page: PageSession, keywords: string[]): Promise<boolean> {
  return runPageScript<boolean>(page, `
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

async function sendMouseClick(page: PageSession, x: number, y: number) {
  await page.mouseClick(x, y);
  await wait(200);
}

/** 用 CDP Input.dispatchMouseEvent 派发真实鼠标点击。 */
async function cdpMouseClick(page: PageSession, x: number, y: number): Promise<void> {
  await page.mouseClick(x, y);
}

/** 用 CDP Input.dispatchKeyEvent 派发回车（composer 聚焦时提交）。 */
async function cdpKeyEnter(page: PageSession): Promise<void> {
  await page.keyEvent("keyDown", "Enter", { code: "Enter", windowsVirtualKeyCode: 13 });
  await page.keyEvent("keyUp", "Enter", { code: "Enter", windowsVirtualKeyCode: 13 });
}

const MODIFIER_BITS: Record<string, number> = { alt: 1, control: 2, meta: 4, shift: 8 };

function keySpec(key: string): { key: string; code: string; vk: number } {
  if (key === "Backspace") return { key: "Backspace", code: "Backspace", vk: 8 };
  if (key === "Enter") return { key: "Enter", code: "Enter", vk: 13 };
  const upper = key.toUpperCase();
  return { key: upper.toLowerCase(), code: `Key${upper}`, vk: upper.charCodeAt(0) };
}

async function sendKeyboard(
  page: PageSession,
  key: string,
  modifiers?: Array<"control" | "meta" | "shift" | "alt">,
  settleMs = 700
) {
  const bits = (modifiers ?? []).reduce((acc, m) => acc + (MODIFIER_BITS[m] ?? 0), 0);
  const spec = keySpec(key);
  await page.keyEvent("keyDown", spec.key, { code: spec.code, windowsVirtualKeyCode: spec.vk, modifiers: bits });
  await page.keyEvent("keyUp", spec.key, { code: spec.code, windowsVirtualKeyCode: spec.vk, modifiers: bits });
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
