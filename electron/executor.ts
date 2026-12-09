import fs from "node:fs/promises";
import path from "node:path";
import { BrowserWindow, clipboard, session, app } from "electron";
import type { AppDatabase } from "./database.js";
import { AccountTaskScheduler } from "./account-scheduler.js";
import { buildFingerprintPreloadScript } from "./fingerprint.js";
import {
  DOUBAO_GENERATION_CONFIRM_MAX_REPLIES,
  DOUBAO_GENERATION_CONFIRM_REPLY,
  GENERATION_POLL_INTERVAL_MS,
  extractDoubaoConversationUrl,
  extractDoubaoFailureMessage,
  extractDoubaoShareUrl,
  getNewDoubaoVideoUrls,
  hasDoubaoSubmissionConfirmation,
  hasDoubaoSubmissionEvidence,
  hasNewGenerationCompletion,
  hasNewPromptOccurrence,
  hasNewTextOccurrence,
  shouldSendGenerationConfirmation,
  isDoubaoDesktopDownloadPrompt,
  isDoubaoGenerationComplete,
  isDoubaoPromptRewritePage,
  isConversationResultForCurrentTask,
  isLocalDraftDoubaoConversationUrl,
  isGenerationReadyForShare,
  isPromptMovedOutOfComposer,
  normalizeComparableText,
  selectLastConversationText
} from "./doubao-page-state.js";
import { toPublicApiRequest } from "./public-api.js";
import {
  classifyDoubaoFailure,
  shouldRefundQuota,
  type DoubaoFailureCode
} from "./failure-classification.js";
import {
  detectPageBlocker,
  type BlockerScanInput,
  type BlockerScanResult
} from "./page-blockers.js";
import { waitForReadiness } from "./readiness.js";
import {
  bezierPath,
  createRng,
  jitterDelay,
  seedFromParts,
  typingPlan
} from "./human-input.js";
import {
  COMPOSER_EDITABLE_SELECTOR,
  UPLOAD_FILE_BUTTON_SELECTOR,
  VIDEO_COMPOSITE_CONTROL_SELECTOR,
  VIDEO_DURATION_SLIDER_SELECTOR,
  VIDEO_MODEL_CONTROL_SELECTOR,
  VIDEO_OVERLAY_OPTION_SELECTOR
} from "./page-selectors.js";
import {
  durationToSliderValue,
  getVideoCompositeLabel,
  parseCompositeLabel,
  sliderValueToDuration,
  type VideoParameterRequest
} from "./video-config.js";
import {
  appTypeLabel,
  chatUrlForAppType
} from "./app-site.js";
import type { Account, ApiRequest, ApiRequestStatus, AppSettings, DoubaoModel } from "./types.js";
import { isValidDoubaoShareUrl, resolveCleanVideoUrl } from "./watermark.js";

type DataChangedCallback = () => void;
type QueueItem = {
  key: string;
  requestId: string;
  accountId: number;
  mode: "generate" | "recover";
};

type ShareRecoveryResult = {
  shareUrl: string | null;
  candidateCount: number;
  promptMatchCount: number;
  generatedMatchCount: number;
  shareFailureReason: string | null;
};

type ShareCopyResult = {
  shareUrl: string | null;
  reason: string | null;
};

/** 页面侧失败：带结构化失败码，退款与终止策略由 failure-classification 统一决定。 */
class DoubaoPageFailureError extends Error {
  readonly refundQuota: boolean;

  constructor(message: string, readonly code: DoubaoFailureCode, refundQuota?: boolean) {
    super(message);
    this.name = "DoubaoPageFailureError";
    this.refundQuota = refundQuota ?? shouldRefundQuota(code);
  }
}

class AsyncMutex {
  private tail = Promise.resolve();

  async runExclusive<T>(operation: () => Promise<T>) {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => {
      release = resolve;
    });

    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

// Electron's clipboard is process-wide. Serializing share-copy operations prevents
// parallel account windows from overwriting each other's sentinel or copied URL.
const clipboardMutex = new AsyncMutex();
const SHARE_PANEL_WAIT_MS = 3500;
// 豆包生成分享快照可能带一次网络往返，剪贴板轮询放宽到 6 秒。
const CLIPBOARD_WAIT_MS = 6000;
const CALLBACK_TIMEOUT_MS = 5000;
const VIDEO_CARD_WAIT_MS = 15000;
// 历史恢复用更短的探针：主流程已超时后才兜底，视频通常已渲染，无需长等；
// 旧会话里没有视频卡时会很快返回，避免对每个无关节话逐个等满 VIDEO_CARD_WAIT_MS。
const RECOVERY_VIDEO_PROBE_MS = 6000;
// 豆包是 SPA，输入框在页面打开/模式切换后可能晚于脚本才挂载。单次 DOM 查询会
// 把“还没渲染出来”误判成“页面没有输入框”，因此定位输入框一律走有界轮询。
const COMPOSER_WAIT_MS = 10000;
// 点「新对话」后等地址切走的窗口：切不过来也只是回到旧行为，不需要太长。
const NEW_CONVERSATION_WAIT_MS = 8000;
// 打开 /chat 后等豆包恢复到「上次会话」的窗口：账号历史会话多/网络慢时，固定 2.5s
// 的等待不足以让豆包完成「/chat → /chat/<id>」的客户端跳转。稍后旧会话被异步恢复，
// 本次提示词会被追加到旧会话里（多个视频共用一个会话，历史恢复抓到旧视频）。
const CONVERSATION_RECOVERY_WAIT_MS = 6000;

// 二次确认的回复词、宽限期与重试上限都在 doubao-page-state.ts
// （DOUBAO_GENERATION_CONFIRM_REPLY / shouldSendGenerationConfirmation）。

const callbackQueues = new Map<string, Promise<void>>();

export class DoubaoExecutor {
  private readonly scheduler: AccountTaskScheduler<QueueItem>;
  // 记录每个正在执行任务对应的浏览器窗口，便于超时/停止时强制关闭。
  private readonly activeWindows = new Map<string, BrowserWindow>();
  private stuckTaskTimer: ReturnType<typeof setInterval> | null = null;
  // 任务运行超过该时长（毫秒）没有任何进度更新，即判定为卡死并自动结束。
  private readonly stuckTaskTimeoutMs = 30 * 60 * 1000;

  constructor(
    private readonly database: AppDatabase,
    private readonly onDataChanged: DataChangedCallback
  ) {
    this.scheduler = new AccountTaskScheduler(
      () => this.database.getSettings().maxConcurrentAccounts,
      async (item) => {
        if (item.mode === "recover") {
          await this.recoverResult(item.requestId);
        } else {
          await this.execute(item.requestId);
        }
      },
      (error) => console.error("豆包并行执行器异常", error)
    );
  }

  /**
   * 启动卡死任务巡视：周期性检查数据库中仍处于 running 状态、
   * 但超过 30 分钟没有任何进度更新的任务（豆包端往往早已结束），
   * 自动将其标记为失败并退回预扣额度，避免界面永久卡在「执行中」。
   */
  startStuckTaskWatcher(intervalMs = 60 * 1000) {
    if (this.stuckTaskTimer) return;
    // 启动时立即扫描一次，清理历史遗留的卡死任务。
    this.scanStuckTasks();
    this.stuckTaskTimer = setInterval(() => this.scanStuckTasks(), intervalMs);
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
      .listApiRequests(1000)
      .filter((request) => {
        if (request.status !== "running") return false;
        const updatedAt = Date.parse(request.updatedAt);
        if (Number.isNaN(updatedAt)) return false;
        return now - updatedAt > this.stuckTaskTimeoutMs;
      });
    for (const request of stuck) {
      try {
        this.database.refundQuota(request.accountId!, request.model);
      } catch {
        // 额度退回失败不阻断任务结束。
      }
      this.database.updateApiRequest({
        requestId: request.requestId,
        status: "failed",
        message: "任务运行超过 30 分钟无返回数据，已自动结束"
      });
      this.database.updateAccount({
        id: request.accountId!,
        currentStatus: "idle"
      });
      // 关闭可能仍然挂起的执行窗口。
      const win = this.activeWindows.get(request.requestId);
      if (win && !win.isDestroyed()) win.close();
      this.activeWindows.delete(request.requestId);
      console.log(`已自动结束卡死任务 ${request.requestId}（超过 30 分钟无返回）`);
    }
  }


  enqueue(requestId: string) {
    this.enqueueItem(requestId, "generate");
  }

  enqueueRecovery(requestId: string) {
    this.enqueueItem(requestId, "recover");
  }

  private enqueueItem(requestId: string, mode: QueueItem["mode"]) {
    const request = this.database.getApiRequest(requestId);
    if (!request?.accountId) return false;
    return this.scheduler.enqueue({
      key: requestId,
      requestId,
      accountId: request.accountId,
      mode
    });
  }

  private async recoverResult(requestId: string) {
    const request = this.database.getApiRequest(requestId);
    if (!request?.accountId) return;

    const account = this.database.getAccount(request.accountId);
    if (!account) return;

    const settings = this.database.getSettings();
    let win: BrowserWindow | null = null;

    try {
      const siteLabel = appTypeLabel(account.appType);
      await this.updateProgress({
        requestId,
        status: "running",
        message: `正在定位${siteLabel}已生成视频并重试复制分享链接`
      });
      this.database.updateAccount({ id: account.id, currentStatus: "busy" });

      win = await this.createExecutionWindow(account, settings);
      this.activeWindows.set(requestId, win);
      initHumanization(win, account.id, request.prompt, settings);
      await loadUrl(win, chatUrlForAppType(settings, account.appType));
      await wait(2500);
      await dismissDoubaoDesktopDownloadPrompt(win);

      if (await looksLoggedOut(win)) {
        throw new Error(`${siteLabel}账号未登录，无法恢复视频结果`);
      }

      const recovery = await findGeneratedConversationAndCopyShare(
        win,
        request.prompt,
        request.doubaoThreadUrl
      );
      if (!recovery.shareUrl) {
        throw new Error(
          `未找到可恢复的${siteLabel}视频：历史链接 ${recovery.candidateCount} 条，提示词匹配 ${recovery.promptMatchCount} 条，确认已生成 ${recovery.generatedMatchCount} 条，仍未复制到分享链接${recovery.shareFailureReason ? `（${recovery.shareFailureReason}）` : ""}`
        );
      }
      this.recordOperation(
        requestId,
        "复制分享地址",
        "success",
        `已复制并确认${siteLabel}分享页包含视频资源`,
        recovery.shareUrl
      );
      const resolvedVideo = await this.resolveCleanVideoForVerifiedShare(
        requestId,
        settings,
        recovery.shareUrl
      );
      const shareUrl = resolvedVideo.shareUrl;
      const cleanVideo = resolvedVideo.cleanVideo;
      const cleanVideoUrl = cleanVideo.url;
      const outputVideoPath = await downloadCleanVideoIfNeeded(settings, requestId, cleanVideoUrl);
      await this.updateProgress({
        requestId,
        status: "success",
        message: outputVideoPath
          ? `已恢复结果，去水印 MP4 已验证并保存到本地（${formatWatermarkResolution(cleanVideo)}）`
          : `已恢复结果，去水印 MP4 地址已验证（${formatWatermarkResolution(cleanVideo)}）`,
        doubaoThreadUrl: shareUrl,
        rawVideoUrl: null,
        cleanVideoUrl,
        outputVideoPath
      });
      this.database.updateAccount({ id: account.id, currentStatus: "idle" });
    } catch (error) {
      const message = errorMessage(error);
      await this.failRequest(request, `恢复结果失败：${message}`, false);
      this.database.updateAccount({
        id: account.id,
        currentStatus: /未登录|登录/.test(message) ? "login_required" : "idle"
      });
      this.onDataChanged();
    } finally {
      this.activeWindows.delete(requestId);
      // 调试显示窗口时保留窗口，便于查看恢复流程中的页面状态。
      if (win && !win.isDestroyed() && !settings.showExecutorWindow) win.close();
    }
  }

  private async execute(requestId: string) {
    const request = this.database.getApiRequest(requestId);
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
    const siteLabel = appTypeLabel(account.appType);
    let win: BrowserWindow | null = null;
    let submittedToDoubao = false;
    let keepWindowOpen = false;

    try {
      await this.updateProgress({
        requestId,
        status: "running",
        message: `正在打开${siteLabel}执行窗口`
      });
      this.database.updateAccount({ id: account.id, currentStatus: "busy" });

      win = await this.createExecutionWindow(account, settings);
      this.activeWindows.set(requestId, win);
      initHumanization(win, account.id, request.prompt, settings);
      await loadUrl(win, chatUrlForAppType(settings, account.appType));
      await wait(2500);
      await dismissDoubaoDesktopDownloadPrompt(win);

      if (await looksLoggedOut(win)) {
        this.database.updateAccount({
          id: account.id,
          loginStatus: "logged_out",
          currentStatus: "login_required"
        });
        keepWindowOpen = true;
        if (!win.isVisible()) {
          win.show();
        }
        throw new Error(`${siteLabel}账号未登录，已打开登录窗口，请登录后重试`);
      }

      // 先开新对话：入口地址会恢复上一次任务的会话，直接提交会把提示词追加到旧会话里，
      // 旧会话残留的内容（未回复的确认面板等）还会污染提交前的整页基线。
      // 必须在切换视频模式之前做——模式是跟着会话走的。
      await this.updateProgress({
        requestId,
        status: "running",
        message: `正在开启${siteLabel}新对话`
      });
      await startNewConversation(win);

      await this.updateProgress({
        requestId,
        status: "running",
        message: `正在切换${siteLabel}视频生成模式`
      });
      await activateVideoMode(win, request.model);

      // 选模型本身就可能触发会员升级面板；此时尚未提交，fail-closed 只会退额度不提交。
      const modeBlocker = await inspectPageBlockers(win);
      if (modeBlocker.blocked) {
        throw new DoubaoPageFailureError(
          `${siteLabel}页面出现${describeBlocker(modeBlocker.code)}拦截，未提交提示词（${modeBlocker.evidence}）`,
          modeBlocker.code
        );
      }

      // 时长 / 比例是可选参数：只有请求显式指定时才操作页面控件，
      // 未指定时保持豆包自己的默认值，避免给既有调用方引入额外点击。
      const videoParameters: VideoParameterRequest = {
        duration: request.duration,
        aspectRatio: request.aspectRatio
      };
      if (videoParameters.duration || videoParameters.aspectRatio) {
        await this.updateProgress({
          requestId,
          status: "running",
          message: `正在配置视频生成参数（${describeVideoParameters(videoParameters)}）`
        });
        await configureVideoParameters(win, videoParameters);
      }

      // 前一次失败的任务可能在输入框/参考图区残留内容，先清理一遍，
      // 否则新提示词会和旧的拼接、参考图也会叠加。
      await clearComposer(win);

      // 提交前再确认视频生成模式仍在：模式可能因页面状态回退而丢失，
      // 导致提示词被当成普通聊天（只回文字、不生成视频）。丢失则重新进入。
      if (!(await findCompositeTriggerPoint(win))) {
        await this.updateProgress({
          requestId,
          status: "running",
          message: `检测到${siteLabel}视频生成模式已丢失，正在重新进入`
        });
        await activateVideoMode(win, request.model);
      }

      const referenceImagePaths = request.referenceImagePaths && request.referenceImagePaths.length
        ? request.referenceImagePaths
        : (request.referenceImagePath ? [request.referenceImagePath] : []);
      if (referenceImagePaths.length) {
        await this.updateProgress({
          requestId,
          status: "running",
          message: `正在上传参考图（${referenceImagePaths.length} 张）`
        });
        await uploadReferenceImage(win, referenceImagePaths);
      }

      await this.updateProgress({
        requestId,
        status: "running",
        message: "正在填写提示词"
      });
      await fillPrompt(win, request.prompt);

      await this.updateProgress({
        requestId,
        status: "running",
        message: `正在提交${siteLabel}生成`
      });
      const generationBaseline = await inspectGenerationPage(win);
      await submitPromptAndWait(win, request.model, request.prompt);
      const submittedConversationUrl = await waitForSubmittedConversationUrl(win);
      if (submittedConversationUrl) {
        submittedToDoubao = true;
        await this.updateProgress({
          requestId,
          status: "running",
          message: `已记录本次${siteLabel}会话地址，等待视频完成`,
          doubaoThreadUrl: submittedConversationUrl
        });
      } else if (await hasSubmissionEvidenceOnPage(win, request.prompt)) {
        // 会话地址还没转正（仍是 /chat/local_... 草稿）不代表没发出去：
        // 长提示词 + 多张参考图时，豆包会先把消息回显到聊天区、助手进入思考，
        // 过更久才切成正式会话。只要聊天区已有本次提示词，就认定已提交并继续等待，
        // 否则会把正在生成的任务掐断、还错误地退回额度（doubao-cb788c37cbde4f74）。
        submittedToDoubao = true;
        await this.updateProgress({
          requestId,
          status: "running",
          message: `已提交${siteLabel}（会话地址尚未转正），等待视频完成`
        });
      } else {
        // 聊天区里找不到本次提示词（输入框已清空也没回显），说明提示词没真正发出，
        // 任务快速失败并退还额度，避免空等到生成超时。
        throw new DoubaoPageFailureError(
          `提交${siteLabel}后未检测到正式会话地址，${siteLabel}未真正创建本次对话，可能提示词未发送成功`,
          "submission_failed"
        );
      }

      await this.updateProgress({
        requestId,
        status: "running",
        message: `已提交${siteLabel}，等待视频完成并复制分享链接`
      });

      const generationResult = await waitForGenerationResult(
        win,
        settings.generationTimeoutSeconds,
        generationBaseline.pageText,
        generationBaseline.videoUrls,
        generationBaseline.playableVideoCount,
        generationBaseline.videoCardCount,
        request.prompt,
        submittedConversationUrl,
        siteLabel,
        async (message) => {
        await this.updateProgress({ requestId, status: "running", message });
        }
      );

      if (!generationResult.shareUrl) {
        throw new Error(
          `视频已生成，但未提取到${siteLabel}分享链接，无法获取去水印视频${generationResult.shareFailureReason ? `（${generationResult.shareFailureReason}）` : ""}`
        );
      }

      this.recordOperation(
        requestId,
        "复制分享地址",
        "success",
        `已复制并确认${siteLabel}分享链接`,
        generationResult.shareUrl
      );

      // 分享链接一旦复制成功，立即把 doubaoThreadUrl 更新为正式的 /thread/ 分享地址。
      // 否则提交时记录的 /chat/<id> 会话地址会一直保留到成功路径，去水印失败时
      // 请求结果里的 thread_url 就会是 /chat/ 而非 /thread/，导致链接不可用。
      await this.updateProgress({
        requestId,
        status: "running",
        message: `已确认${siteLabel}分享链接`,
        doubaoThreadUrl: generationResult.shareUrl
      });

      if (!request.removeWatermark) {
        throw new Error("接口仅返回去水印视频，本次请求未启用去水印");
      }

      const resolvedVideo = await this.resolveCleanVideoForVerifiedShare(
        requestId,
        settings,
        generationResult.shareUrl
      );
      const doubaoThreadUrl = resolvedVideo.shareUrl;
      const cleanVideo = resolvedVideo.cleanVideo;
      const cleanVideoUrl = cleanVideo.url;
      const outputVideoPath = await downloadCleanVideoIfNeeded(settings, requestId, cleanVideoUrl);

      await this.updateProgress({
        requestId,
        status: "success",
        message: outputVideoPath
          ? `视频生成完成，去水印 MP4 已验证并保存到本地（${formatWatermarkResolution(cleanVideo)}）`
          : `视频生成完成，去水印 MP4 地址已验证（${formatWatermarkResolution(cleanVideo)}）`,
        doubaoThreadUrl,
        rawVideoUrl: null,
        cleanVideoUrl,
        outputVideoPath
      });
      this.database.updateAccount({ id: account.id, currentStatus: "idle" });

      // 调试时显示窗口的优先级高于自动关闭：勾选后无论是否开启“完成后自动关闭”，
      // 都保留窗口供排查，避免成功瞬间窗口被关掉。
      if (settings.autoCloseExecutorWindow && !settings.showExecutorWindow) {
        win.close();
      }
    } catch (error) {
      // 退款策略由失败码统一决定：未提交一律退，已提交则看平台是否真正扣费。
      const failureCode: DoubaoFailureCode = error instanceof DoubaoPageFailureError ? error.code : "unknown";
      const refundQuota = !submittedToDoubao
        || (failureCode !== "unknown" && shouldRefundQuota(failureCode));
      if (refundQuota) {
        this.database.refundQuota(account.id, request.model);
      }
      const diagnosticsDir = await captureExecutionDiagnostics(win, requestId);
      const lastConversationText = await readLastConversationText(win);
      const suffix = diagnosticsDir ? `；诊断截图已保存到 ${diagnosticsDir}` : "";
      const replySuffix = lastConversationText ? `；对话最后内容：${lastConversationText}` : "";
      if (diagnosticsDir && lastConversationText) {
        await fs.writeFile(path.join(diagnosticsDir, "last-message.txt"), lastConversationText, "utf8")
          .catch(() => undefined);
      }
      await this.failRequest(request, errorMessage(error) + suffix + replySuffix, refundQuota);
      this.database.updateAccount({
        id: account.id,
        currentStatus: keepWindowOpen ? "login_required" : "idle"
      });
      this.onDataChanged();
      if (win && !settings.showExecutorWindow && !keepWindowOpen && !win.isDestroyed()) {
        win.close();
      }
    } finally {
      this.activeWindows.delete(requestId);
    }
  }

  private async updateProgress(input: Parameters<AppDatabase["updateApiRequest"]>[0]) {
    const updated = this.database.updateApiRequest(input);
    this.database.appendOperationLog({
      requestId: updated.requestId,
      accountId: updated.accountId,
      action: operationAction(input.message || "", input.status),
      status: input.status === "failed" ? "failed" : input.status === "success" ? "success" : "info",
      message: input.message || "",
      targetUrl: input.doubaoThreadUrl || input.rawVideoUrl || input.cleanVideoUrl || null
    });
    this.onDataChanged();
    postCallback(updated);
    return updated;
  }

  private recordOperation(
    requestId: string,
    action: string,
    status: "info" | "success" | "failed",
    message: string,
    targetUrl?: string | null
  ) {
    const request = this.database.getApiRequest(requestId);
    this.database.appendOperationLog({
      requestId,
      accountId: request?.accountId ?? null,
      action,
      status,
      message,
      targetUrl
    });
    this.onDataChanged();
  }

  private resolveCleanVideoWithProgress(
    requestId: string,
    settings: AppSettings,
    shareUrl: string,
    maxAttempts?: number
  ) {
    return (async () => {
      const startedAt = Date.now();
      let retryCount = 0;
      await this.updateProgress({
        requestId,
        status: "running",
        message: "正在请求去水印服务并验证真实 MP4 地址"
      });

      try {
        const url = await resolveCleanVideoUrl(settings, shareUrl, async (retry) => {
          retryCount = retry.nextAttempt - 1;
          const delaySeconds = Math.ceil(retry.delayMs / 1000);
          const elapsedSeconds = Math.max(1, Math.ceil(retry.elapsedMs / 1000));
          await this.updateProgress({
            requestId,
            status: "running",
            message: `去水印第 ${retry.failedAttempt} 次未拿到可播放 MP4，已耗时 ${elapsedSeconds} 秒；${delaySeconds} 秒后进行第 ${retry.nextAttempt}/${retry.maxAttempts} 次解析：${retry.error}`
          });
        }, { maxAttempts });
        return { url, elapsedMs: Date.now() - startedAt, retryCount };
      } catch (error) {
        const elapsedSeconds = Math.max(1, Math.ceil((Date.now() - startedAt) / 1000));
        throw new Error(`${errorMessage(error)}（去水印已耗时 ${elapsedSeconds} 秒，已重试 ${retryCount} 次）`);
      }
    })();
  }

  private async resolveCleanVideoForVerifiedShare(
    requestId: string,
    settings: AppSettings,
    shareUrl: string
  ) {
    await this.updateProgress({
      requestId,
      status: "running",
      message: "分享链接已确认，正在请求去水印服务"
    });

    try {
      const cleanVideo = await this.resolveCleanVideoWithProgress(
        requestId,
        settings,
        shareUrl
      );
      return { shareUrl, cleanVideo };
    } catch (error) {
      throw new Error(`分享链接已确认包含视频资源，但去水印服务未识别：${errorMessage(error)}`);
    }
  }

  private async failRequest(request: ApiRequest, message: string, refunded: boolean) {
    const suffix = refunded ? "，已退回预扣额度" : "";
    return this.updateProgress({
      requestId: request.requestId,
      status: "failed",
      message: `${message}${suffix}`
    });
  }

  private async createExecutionWindow(account: Account, settings: AppSettings) {
    const titleName = account.remark || account.name;
    const siteLabel = appTypeLabel(account.appType);

    // 应用该账号固定的设备指纹（UA + 基础硬件参数），与 partition 一一对应。
    const ses = session.fromPartition(account.partition);
    ses.setUserAgent(account.userAgent);
    const preloadDir = path.join(app.getPath("userData"), "fingerprint-preloads");
    await fs.mkdir(preloadDir, { recursive: true });
    const preloadPath = path.join(preloadDir, `${account.id}.cjs`);
    await fs.writeFile(preloadPath, buildFingerprintPreloadScript(account, { aggressive: settings.aggressiveFingerprint }), "utf-8");
    ses.setPreloads([preloadPath]);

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
}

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
    const onFinish = () => {
      finish(resolve);
    };
    const onFail = (_event: Electron.Event, _code: number, description: string) => {
      finish(() => reject(new Error(`豆包页面加载失败：${description}`)));
    };
    win.webContents.once("did-finish-load", onFinish);
    win.webContents.once("did-fail-load", onFail);
    timer = setTimeout(() => {
      finish(() => reject(new Error(`豆包页面加载超时（${Math.ceil(timeoutMs / 1000)} 秒）`)));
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
      const loginWords = ["扫码登录", "手机号登录", "验证码登录", "登录/注册"];
      return loginWords.some((word) => text.includes(word));
    })()
  `);
}

async function uploadReferenceImage(win: BrowserWindow, imagePaths: string[]) {
  const resolvedPaths = imagePaths.map((p) => path.resolve(p));
  for (const resolvedPath of resolvedPaths) {
    const stat = await fs.stat(resolvedPath).catch(() => null);
    if (!stat?.isFile()) {
      throw new Error(`参考图不存在：${resolvedPath}`);
    }
  }

  // 豆包上传控件支持批量选择，一次性批量注入所有参考图。
  // CDP 的 DOM.setFileInputFiles 可直接设置多文件，不受 input 的 multiple 属性限制。
  const settleWaitMs = 3000 + Math.min(resolvedPaths.length, 10) * 1000;

  if (await setFileInputs(win, resolvedPaths)) {
    await wait(settleWaitMs);
    await waitForImageUploads(win, resolvedPaths.length, 25000);
    return;
  }

  // 2026-10 豆包视频生成模式的上传入口是一个只有 SVG 图标的圆形加号按钮，
  // 没有文本，clickByKeywords 无法命中；它带有稳定的 data-testid="upload_file_button"。
  // 点击后会展开上传菜单（aria-haspopup="menu"），随后页面会出现 file input。
  if (await clickBySelector(win, UPLOAD_FILE_BUTTON_SELECTOR)) {
    await wait(1200);
    if (await setFileInputs(win, resolvedPaths)) {
      await wait(settleWaitMs);
      await waitForImageUploads(win, resolvedPaths.length, 25000);
      return;
    }
  }

  await clickByKeywords(win, ["上传", "参考图", "图片", "添加图片", "附件", "image", "upload"]);
  await wait(1200);

  if (await setFileInputs(win, resolvedPaths)) {
    await wait(settleWaitMs);
    await waitForImageUploads(win, resolvedPaths.length, 25000);
    return;
  }

  throw new Error("没有找到豆包页面的图片上传控件");
}

/**
 * 轮询等待图片上传完成。豆包在图片预览区显示缩略图，
 * 上传中的图片会带有 loading / spinner 等动画元素。
 * 这里通过检测页面上半部分是否还有可见的转圈/动画元素来判断上传是否结束。
 */
async function waitForImageUploads(win: BrowserWindow, expectedCount: number, timeoutMs: number) {
  const start = Date.now();
  const intervalMs = 1500;
  while (Date.now() - start < timeoutMs) {
    const stillUploading = await win.webContents.executeJavaScript(`
      (() => {
        // 1. 检查上半屏是否有小尺寸动画元素（loading spinner）
        const spinners = Array.from(document.querySelectorAll('*')).filter(el => {
          const rect = el.getBoundingClientRect();
          if (rect.width === 0 || rect.height === 0) return false;
          if (rect.top > window.innerHeight * 0.6) return false; // 只看上半屏
          if (rect.width > 80 || rect.height > 80) return false; // 只取小元素
          const style = window.getComputedStyle(el);
          const animating = style.animationName !== 'none' && parseFloat(style.animationDuration) > 0;
          const spinnerClass = /loading|spin|spinner|uploading|progress/i.test(el.className + ' ' + (el.getAttribute('class') || ''));
          return animating || spinnerClass;
        });

        // 2. 检查页面文本中是否还有"上传中"
        const hasUploadingText = /上传中|正在上传/i.test(document.body.innerText);

        // 3. 统计上半屏可见的图片缩略图数量（宽高大於 40px）
        const thumbs = Array.from(document.querySelectorAll('img')).filter(img => {
          const rect = img.getBoundingClientRect();
          return rect.width > 40 && rect.height > 40 && rect.top < window.innerHeight * 0.6;
        });

        return {
          spinnerCount: spinners.length,
          hasUploadingText,
          thumbCount: thumbs.length,
          stillUploading: spinners.length > 0 || hasUploadingText || thumbs.length < ${expectedCount}
        };
      })()
    `).catch(() => ({ stillUploading: true }));

    if (!stillUploading.stillUploading) {
      return;
    }

    await wait(intervalMs);
  }
}

async function setFileInputs(win: BrowserWindow, filePaths: string[]) {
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
      selector: 'input[type="file"]'
    }) as { nodeIds: number[] };

    if (!inputs.nodeIds.length) return false;
    await debug.sendCommand("DOM.setFileInputFiles", {
      nodeId: inputs.nodeIds[0],
      files: filePaths
    });
    return true;
  } finally {
    if (attachedHere && debug.isAttached()) {
      debug.detach();
    }
  }
}

async function fillPrompt(win: BrowserWindow, prompt: string) {
  // 豆包聊天输入框（tiptap/ProseMirror）会把 insertText / 粘贴内容里的换行当作「回车提交」：
  // 拟人打字进行到含换行的分段时消息即被中途发出，剩余文字残留在输入框
  // （doubao-c6d8113a12c047f9：聊天区已出现半截提示词 + AI 参数确认，输入框残留后半段）。
  // 提示词在填写层统一单行化，检测侧（expectedSignature）同步用同一份文本。
  const typedPrompt = prompt.replace(/\s*\n+\s*/g, "，").trim();
  const target = await waitForComposerTarget(win);

  if (!target) {
    throw new Error(`没有找到豆包提示词输入框（${await describeComposerCandidates(win)}）`);
  }

  const humanized = Boolean(humanizationByWindow.get(win)?.enabled);
  const attempts: Array<{ label: string; run: () => Promise<void> }> = [
    {
      label: humanized ? "humanizedTyping" : "insertText",
      run: async () => {
        await sendMouseClick(win, target.x, target.y);
        // 点击可能被输入框底部工具条抢走焦点，强制聚焦回编辑器再敲键盘。
        await focusComposerEditor(win);
        await sendKeyboard(win, "A", ["control"], 100);
        await sendKeyboard(win, "A", ["meta"], 100);
        await sendKeyboard(win, "Backspace", undefined, 100);
        if (humanized) {
          // 分段拟人打字：逐段可信 IME 提交 + 段间停顿，避免整段瞬间注入。
          await typePromptHumanly(win, typedPrompt);
        } else {
          await win.webContents.insertText(typedPrompt);
        }
        await wait(900);
      }
    },
    {
      label: "clipboardPaste",
      run: async () => {
        const before = clipboard.readText();
        clipboard.writeText(typedPrompt);
        await sendMouseClick(win, target.x, target.y);
        await focusComposerEditor(win);
        await sendKeyboard(win, "A", ["control"], 100);
        await sendKeyboard(win, "A", ["meta"], 100);
        await sendKeyboard(win, "Backspace", undefined, 100);
        await sendKeyboard(win, "V", ["meta"], 900);
        if (clipboard.readText() === typedPrompt) {
          clipboard.writeText(before);
        }
      }
    },
    {
      label: "domInput",
      run: async () => {
        await setComposerTextDirectly(win, typedPrompt);
        await wait(900);
      }
    }
  ];

  const tried: string[] = [];
  for (const attempt of attempts) {
    tried.push(attempt.label);
    await attempt.run();
    const diagnostics = await inspectComposer(win, typedPrompt);
    // 只凭 DOM 里能看到提示词还不够：若页面存在发送按钮但全部处于不可用状态，
    // 说明编辑器的内部状态没有注册这段文本（DOM 与编辑器模型不一致），继续尝试下一种写入方式。
    if (diagnostics.promptPresent && isComposerSendable(diagnostics)) return;
  }

  const diagnostics = await inspectComposer(win, typedPrompt);
  throw new Error(`豆包输入框没有真正接收本次提示词（已尝试 ${tried.join("、")}；${formatComposerDiagnostics(diagnostics)}）`);
}

/**
 * 提交前先点侧边栏「新对话」，切到一个空白会话，再交给后续步骤填提示词。
 *
 * 执行窗口是按账号**入口地址**打开的，豆包会恢复上一次任务的会话：
 * - 直接提交会把本次提示词追加到旧会话里，旧会话残留的内容（未回复的
 *   「视频生成参数确认」面板、上一轮的报错、上一轮的参考图）会混进本次结果；
 * - 提交前抓的整页基线也会带上旧内容（历史面板污染基线的源头）。
 *
 * 这是“能开就开”的清理步骤：确认不了新会话已就绪时**不抛错**，
 * 调用方继续走原有流程（等价于没有这一步时的行为），避免因为侧边栏
 * 找不到入口就让整批任务直接失败。
 */
async function startNewConversation(win: BrowserWindow) {
  const initialUrl = win.webContents.getURL();

  // 豆包是 SPA：打开入口 /chat 后，客户端会异步恢复到「上次会话」，URL 从 /chat 跳到
  // /chat/<id>。历史会话多、网络慢的账号这个跳转会晚于脚本到达，此时 URL 仍是 /chat
  // （无会话 id）。若按「无会话 id 就早退」判断，会误以为已停在空白新会话；等豆包稍后
  // 恢复出旧会话，本次提示词就被追加到旧会话里，多个任务共用一个会话，历史恢复会拿到
  // 旧视频（本次结果抓错）。因此先有界等待会话恢复：出现会话 id 即点「新对话」切走；
  // 超时仍无 id 才认为确实停在空白新会话，安全早退。
  const beforeUrl = await waitForRecoveredConversation(win, initialUrl);
  if (!beforeUrl) return;

  // 「下载豆包工作」这类浮层会盖住侧边栏，先关掉再点。
  await dismissDoubaoDesktopDownloadPrompt(win).catch(() => undefined);
  if (!(await clickKeywordNatively(win, ["新对话"]))) {
    await clickByKeywords(win, ["新对话"]);
  }
  await wait(1200);

  try {
    await waitForReadiness({
      stage: "new_conversation",
      probe: async () => {
        // 新会话要么换成新的会话地址，要么回到没有会话 id 的首页；
        // 同时要求输入框已经重新挂载，避免后续步骤落在还未就绪的页面上。
        return win.webContents.getURL() !== beforeUrl && Boolean(await findComposerTarget(win));
      },
      // 地址只要变一次就算就绪，不需要多次稳定采样。
      stableSamples: 1,
      timeoutMs: NEW_CONVERSATION_WAIT_MS
    });
  } catch {
    // 侧边栏没找到入口或地址没变：保持旧行为继续提交。
  }
}

/**
 * 有界等待豆包恢复到「上次会话」，返回恢复后的会话全地址。
 *
 * 打开 /chat 后豆包客户端会异步把 URL 从 /chat 跳到 /chat/<id>（上次会话）。立即按
 * 「当前 URL 有没有会话 id」判断会误伤还处在恢复中的页面：URL 此刻还是 /chat，看似
 * 空白新会话，稍后才被豆包跳到旧会话。返回 null 表示等待期内 URL 始终没有会话 id
 * （确实停在空白新会话，或该账号没有历史会话）。
 */
async function waitForRecoveredConversation(
  win: BrowserWindow,
  initialUrl: string
): Promise<string | null> {
  // 当前已经是会话地址（入口直接配了 /chat/<id>，或打开后立即恢复）时直接返回。
  if (extractDoubaoConversationUrl(initialUrl)) return initialUrl;

  const startedAt = Date.now();
  while (Date.now() - startedAt < CONVERSATION_RECOVERY_WAIT_MS) {
    const current = win.webContents.getURL();
    if (extractDoubaoConversationUrl(current)) return current;
    await wait(250);
  }
  return null;
}

/**
 * 每次任务开始前清理输入框与残留参考图：前一次失败的任务可能把提示词文本、
 * 参考图缩略图留在当前会话的输入框里，不清会导致新提示词与旧内容拼接、图片叠加。
 * 文本用跨平台“全选+删除”清空（Windows 用 Ctrl，macOS 用 Meta），并兜底直接置空；
 * 参考图缩略图逐个点击其删除按钮移除。
 */
async function clearComposer(win: BrowserWindow) {
  const target = await waitForComposerTarget(win);
  if (!target) return;

  await sendMouseClick(win, target.x, target.y);
  // 跨平台全选：Windows 用 Ctrl+A，macOS 用 Meta+A（meta 在 Windows 上是 Win 键，不能全选）。
  await sendKeyboard(win, "A", ["control"], 80);
  await sendKeyboard(win, "A", ["meta"], 80);
  await sendKeyboard(win, "Backspace", undefined, 120);
  await sendKeyboard(win, "Delete", undefined, 120);

  await removeExistingReferenceImages(win);
  await wait(300);

  // 文本兜底：上面删除失败（例如编辑器内部状态未注册）时直接置空。
  const diagnostics = await inspectComposer(win);
  if (diagnostics.textLength > 0) {
    await setComposerTextDirectly(win, "");
    await wait(300);
  }
}

/**
 * 移除输入框预览区里已存在的参考图缩略图（前一次失败任务遗留）。
 * 实测 DOM（豆包/Dola 视频生成的输入区）：
 *   div.thumb-card-xxxx[data-kind="image"]
 *     ├─ div.thumb-placeholder-xxxx   // 缩略图本身不是 <img>
 *     └─ button.delete-btn-xxxx > svg // “×” 删除按钮，只在鼠标悬浮时显形
 * 删除按钮是悬浮才出现的，所以直接派发 mouse/click 事件调用它，不依赖可见性或坐标。
 */
async function removeExistingReferenceImages(win: BrowserWindow) {
  for (let pass = 0; pass < 3; pass += 1) {
    const removed = await runPageScript<number>(win, `
      (() => {
        const cards = Array.from(document.querySelectorAll('[class*="thumb-card"]'));
        let count = 0;
        for (const card of cards) {
          const button = card.querySelector('button[class*="delete-btn"]')
            || card.querySelector('button[class*="delete"]');
          if (!button) continue;
          // 先悬浮卡片（部分实现用 :hover 控制显隐），再依次派发 mousedown/mouseup/click，
          // 兼容只监听 click 或 mousedown 的实现。
          card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true, view: window }));
          const fire = (type) => button.dispatchEvent(new MouseEvent(type, {
            bubbles: true, cancelable: true, view: window, button: 0
          }));
          fire('mousedown');
          fire('mouseup');
          fire('click');
          count += 1;
        }
        return count;
      })()
    `);
    if (removed <= 0) return;
    await wait(300 + removed * 150);
  }
}

function isComposerSendable(input: Awaited<ReturnType<typeof inspectComposer>>) {
  // 页面存在发送按钮时要求至少一个可用；若页面本来就没有发送按钮，则以输入框内容为准。
  return input.sendCandidates === 0 || input.enabledSendCandidates > 0;
}

/**
 * 页面侧「输入框编辑器」探测脚本片段：注入脚本开头拼接 `COMPOSER_EDITOR_PROBE` 后即可使用
 * listComposerEditors / pickComposerEditor / readComposerText。
 *
 * 豆包输入框可能是 textarea，也可能是 contenteditable div，且 contenteditable 取值
 * 会随版本在 "" / "true" / "plaintext-only" 间变化。严格只匹配 [contenteditable="true"]
 * 的旧选择器看不见普通聊天输入框的编辑器（doubao-81970468bd2144df：二次确认回复
 * 三种写入方式全部判失败，但提示词实际已能输入），所有需要定位输入框的注入脚本
 * 统一走这里，不要各自手写选择器。
 */
const COMPOSER_EDITOR_PROBE = `
  const EDITABLE_SELECTOR = ${JSON.stringify(COMPOSER_EDITABLE_SELECTOR)};
  const isEditableElement = (el) => {
    if (!el || !el.tagName) return false;
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") return true;
    if (el.getAttribute && el.getAttribute("contenteditable") === "false") return false;
    return el.isContentEditable === true || el.getAttribute("role") === "textbox";
  };
  const isElementVisible = (el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 4 && rect.height > 4 && style.visibility !== "hidden" && style.display !== "none";
  };
  const listComposerEditors = () => Array.from(document.querySelectorAll(EDITABLE_SELECTOR))
    .filter((el) => isElementVisible(el) && !el.disabled && !el.readOnly && isEditableElement(el))
    .sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
  const pickComposerEditor = () => {
    const editors = listComposerEditors();
    const active = document.activeElement;
    if (active) {
      const hit = editors.find((el) => el === active || el.contains(active));
      if (hit) return hit;
    }
    return editors[0] || null;
  };
  const readComposerText = (editor) => editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement
    ? editor.value
    : (editor?.innerText || editor?.textContent || "");
`;

/**
 * 点击定位到输入框后强制把编辑器重新聚焦。
 *
 * 聊天输入框的矩形把底部工具条 chips（对话/项目/视频生成/…）包在里面，按矩形
 * 中心点击会落在 chip 上、把焦点偷成一个普通 div，后续 insertText/粘贴全部落空。
 * 点击后用 DOM focus 兜底，保证键盘输入落进编辑器。
 */
async function focusComposerEditor(win: BrowserWindow) {
  // probe 必须收在 IIFE 内部：顶层 const 声明会驻留页面全局词法环境，
  // 同一会话第二次执行本脚本（换 attempt / 补发二次确认）会抛
  // SyntaxError「Identifier 'EDITABLE_SELECTOR' has already been declared」，
  // executeJavaScript 只报笼统「Script failed to execute」（doubao-29b2027db4164632）。
  return runPageScript<boolean>(win, `
    (() => {
      ${COMPOSER_EDITOR_PROBE}
      const editor = pickComposerEditor();
      if (!editor) return false;
      editor.focus();
      const active = document.activeElement;
      return active === editor || Boolean(active && editor.contains(active));
    })()
  `);
}

async function findComposerTarget(win: BrowserWindow) {
  return runPageScript<{ x: number; y: number; debug: string } | null>(win, `
    (() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 20 && rect.height > 20 && style.visibility !== "hidden" && style.display !== "none";
      };
      // contenteditable 还可能是 plaintext-only 等取值；只接受明确可编辑的取值，
      // 排除 false/inherit（inherit 多见于包裹层，会把外层容器误当成输入框）。
      const editable = (el) => {
        const value = (el.getAttribute("contenteditable") ?? "").toLowerCase();
        return value === "" || value === "true" || value === "plaintext-only";
      };
      const candidates = Array.from(document.querySelectorAll(${JSON.stringify(COMPOSER_EDITABLE_SELECTOR)}))
        .filter((el) => visible(el) && !el.disabled && !el.readOnly && editable(el))
        .map((el) => {
          const rect = el.getBoundingClientRect();
          const label = [
            el.getAttribute("placeholder"),
            el.getAttribute("aria-label"),
            el.getAttribute("data-placeholder")
          ].filter(Boolean).join(" ");
          const composerScore = /发送消息|发消息|输入消息|prompt|message/i.test(label) ? 100000 : 0;
          const searchPenalty = /搜索|search/i.test(label) ? 100000 : 0;
          return { el, rect, label, score: composerScore - searchPenalty + rect.bottom };
        })
        .sort((a, b) => b.score - a.score);

      const candidate = candidates[0];
      if (!candidate) return null;

      const el = candidate.el;
      el.focus();
      return {
        x: Math.round(candidate.rect.left + Math.min(120, candidate.rect.width * 0.25)),
        // 点文本区顶部（光标行）而不是矩形垂直中心：聊天输入框的矩形把底部
        // 工具条 chips（对话/项目/视频生成/…）包在里面，按中心点击会落在
        // chip 上把焦点偷走，键盘输入全部落空（doubao-81970468bd2144df）。
        y: Math.round(candidate.rect.top + Math.min(24, candidate.rect.height / 2)),
        debug: candidate.label || el.tagName.toLowerCase()
      };
    })()
  `);
}

/**
 * 有界轮询等待输入框出现。页面刚打开、路由切换或模式切换后输入框可能尚未挂载，
 * 单次查询会把“还没渲染”误判成“没有输入框”。
 */
async function waitForComposerTarget(win: BrowserWindow, timeoutMs = COMPOSER_WAIT_MS) {
  // 结果放在对象里：闭包内赋值无法被 TS 的控制流分析追踪，直接 let 会被收窄成 null。
  const holder: { target: Awaited<ReturnType<typeof findComposerTarget>> } = { target: null };
  try {
    await waitForReadiness({
      stage: "composer",
      probe: async () => {
        holder.target = await findComposerTarget(win);
        return Boolean(holder.target);
      },
      // 输入框只要出现一次就算就绪，不需要多次稳定采样。
      stableSamples: 1,
      timeoutMs
    });
  } catch {
    // 超时后返回最后一次查询结果（可能为 null），保持既有调用方的处理语义。
  }
  return holder.target;
}

/**
 * 定位输入框失败时把页面上所有可编辑元素dump出来：下次能直接看出是
 * “页面还没渲染”“元素被 disabled/隐藏”，还是选择器没覆盖新的 DOM 结构。
 */
async function describeComposerCandidates(win: BrowserWindow) {
  return runPageScript<string>(win, `
    (() => {
      const all = Array.from(document.querySelectorAll(${JSON.stringify(COMPOSER_EDITABLE_SELECTOR)}));
      const describe = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return [
          el.tagName.toLowerCase(),
          "ce=" + (el.getAttribute("contenteditable") ?? "-"),
          "role=" + (el.getAttribute("role") ?? "-"),
          "disabled=" + Boolean(el.disabled),
          "readonly=" + Boolean(el.readOnly),
          "rect=" + Math.round(rect.width) + "x" + Math.round(rect.height),
          "display=" + style.display,
          "vis=" + style.visibility
        ].join(",");
      };
      return [
        "url=" + location.href,
        "total=" + all.length,
        ...all.slice(0, 12).map((el, index) => index + ":" + describe(el))
      ].join(" | ");
    })()
  `).catch(() => "无法读取输入框诊断信息");
}

async function setComposerTextDirectly(win: BrowserWindow, prompt: string) {
  // probe 必须收在 IIFE 内部：顶层 const 声明会驻留页面全局词法环境，
  // 第二次执行本脚本会抛 SyntaxError「Identifier has already been declared」。
  return runPageScript<boolean>(win, `
    (() => {
      ${COMPOSER_EDITOR_PROBE}
      const prompt = ${JSON.stringify(prompt)};
      const editor = listComposerEditors().find((el) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 20 && rect.height > 20;
      });
      if (!editor) return false;

      editor.focus();
      if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) {
        const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(editor), "value")?.set;
        setter?.call(editor, prompt);
      } else {
        editor.textContent = prompt;
      }

      editor.dispatchEvent(new InputEvent("beforeinput", {
        bubbles: true,
        cancelable: true,
        inputType: "insertText",
        data: prompt
      }));
      editor.dispatchEvent(new InputEvent("input", {
        bubbles: true,
        inputType: "insertText",
        data: prompt
      }));
      editor.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()
  `);
}

async function activateVideoMode(win: BrowserWindow, model: DoubaoModel) {
  const target = model === "seedance_2_0_mini" ? "Mini" : "Fast";

  // 创作栏真正挂载才算进入视频生成模式；只看关键词会把它还没渲染误判成已就绪。
  const compositeReady = async () => Boolean(await findCompositeTriggerPoint(win));

  // 页面内合成的 el.click() 在部分版本上不触发模式切换，优先用原生鼠标事件。
  const enterVideoMode = async () => {
    // 「下载豆包工作」这类浮层会盖住创作栏，先把它们关掉再点。
    await dismissDoubaoDesktopDownloadPrompt(win).catch(() => undefined);
    if (!(await clickKeywordNatively(win, ["视频生成"]))) {
      await clickByKeywords(win, ["视频生成"]);
    }
  };

  const waitComposite = async (timeoutMs: number) => {
    try {
      await waitForReadiness({ stage: "video_composite_control", probe: compositeReady, timeoutMs });
      return true;
    } catch {
      return false;
    }
  };

  await enterVideoMode();
  // 首次点击可能被浮层吞掉或创作栏挂载慢，再补一次点击而不是直接放弃。
  if (!(await waitComposite(8000))) {
    await sendKeyboard(win, "ESC", undefined, 250);
    await enterVideoMode();
    await waitComposite(8000);
  }

  if (!(await compositeReady())) {
    throw new Error("未能进入视频生成模式：创作栏「比例 · 时长」控件未出现");
  }

  // 结构属性优先：类名和文案会随版本漂移，data-* 才是稳定的定位依据。
  // 查不到就回退到既有的文本点击路径，行为完全不变。
  if (!(await clickSelectorNatively(win, VIDEO_MODEL_CONTROL_SELECTOR))) {
    if (!(await clickKeywordNatively(win, ["Seedance", "模型"]))) {
      await clickByKeywords(win, ["Seedance", "模型", "model"]);
    }
  }
  await waitForReadiness({
    stage: "video_model_option",
    probe: () => hasVisibleKeyword(win, [target]),
    timeoutMs: 8000
  }).catch(() => undefined);
  if (!(await clickKeywordNatively(win, [target]))) {
    await clickByKeywords(win, [target, model === "seedance_2_0_mini" ? "mini" : "fast"]);
  }
  await wait(300);
}

/** 取选择器命中元素的中心坐标，用于原生鼠标点击。 */
async function findElementCenter(win: BrowserWindow, selector: string): Promise<{ x: number; y: number } | null> {
  return runPageScript<{ x: number; y: number } | null>(win, `
    (() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      if (rect.width < 4 || rect.height < 4) return null;
      if (style.visibility === "hidden" || style.display === "none") return null;
      return {
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2)
      };
    })()
  `);
}

/** 用原生鼠标事件点击选择器命中的元素；比页面内合成 click 更接近真实用户操作。 */
async function clickSelectorNatively(win: BrowserWindow, selector: string): Promise<boolean> {
  const point = await findElementCenter(win, selector);
  if (!point) return false;
  await sendMouseClick(win, point.x, point.y);
  return true;
}

/** 按文案找控件坐标（与 clickByKeywords 同一套评分规则），找不到返回 null。 */
async function findKeywordPoint(win: BrowserWindow, keywords: string[]): Promise<{ x: number; y: number } | null> {
  return runPageScript<{ x: number; y: number } | null>(win, `
    (() => {
      const keywords = ${JSON.stringify(keywords.map((item) => item.toLowerCase()))};
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 4 && rect.height > 4 && style.visibility !== "hidden" && style.display !== "none";
      };
      const textOf = (el) => [el.innerText, el.textContent, el.getAttribute("aria-label"), el.getAttribute("title"), el.getAttribute("placeholder")]
        .filter(Boolean).join(" ").trim();
      const nodes = Array.from(document.querySelectorAll('button, [role="button"], a, label, div[tabindex], span[tabindex]'))
        .filter((el) => visible(el));
      const scored = nodes
        .map((el) => {
          const text = textOf(el).toLowerCase();
          const score = keywords.reduce((sum, keyword) => sum + (text.includes(keyword) ? 1 : 0), 0);
          const tagScore = el.tagName === "BUTTON" ? 3 : el.getAttribute("role") === "button" ? 2 : 1;
          return { el, score, tagScore };
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score || b.tagScore - a.tagScore);
      const target = scored[0]?.el;
      if (!target) return null;
      const rect = target.getBoundingClientRect();
      return {
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2)
      };
    })()
  `);
}

/** 用原生鼠标事件点击文案命中的控件；找不到时返回 false，交给调用方回退。 */
async function clickKeywordNatively(win: BrowserWindow, keywords: string[]): Promise<boolean> {
  const point = await findKeywordPoint(win, keywords);
  if (!point) return false;
  await sendMouseClick(win, point.x, point.y);
  return true;
}

/**
 * 页面内点击序列：把完整 pointer/mouse 序列直接派发到目标元素本身。
 * 创作栏控件的中心点常被父容器盖住（elementFromPoint 命中的是外层 DIV），
 * 走坐标点击会把事件发给容器、控件收不到点击，面板就打不开。
 */
const PAGE_CLICK_SEQUENCE = `
  const dispatchClickSequence = (el) => {
    const rect = el.getBoundingClientRect();
    const cx = Math.round(rect.left + rect.width / 2);
    const cy = Math.round(rect.top + rect.height / 2);
    const base = { bubbles: true, cancelable: true, view: window, button: 0, clientX: cx, clientY: cy };
    const seq = [["pointerdown", true], ["mousedown", false], ["pointerup", true], ["mouseup", false], ["click", false]];
    for (const entry of seq) {
      const event = entry[1]
        ? new PointerEvent(entry[0], Object.assign({ pointerId: 1, pointerType: "mouse", isPrimary: true }, base))
        : new MouseEvent(entry[0], base);
      el.dispatchEvent(event);
    }
  };
`;

const PAGE_VISIBLE_NODE = `
  const nodeVisible = (el, minSize) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    const size = minSize || 4;
    return rect.width > size && rect.height > size
      && style.visibility !== "hidden" && style.display !== "none";
  };
`;

/** 直接点击创作栏「比例 · 时长」组合控件（不经过坐标 hit-test）。 */
async function clickCompositeControl(win: BrowserWindow): Promise<boolean> {
  return runPageScript<boolean>(win, `
    (() => {
      ${PAGE_CLICK_SEQUENCE}
      ${PAGE_VISIBLE_NODE}
      const el = document.querySelector(${JSON.stringify(VIDEO_COMPOSITE_CONTROL_SELECTOR)});
      if (!el || !nodeVisible(el, 4)) return false;
      dispatchClickSequence(el);
      return true;
    })()
  `);
}

/** 直接点击时长滑杆：先让它获得焦点，再派发点击序列。 */
async function clickDurationSlider(win: BrowserWindow): Promise<boolean> {
  return runPageScript<boolean>(win, `
    (() => {
      ${PAGE_CLICK_SEQUENCE}
      const el = Array.from(document.querySelectorAll(${JSON.stringify(VIDEO_DURATION_SLIDER_SELECTOR)}))
        .find((node) => node.getBoundingClientRect().width > 0);
      if (!el) return false;
      if (typeof el.focus === "function") el.focus();
      dispatchClickSequence(el);
      return true;
    })()
  `);
}

/** 直接点击弹层里文案精确等于 expected 的最内层选项。 */
async function clickExactOption(win: BrowserWindow, expected: string): Promise<boolean> {
  return runPageScript<boolean>(win, `
    (() => {
      ${PAGE_CLICK_SEQUENCE}
      ${PAGE_VISIBLE_NODE}
      const expected = ${JSON.stringify(expected)};
      const normalize = (el) => {
        const raw = (el.innerText || "").trim() || (el.textContent || "");
        return raw.replace(/\\s+/g, " ").trim();
      };
      const leaves = Array.from(document.querySelectorAll(${JSON.stringify(VIDEO_OVERLAY_OPTION_SELECTOR)}))
        .filter((el) => nodeVisible(el, 8) && normalize(el) === expected)
        .filter((el) => !Array.from(el.children).some((child) => normalize(child) === expected));
      if (!leaves.length) return false;
      leaves.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      dispatchClickSequence(leaves[0]);
      return true;
    })()
  `);
}

/** 坐标形如 "x,y"；按页面内命中元素派发完整指针/鼠标序列，只触发用户看得见的控件。 */
async function clickPagePoint(win: BrowserWindow, position: string): Promise<boolean> {
  const [x, y] = position.split(",").map(Number);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  return runPageScript<boolean>(win, `
    (() => {
      const x = ${x};
      const y = ${y};
      const target = document.elementFromPoint(x, y);
      if (!target) return false;
      const rect = target.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const opts = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0 };
      try {
        target.dispatchEvent(new PointerEvent("pointerdown", Object.assign({ pointerId: 1, pointerType: "mouse", isPrimary: true }, opts)));
      } catch (_) {}
      target.dispatchEvent(new MouseEvent("mousedown", opts));
      try {
        target.dispatchEvent(new PointerEvent("pointerup", Object.assign({ pointerId: 1, pointerType: "mouse", isPrimary: true }, opts)));
      } catch (_) {}
      target.dispatchEvent(new MouseEvent("mouseup", opts));
      target.dispatchEvent(new MouseEvent("click", opts));
      return true;
    })()
  `);
}

/** 创作栏「比例 · 时长」组合控件的当前回显，权威选择器优先、文本回退。 */
async function readCompositeLabel(win: BrowserWindow): Promise<string | null> {
  return runPageScript<string | null>(win, `
    (() => {
      const labelOf = (el) => {
        if (!el) return null;
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        if (rect.width <= 20 || rect.height <= 20) return null;
        if (style.visibility === "hidden" || style.display === "none") return null;
        // 创作栏按钮的 innerText 在部分渲染状态下是空字符串（textContent 才有值），
        // 只看 innerText 会把「已正确配置」误判成「读不到回显」。
        for (const raw of [el.innerText, el.textContent].filter(Boolean)) {
          const text = raw.replace(/\\s+/g, " ").trim();
          if (/^(?:自动|[0-9]+:[0-9]+)\\s*·\\s*[0-9]+s$/.test(text)) return text;
        }
        return null;
      };
      const authoritative = document.querySelector(${JSON.stringify(VIDEO_COMPOSITE_CONTROL_SELECTOR)});
      const authoritativeLabel = labelOf(authoritative);
      if (authoritativeLabel) return authoritativeLabel;
      // 回退：只认页面下半屏的创作栏区域，避免命中聊天区里长得像比例的文案。
      const candidates = Array.from(document.querySelectorAll('button[aria-haspopup],button,[role="button"],div'))
        .filter((el) => el.getBoundingClientRect().top > window.innerHeight * 0.5);
      candidates.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
      for (const el of candidates) {
        const value = labelOf(el);
        if (value) return value;
      }
      return null;
    })()
  `);
}

/** 组合控件触发器的中心坐标：点它会打开「比例 / 时长」面板。 */
async function findCompositeTriggerPoint(win: BrowserWindow): Promise<string | null> {
  return runPageScript<string | null>(win, `
    (() => {
      const usable = (el) => {
        if (!el) return false;
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 20 && rect.height > 20 && rect.bottom <= window.innerHeight + 1
          && style.visibility !== "hidden" && style.display !== "none";
      };
      const center = (el) => {
        const rect = el.getBoundingClientRect();
        return Math.round(rect.left + rect.width / 2) + "," + Math.round(rect.top + rect.height / 2);
      };
      const authoritative = document.querySelector(${JSON.stringify(VIDEO_COMPOSITE_CONTROL_SELECTOR)});
      if (usable(authoritative)) return center(authoritative);
      const candidates = Array.from(document.querySelectorAll('button[aria-haspopup],button,[role="button"],div'))
        .filter((el) => {
          if (!usable(el)) return false;
          if (el.getBoundingClientRect().top <= window.innerHeight * 0.5) return false;
          return [el.innerText, el.textContent].filter(Boolean)
            .some((raw) => /^(?:自动|[0-9]+:[0-9]+)\\s*·\\s*[0-9]+s$/.test(raw.replace(/\\s+/g, " ").trim()));
        });
      candidates.sort((a, b) => b.getBoundingClientRect().top - a.getBoundingClientRect().top);
      return candidates[0] ? center(candidates[0]) : null;
    })()
  `);
}

/**
 * 弹层里文本精确等于 expected 的「最内层可见节点」中心坐标。
 * 新版比例面板的选项不是扁平 button，文字常嵌在多层 div/span 里，
 * 必须挑最内层、面积最小的那个，否则会点到外层容器上没反应。
 */
async function findExactOptionPoint(win: BrowserWindow, expected: string): Promise<string | null> {
  return runPageScript<string | null>(win, `
    (() => {
      const expected = ${JSON.stringify(expected)};
      // innerText 可能为空（创作栏按钮实测如此），回落到 textContent 再匹配。
      const normalize = (el) => {
        const raw = (el.innerText || "").trim() || (el.textContent || "");
        return raw.replace(/\\s+/g, " ").trim();
      };
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 8 && rect.height > 8 && style.visibility !== "hidden" && style.display !== "none";
      };
      const leaves = Array.from(document.querySelectorAll(${JSON.stringify(VIDEO_OVERLAY_OPTION_SELECTOR)}))
        .filter((el) => visible(el) && normalize(el) === expected)
        .filter((el) => !Array.from(el.children).some((child) => normalize(child) === expected));
      if (!leaves.length) return null;
      leaves.sort((a, b) => {
        const ra = a.getBoundingClientRect();
        const rb = b.getBoundingClientRect();
        return ra.width * ra.height - rb.width * rb.height;
      });
      const rect = leaves[0].getBoundingClientRect();
      return Math.round(rect.left + rect.width / 2) + "," + Math.round(rect.top + rect.height / 2);
    })()
  `);
}

/** 时长滑杆（aria-valuemin=0 / aria-valuemax=11）的中心坐标，并让它获得焦点。 */
async function findDurationSliderPoint(win: BrowserWindow): Promise<string | null> {
  return runPageScript<string | null>(win, `
    (() => {
      const el = Array.from(document.querySelectorAll(${JSON.stringify(VIDEO_DURATION_SLIDER_SELECTOR)}))
        .find((node) => {
          const rect = node.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        });
      if (!el) return null;
      if (typeof el.focus === "function") el.focus();
      const rect = el.getBoundingClientRect();
      return Math.round(rect.left + rect.width / 2) + "," + Math.round(rect.top + rect.height / 2);
    })()
  `);
}

/** 读回滑杆当前值，用于校验「点了不算成功」。 */
async function readDurationSliderValue(win: BrowserWindow): Promise<number | null> {
  return runPageScript<number | null>(win, `
    (() => {
      const el = Array.from(document.querySelectorAll(${JSON.stringify(VIDEO_DURATION_SLIDER_SELECTOR)}))
        .find((node) => node.getBoundingClientRect().width > 0);
      if (!el) return null;
      const value = Number(el.getAttribute("aria-valuenow"));
      return Number.isFinite(value) ? value : null;
    })()
  `);
}

async function waitForExactOptionPoint(win: BrowserWindow, expected: string): Promise<string | null> {
  const holder: { point: string | null } = { point: null };
  try {
    await waitForReadiness({
      stage: "video_option",
      probe: async () => {
        holder.point = await findExactOptionPoint(win, expected);
        return Boolean(holder.point);
      },
      stableSamples: 1,
      timeoutMs: 10_000
    });
  } catch {
    // 超时后返回最后一次查询结果（可能为 null），由调用方决定报错口径。
  }
  return holder.point;
}

/**
 * 配置视频生成的比例与时长。
 *
 * 移植自 doubao-studio 的 `configureVideoOptionsV2`，遵守三条硬约束：
 * 1. 只点击用户已经看得见的页面控件，绝不改写请求绕过会员门槛；
 * 2. 每次点击后必须回读页面状态确认，「点了就算成功」一律视为失败；
 * 3. 任何会员 / 登录拦截立即 fail-closed，不再继续操作。
 *
 * 只有调用方显式传入的参数才会被配置；未指定的部分保持豆包自己的默认值。
 */
async function configureVideoParameters(win: BrowserWindow, request: VideoParameterRequest): Promise<void> {
  const { duration, aspectRatio } = request;

  const guardBlocker = async (stage: string) => {
    const blocker = await inspectPageBlockers(win);
    if (blocker.blocked) {
      throw new DoubaoPageFailureError(
        `配置视频${stage}时出现${describeBlocker(blocker.code)}拦截（${blocker.evidence}）`,
        blocker.code
      );
    }
  };

  const openCompositePanel = async () => {
    // 优先直接派发到控件元素：坐标点击会命中盖住它的父容器，面板就打不开。
    if (await clickCompositeControl(win)) {
      await wait(350);
      return;
    }
    const position = await findCompositeTriggerPoint(win);
    if (!position || !(await clickPagePoint(win, position))) {
      throw new Error("未找到视频「比例 · 时长」组合控件，无法配置生成参数");
    }
    await wait(350);
  };

  // 组合控件是 SPA 异步挂载的，必须等它真正可读才开始操作。
  await waitForReadiness({
    stage: "video_composite_control",
    probe: async () => Boolean(await readCompositeLabel(win)),
    timeoutMs: 10_000
  }).catch(() => undefined);

  if (aspectRatio) {
    const current = parseCompositeLabel(await readCompositeLabel(win));
    // 比例已经正确时绝不重开面板：再次点击组合触发器等价于把弹层关掉，
    // 会把「弹层已关闭」误报成「时长控件不可见」。
    if (current?.aspectRatio !== aspectRatio) {
      await openCompositePanel();
      await guardBlocker("比例");
      const point = await waitForExactOptionPoint(win, aspectRatio);
      // 选项同样优先直接派发；坐标点击在弹层里也常命中容器而不是选项本身。
      if (!(await clickExactOption(win, aspectRatio)) && (!point || !(await clickPagePoint(win, point)))) {
        throw new Error(`未找到视频比例选项 ${aspectRatio}`);
      }
      await wait(250);
      const applied = parseCompositeLabel(await readCompositeLabel(win));
      if (applied?.aspectRatio !== aspectRatio) {
        throw new Error(`视频比例回读失败：期望 ${aspectRatio}，页面为 ${applied?.aspectRatio ?? "未知"}`);
      }
    }
  }

  if (duration) {
    const expectedSliderValue = durationToSliderValue(duration);
    const current = parseCompositeLabel(await readCompositeLabel(win));
    // 切换比例后豆包会保留当前时长，可能已经就是目标值。
    if (current?.duration !== duration) {
      let sliderPoint = await findDurationSliderPoint(win);
      if (!sliderPoint) {
        await openCompositePanel();
        sliderPoint = await findDurationSliderPoint(win);
      }
      if (!sliderPoint) {
        throw new Error("未找到视频时长滑杆，无法配置生成时长");
      }
      if (!(await clickDurationSlider(win))) {
        await clickPagePoint(win, sliderPoint);
      }
      await wait(120);
      // 滑杆用真实键盘事件驱动：Home 回到最小值（4s），每次 → 加 1 秒。
      await sendKeyboard(win, "Home", [], 120);
      for (let index = 0; index < expectedSliderValue; index += 1) {
        await sendKeyboard(win, "Right", [], 60);
      }
      await wait(250);
      await guardBlocker("时长");

      const sliderValue = await readDurationSliderValue(win);
      const applied = parseCompositeLabel(await readCompositeLabel(win));
      const appliedSeconds = sliderValue === null ? null : sliderValueToDuration(sliderValue);
      if (sliderValue !== expectedSliderValue && applied?.duration !== duration && appliedSeconds !== duration) {
        throw new Error(
          `视频时长回读失败：期望 ${duration}（滑杆值 ${expectedSliderValue}），页面为 ${
            applied?.duration ?? (sliderValue === null ? "未知" : `滑杆值 ${sliderValue}`)
          }`
        );
      }
    }
  }

  // 最终稳定回读：两项都必须在页面上呈现为目标值，否则不进入提交阶段。
  const finalLabel = await readCompositeLabel(win);
  const parsed = parseCompositeLabel(finalLabel);
  if (aspectRatio && parsed?.aspectRatio !== aspectRatio) {
    throw new Error(`视频比例最终回读失败：期望 ${aspectRatio}，页面为 ${parsed?.aspectRatio ?? finalLabel ?? "未知"}`);
  }
  if (duration && parsed?.duration !== duration) {
    throw new Error(`视频时长最终回读失败：期望 ${duration}，页面为 ${parsed?.duration ?? finalLabel ?? "未知"}`);
  }
}

/** 供日志与排障使用的可读参数描述。 */
export function describeVideoParameters(request: VideoParameterRequest): string {
  const parts: string[] = [];
  if (request.aspectRatio) parts.push(`比例 ${request.aspectRatio}`);
  if (request.duration) parts.push(`时长 ${request.duration}`);
  return parts.length ? parts.join("，") : "未指定";
}

/**
 * 豆包输入框把消息发出去的所有兜底方式，按可靠性从高到低排列。
 * 主提示词提交与二次确认回复共用这一份，避免两边各自维护一套发送动作。
 */
function composerSendAttempts(win: BrowserWindow): Array<{ label: string; run: () => Promise<boolean> }> {
  return [
    {
      label: "Enter",
      run: async () => {
        await sendKeyboard(win, "Enter");
        return true;
      }
    },
    {
      label: "右下角发送图标",
      run: async () => {
        const sendPoint = await findComposerSendButtonPoint(win);
        if (!sendPoint) return false;
        await sendMouseClick(win, sendPoint.x, sendPoint.y);
        return true;
      }
    },
    {
      label: "Command+Enter",
      run: async () => {
        await sendKeyboard(win, "Enter", ["meta"]);
        return true;
      }
    },
    {
      label: "Control+Enter",
      run: async () => {
        await sendKeyboard(win, "Enter", ["control"]);
        return true;
      }
    },
    {
      label: "发送文字按钮",
      run: () => clickByKeywords(win, ["发送", "提交"])
    }
  ];
}

/**
 * 补发一次「生成视频」二次确认。
 *
 * 豆包有时不会直接开始生成，而是先回一段「视频生成参数确认」；这类确认
 * 没有按钮，只能像普通对话一样在输入框回复一个词再发送。判定是否要发由
 * shouldSendGenerationConfirmation 负责，这里只管把这条消息发出去。
 */
async function sendGenerationConfirmation(
  win: BrowserWindow,
  replyCount: number,
  onProgress: (message: string) => Promise<void> | void
) {
  await onProgress?.(
    `豆包回话里没有「本次生成将消耗每日免费额度」，正在补发二次确认「${DOUBAO_GENERATION_CONFIRM_REPLY}」（第 ${replyCount}/${DOUBAO_GENERATION_CONFIRM_MAX_REPLIES} 次）`
  );

  await fillPrompt(win, DOUBAO_GENERATION_CONFIRM_REPLY);

  const tried: string[] = [];
  for (const attempt of composerSendAttempts(win)) {
    // 上一轮发送可能把输入框清空但没真正发出（编辑器内部状态丢弃了文本），
    // 重新填回再试下一种方式，避免发送空内容。
    const composerBefore = await inspectComposer(win, DOUBAO_GENERATION_CONFIRM_REPLY);
    if (!composerBefore.promptPresent && tried.length > 0) {
      await fillPrompt(win, DOUBAO_GENERATION_CONFIRM_REPLY);
    }
    const didRun = await attempt.run();
    if (!didRun) continue;
    tried.push(attempt.label);
    await wait(1200);
    // 输入框被清空说明这条回复真的发出去了。
    if (!(await inspectComposer(win, DOUBAO_GENERATION_CONFIRM_REPLY)).promptPresent) return;
  }

  throw new Error(
    `回复 ${DOUBAO_GENERATION_CONFIRM_REPLY} 后输入框仍有内容，未能确认开始生成（已尝试 ${tried.join("、") || "无可用发送动作"}）`
  );
}

async function submitPromptAndWait(win: BrowserWindow, model: DoubaoModel, prompt: string) {
  const baselineText = await getPageText(win);
  const attempts = composerSendAttempts(win);

  const tried: string[] = [];
  for (const attempt of attempts) {
    // 上一轮发送尝试可能把输入框里的内容清掉了（DOM 文本被编辑器丢弃，但并未真正发出）。
    // 此时先判断提示词是否已移入聊天区：若已移入说明消息确实发出，直接成功；
    // 否则重新填写提示词后再尝试下一种发送方式，避免发送空内容。
    const composerBefore = await inspectComposer(win, prompt);
    if (!composerBefore.promptPresent && tried.length > 0) {
      if (await isPromptMovedToChat(win, prompt)) return;
      await fillPrompt(win, prompt);
    }
    const didRun = await attempt.run();
    if (!didRun) continue;
    tried.push(attempt.label);
    const result = await waitForSubmissionStarted(win, model, baselineText, prompt, 8000);
    if (result.failureMessage) {
      throw new DoubaoPageFailureError(
        `豆包提交后返回失败：${result.failureMessage}`,
        classifyDoubaoFailure(result.failureMessage)
      );
    }
    if (result.confirmed || result.sentEvidence) return;
  }

  const modelLabel = model === "seedance_2_0_mini" ? "Seedance 2.0 Mini" : "Seedance 2.0 Fast";
  const diagnostics = await inspectComposer(win);
  throw new Error(
    `没有看到豆包提交确认文案：本次使用 ${modelLabel} 生成；已尝试 ${tried.join("、") || "无可用发送动作"}；${formatComposerDiagnostics(diagnostics)}`
  );
}

/**
 * 判断提示词是否已经从输入框移入聊天区（说明消息真正发出并被回显）。
 */
async function isPromptMovedToChat(win: BrowserWindow, prompt: string) {
  return runPageScript<boolean>(win, `
    (() => {
      const isPromptMovedOutOfComposer = ${isPromptMovedOutOfComposer.toString()};
      ${COMPOSER_EDITOR_PROBE}
      const editor = pickComposerEditor();
      const editorText = readComposerText(editor);
      const pageText = (document.body?.innerText || "").replace(/\\s+/g, " ").trim();
      return isPromptMovedOutOfComposer({
        pageText,
        composerText: editorText,
        prompt: ${JSON.stringify(prompt)}
      });
    })()
  `);
}

// —— 拟人化输入 ——
// 每个执行窗口维护一份拟人化状态（种子 + 光标坐标 + 计数器），
// 让打字节奏、鼠标轨迹、延时抖动都按“同一账号同一提示词可复现、不同提示词有变化”派生。
interface HumanizationState {
  enabled: boolean;
  /** 基准种子（由账号 id + 提示词派生）。 */
  seed: number;
  /** 每次操作递增，保证同一窗口内的轨迹/节奏彼此不同。 */
  counter: number;
  /** 当前光标坐标，供贝塞尔移动连续而非跳变。 */
  x: number;
  y: number;
}

const humanizationByWindow = new WeakMap<BrowserWindow, HumanizationState>();

function initHumanization(win: BrowserWindow, accountId: number, prompt: string, settings: AppSettings) {
  humanizationByWindow.set(win, {
    enabled: settings.humanizationEnabled,
    seed: seedFromParts(accountId, prompt),
    counter: 0,
    x: 0,
    y: 0
  });
}

function nextSeed(state: HumanizationState): number {
  return seedFromParts(state.seed, state.counter++);
}

/** 拟人延时：固定时长叠加小幅抖动；未启用拟人化时退化为普通 wait。 */
async function humanWait(win: BrowserWindow, baseMs: number) {
  const state = humanizationByWindow.get(win);
  if (!state || !state.enabled) return wait(baseMs);
  const rng = createRng(nextSeed(state));
  await wait(jitterDelay(baseMs, rng));
}

/** 贝塞尔轨迹移动鼠标到目标坐标；未启用拟人化时退化为一次瞬移。 */
async function moveMouseHumanly(win: BrowserWindow, toX: number, toY: number) {
  const state = humanizationByWindow.get(win);
  if (!state || !state.enabled) {
    win.webContents.sendInputEvent({ type: "mouseMove", x: toX, y: toY });
    await wait(80);
    return;
  }
  const points = bezierPath({ x: state.x, y: state.y }, { x: toX, y: toY }, nextSeed(state));
  const rng = createRng(nextSeed(state));
  for (const point of points) {
    win.webContents.sendInputEvent({ type: "mouseMove", x: point.x, y: point.y });
    await wait(jitterDelay(14, rng, 0.5));
  }
  state.x = toX;
  state.y = toY;
}

/** 分段拟人打字：逐段 insertText（可信 IME 提交），段间按计划停顿。 */
async function typePromptHumanly(win: BrowserWindow, prompt: string) {
  const state = humanizationByWindow.get(win);
  const plan = typingPlan(prompt, state ? nextSeed(state) : 1);
  for (const chunk of plan) {
    await win.webContents.insertText(chunk.text);
    if (chunk.pauseMs > 0) await wait(chunk.pauseMs);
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

async function inspectComposer(win: BrowserWindow, expectedPrompt = "") {
  return runPageScript<{
    promptPresent: boolean;
    textLength: number;
    activeElement: string;
    sendCandidates: number;
    enabledSendCandidates: number;
  }>(win, `
    (() => {
      const expectedPrompt = ${JSON.stringify(expectedPrompt)};
      const normalizeComparableText = (value) => value.replace(/[^\\p{L}\\p{N}]+/gu, "").trim();
      const expectedSignature = (() => {
        const normalized = normalizeComparableText(expectedPrompt);
        return normalized.slice(0, Math.min(42, Math.max(12, normalized.length)));
      })();
      ${COMPOSER_EDITOR_PROBE}
      const editor = pickComposerEditor();
      const editorText = readComposerText(editor);
      const visible = isElementVisible;
      const active = document.activeElement;
      const sendNodes = Array.from(document.querySelectorAll('button, [role="button"], [aria-label], [title]'))
        .filter((el) => visible(el))
        .filter((el) => /发送|提交|send/i.test([
          el.innerText,
          el.textContent,
          el.getAttribute("aria-label"),
          el.getAttribute("title")
        ].filter(Boolean).join(" ")));
      const enabled = sendNodes.filter((el) => !el.disabled && el.getAttribute("aria-disabled") !== "true");
      const normalizedText = editorText.replace(/\\s+/g, "").trim();
      const comparableText = normalizeComparableText(editorText);
      return {
        promptPresent: expectedSignature
          ? comparableText.includes(expectedSignature)
          : normalizedText.length > 0,
        textLength: normalizedText.length,
        activeElement: active
          ? active.tagName.toLowerCase() + (active.getAttribute("role") ? "[role=" + active.getAttribute("role") + "]" : "")
          : "none",
        sendCandidates: sendNodes.length,
        enabledSendCandidates: enabled.length
      };
    })()
  `);
}

function formatComposerDiagnostics(input: Awaited<ReturnType<typeof inspectComposer>>) {
  return `输入框实际字数 ${input.textLength}，焦点 ${input.activeElement}，可用发送按钮 ${input.enabledSendCandidates}/${input.sendCandidates}`;
}

async function findComposerSendButtonPoint(win: BrowserWindow) {
  return runPageScript<{ x: number; y: number; debug: string } | null>(win, `
    (() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 4 && rect.height > 4 && style.visibility !== "hidden" && style.display !== "none";
      };
      ${COMPOSER_EDITOR_PROBE}
      const editor = pickComposerEditor();
      if (!editor) return null;

      const editorRect = editor.getBoundingClientRect();
      const textOf = (el) => [
        el.innerText,
        el.textContent,
        el.getAttribute("aria-label"),
        el.getAttribute("title")
      ].filter(Boolean).join(" ").trim();
      const isEditorAncestor = (el) => el === editor || editor.contains(el);
      const clickables = Array.from(document.querySelectorAll('button, [role="button"], div[tabindex], span[tabindex], [aria-label]'))
        .filter((el) => visible(el) && !el.disabled && !isEditorAncestor(el))
        .map((el) => {
          const rect = el.getBoundingClientRect();
          const text = textOf(el);
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          const nearEditor = cy >= editorRect.top - 40
            && cy <= editorRect.bottom + 90
            && cx >= editorRect.left + editorRect.width * 0.62
            && cx <= Math.max(editorRect.right + 140, window.innerWidth);
          const lowerRight = cy >= window.innerHeight * 0.55 && cx >= window.innerWidth * 0.55;
          const compact = rect.width <= 96 && rect.height <= 96;
          const badText = /视频生成|图像生成|音乐生成|更多|快速|帮我写作|录音转写|翻译|图片|\\+|添加|上传/.test(text);
          const sendText = /发送|提交/.test(text) ? 1000 : 0;
          return { el, rect, text, cx, cy, nearEditor, lowerRight, compact, badText, score: sendText + cx + cy / 10 };
        })
        .filter((item) => (item.nearEditor || item.lowerRight) && item.compact && !item.badText)
        .sort((a, b) => b.score - a.score);

      const target = clickables[0];
      if (!target) return null;
      return {
        x: Math.round(target.cx),
        y: Math.round(target.cy),
        debug: target.text || target.el.tagName
      };
    })()
  `);
}

async function sendMouseMove(win: BrowserWindow, x: number, y: number) {
  win.webContents.sendInputEvent({ type: "mouseMove", x, y });
  await wait(80);
}

async function sendMouseClick(win: BrowserWindow, x: number, y: number) {
  // 拟人化时走贝塞尔轨迹移动 + 轻微停顿，再按下/抬起，更接近真实点击。
  await moveMouseHumanly(win, x, y);
  await humanWait(win, 50);
  win.webContents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
  await humanWait(win, 80);
  win.webContents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
}

async function waitForSubmissionStarted(
  win: BrowserWindow,
  model: DoubaoModel,
  baselineText: string,
  prompt: string,
  timeoutMs = 15000
) {
  const modelLabel = model === "seedance_2_0_mini" ? "Seedance 2.0 Mini" : "Seedance 2.0 Fast";
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const state = await runPageScript<{
      confirmed: boolean;
      sentEvidence: boolean;
      failureMessage: string | null;
      pageTextExcerpt: string;
    }>(win, `
      (() => {
        const modelLabel = ${JSON.stringify(modelLabel)};
        const baselineText = ${JSON.stringify(baselineText)};
        const prompt = ${JSON.stringify(prompt)};
        const extractDoubaoFailureMessage = ${extractDoubaoFailureMessage.toString()};
        const hasNewPromptOccurrence = ${hasNewPromptOccurrence.toString()};
        const hasNewTextOccurrence = ${hasNewTextOccurrence.toString()};
        const isPromptMovedOutOfComposer = ${isPromptMovedOutOfComposer.toString()};
        const pageText = (document.body?.innerText || "").replace(/\\s+/g, " ").trim();
        const expected = "本次使用 " + modelLabel + " 生成";
        const failureMessage = extractDoubaoFailureMessage(pageText);
        const newFailureMessage = failureMessage && hasNewTextOccurrence(pageText, baselineText, failureMessage)
          ? failureMessage
          : null;
        const visible = (el) => {
          const rect = el.getBoundingClientRect();
          const style = getComputedStyle(el);
          return rect.width > 20 && rect.height > 20 && style.visibility !== "hidden" && style.display !== "none";
        };
        const editables = Array.from(document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"], input[type="text"]'))
          .filter((el) => visible(el) && !el.disabled && !el.readOnly)
          .sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
        const editor = editables[0];
        const editorText = editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement
          ? editor.value
          : (editor?.innerText || editor?.textContent || "");
        const normalize = (value) => value.replace(/[^\\p{L}\\p{N}]+/gu, "").trim();
        const normalizedPrompt = normalize(prompt);
        const promptSignature = normalizedPrompt.slice(0, Math.min(42, Math.max(12, normalizedPrompt.length)));
        const normalizedEditorText = normalize(editorText);
        const promptStillInComposer = Boolean(promptSignature && normalizedEditorText.includes(promptSignature));
        const composerCleared = !editor || normalizedEditorText.length === 0 || !promptStillInComposer;
        const pageChanged = pageText !== baselineText;
        // 强证据：输入框清空后提示词仍出现在页面文本中，说明消息已回显到聊天区。
        // 若输入框清空后页面里也找不到提示词，说明内容被编辑器丢弃，并未真正发送。
        const promptMovedToChat = isPromptMovedOutOfComposer({ pageText, composerText: editorText, prompt });
        const sentEvidence = !newFailureMessage
          && pageChanged
          && (hasNewPromptOccurrence(pageText, baselineText, prompt) || promptMovedToChat);
        return {
          confirmed: hasNewTextOccurrence(pageText, baselineText, expected)
            && pageText.includes("视频生成好后")
            && pageText.includes("本次生成将消耗每日免费额度"),
          sentEvidence,
          failureMessage: newFailureMessage,
          pageTextExcerpt: pageText.slice(-500)
        };
      })()
    `);

    if (state.failureMessage) {
      return { confirmed: false, sentEvidence: false, failureMessage: state.failureMessage };
    }
    if (state.confirmed) {
      return { confirmed: true, sentEvidence: true, failureMessage: null };
    }
    if (state.sentEvidence) {
      return { confirmed: false, sentEvidence: true, failureMessage: null };
    }
    await wait(1000);
  }

  return { confirmed: false, sentEvidence: false, failureMessage: null };
}

/**
 * 兜底判定：当提交后未等到正式会话地址时，检查页面是否已有“提示词确实发出去了”的证据。
 * 证据见 hasDoubaoSubmissionEvidence：豆包的提交确认回话，
 * 或输入框已清空且提示词回显在聊天区（长提示词 + 多参考图时地址转正会明显滞后）。
 */
async function hasSubmissionEvidenceOnPage(win: BrowserWindow, prompt: string) {
  return runPageScript<boolean>(win, `
    (() => {
      const hasDoubaoSubmissionConfirmation = ${hasDoubaoSubmissionConfirmation.toString()};
      const isPromptMovedOutOfComposer = ${isPromptMovedOutOfComposer.toString()};
      const hasDoubaoSubmissionEvidence = ${hasDoubaoSubmissionEvidence.toString()};
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 4 && rect.height > 4 && style.visibility !== "hidden" && style.display !== "none";
      };
      const editables = Array.from(document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"], input[type="text"]'))
        .filter((el) => visible(el) && !el.disabled && !el.readOnly)
        .sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
      const editor = editables[0];
      const composerText = editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement
        ? editor.value
        : (editor?.innerText || editor?.textContent || "");
      return hasDoubaoSubmissionEvidence({
        pageText: document.body?.innerText || "",
        composerText,
        prompt: ${JSON.stringify(prompt)}
      });
    })()
  `);
}

/**
 * 读取聊天区最后一条实质文本。优先限定在主内容区，排除侧栏、按钮和输入框；
 * 只取叶级文本块，避免把整页导航或多条历史回复一起写进失败日志。
 */
async function readLastConversationText(win: BrowserWindow | null | undefined) {
  if (!win || win.isDestroyed()) return null;
  return runPageScript<string | null>(win, `
    (() => {
      const selectLastConversationText = ${selectLastConversationText.toString()};
      const root = document.querySelector('main, [role="main"]') || document.body;
      if (!root) return null;
      const excluded = 'nav, aside, header, footer, button, input, textarea, select, ' +
        '[contenteditable="true"], [role="textbox"], [role="button"], ' +
        '[class*="sidebar"], [class*="composer"], [aria-hidden="true"], script, style, svg';
      const blocks = Array.from(root.querySelectorAll('p, div, li, blockquote, pre'))
        .filter((el) => !el.closest(excluded))
        .filter((el) => !el.querySelector('p, div, li, blockquote, pre'))
        .map((el) => el.innerText || "");
      return selectLastConversationText(blocks);
    })()
  `).catch(() => null);
}

/**
 * 任务失败时保存诊断现场（窗口截图 + 页面文本），便于排查“提示词未发送成功”等问题。
 */
async function captureExecutionDiagnostics(win: BrowserWindow | null | undefined, requestId: string) {
  if (!win || win.isDestroyed()) return null;
  try {
    const dir = path.join(app.getPath("userData"), "debug", requestId);
    await fs.mkdir(dir, { recursive: true });
    const pageText = await runPageScript<string>(win, `
      (() => {
        const text = document.body?.innerText || "";
        return text.replace(/\\s+/g, " ").trim().slice(-3000);
      })()
    `).catch(() => "");
    await fs.writeFile(path.join(dir, "page-text.txt"), pageText, "utf8");
    // Windows 上隐藏窗口的 capturePage 会返回空白图；截图前临时显示，拍完恢复。
    const wasHidden = !win.isVisible();
    if (wasHidden) win.showInactive();
    await wait(300);
    const image = await win.webContents.capturePage();
    if (wasHidden) win.hide();
    await fs.writeFile(path.join(dir, "screenshot.png"), image.toPNG());
    return dir;
  } catch {
    return null;
  }
}

interface GenerationPageState {
  generated: boolean;
  failed: boolean;
  failureMessage: string | null;
  pageText: string;
  directVideoUrl: string | null;
  videoUrls: string[];
  visibleVideoCount: number;
  playableVideoCount: number;
  videoCardCount: number;
}

interface GenerationResult {
  shareUrl: string | null;
  directVideoUrl: string | null;
  shareFailureReason?: string | null;
}

async function waitForGenerationResult(
  win: BrowserWindow,
  timeoutSeconds: number,
  baselineText: string,
  baselineVideoUrls: string[],
  baselinePlayableVideoCount: number,
  baselineVideoCardCount: number,
  prompt: string,
  preferredConversationUrl: string | null,
  siteLabel: string,
  onProgress: (message: string) => Promise<void> | void
): Promise<GenerationResult> {
  const timeoutMs = Math.max(60, timeoutSeconds || 900) * 1000;
  const historyFallbackMs = Math.max(30000, Math.min(360000, Math.floor(timeoutMs * 0.6)));
  const startedAt = Date.now();
  let generatedAt = 0;
  let completionTextSeenAt = 0;
  let lastProgressAt = 0;
  let directVideoUrl: string | null = null;
  let shareFailureReason: string | null = null;
  let historyFallbackAttempted = false;
  let confirmationReplyCount = 0;
  let lastConfirmationReplyAt = 0;

  // 提交后窗口可能并未停在本次会话上（停留在列表页/首页，或中途被重定向走），
  // 主循环若直接在当前页轮询会长时间空等，最终只能靠历史兜底去找视频。
  // 这里先确保窗口落在记录会话上，再开始轮询。
  if (preferredConversationUrl
    && extractDoubaoConversationUrl(win.webContents.getURL()) !== preferredConversationUrl) {
    await onProgress("正在回到本次提交会话");
    try {
      await loadUrl(win, preferredConversationUrl, 8000);
      await wait(800);
      await dismissDoubaoDesktopDownloadPrompt(win);
    } catch (error) {
      console.warn("返回本次提交会话失败", preferredConversationUrl, error);
    }
  }

  while (Date.now() - startedAt < timeoutMs) {
    // 会员/权益/登录拦截：继续等待不会有结果，立即 fail-closed，让调度器换号。
    // 视频一旦生成就不再扫描——分享面板等浮层可能带营销文案，避免误判。
    if (!generatedAt) {
      const blocker = await inspectPageBlockers(win);
      if (blocker.blocked) {
        throw new DoubaoPageFailureError(
          `${siteLabel}页面出现${describeBlocker(blocker.code)}拦截，已停止等待（${blocker.evidence}）`,
          blocker.code
        );
      }
    }

    const pageState = await inspectGenerationPage(win);
    const newFailureMessage = pageState.failureMessage
      && hasNewTextOccurrence(pageState.pageText, baselineText, pageState.failureMessage)
      ? pageState.failureMessage
      : null;
    if (newFailureMessage) {
      throw new DoubaoPageFailureError(
        `${siteLabel}已返回视频生成失败：${newFailureMessage}`,
        classifyDoubaoFailure(newFailureMessage)
      );
    }

    const newVideoUrls = getNewDoubaoVideoUrls(pageState.videoUrls, baselineVideoUrls);
    const hasNewVideoSource = newVideoUrls.length > 0;
    const newVideoCount = newVideoUrls.length;
    const newPlayableVideoCount = Math.max(
      0,
      pageState.playableVideoCount - baselinePlayableVideoCount
    );
    const newVideoCardCount = Math.max(0, pageState.videoCardCount - baselineVideoCardCount);
    const completionTextPresent = hasNewGenerationCompletion(pageState.pageText, baselineText);
    if (completionTextPresent && !completionTextSeenAt) {
      completionTextSeenAt = Date.now();
    }
    const cardVisible = hasNewVideoSource
      || newVideoCount > 0
      || newPlayableVideoCount > 0
      || newVideoCardCount > 0;
    // 完成文案已出现但长时间采集不到视频卡片：隐藏执行窗口下豆包可能没有渲染卡片
    // DOM（SPA 懒加载未触发）。临时显示并聚焦窗口，给页面一次真正渲染的机会。
    if (completionTextSeenAt
      && !cardVisible
      && !win.isVisible()
      && Date.now() - completionTextSeenAt > 30000) {
      win.showInactive();
      win.webContents.focus();
    }
    // Doubao renders the completion text before the finished card. Do not share
    // until a new video card is present; a text-only result is not shareable.
    // The grace period is the escape hatch when the card never renders.
    const generated = isGenerationReadyForShare({
      completionTextPresent,
      hasNewVideoSource,
      newVideoCount,
      newPlayableVideoCount,
      newVideoCardCount,
      completionTextSeenAt,
      now: Date.now()
    });

    // 二次确认：豆包回话里没有「本次生成将消耗每日免费额度」就说明还没开始生成。
    // 主循环每 5s 都判，但判定函数会挡住「距上次补发不足 30s」的轮次，
    // 这样不影响完成检测/分享链接重试，又不会连着追问豆包。最多补 5 次。
    // 放在失败/拦截判定之后，避免把确认消息发进已经失败或已生成完的对话。
    if (shouldSendGenerationConfirmation({
      pageText: pageState.pageText,
      elapsedMs: Date.now() - startedAt,
      replyCount: confirmationReplyCount,
      msSinceLastReply: confirmationReplyCount === 0
        ? null
        : Date.now() - lastConfirmationReplyAt,
      hasFailure: Boolean(pageState.failureMessage),
      generated: Boolean(generated) || Boolean(generatedAt)
    })) {
      confirmationReplyCount += 1;
      await sendGenerationConfirmation(win, confirmationReplyCount, onProgress);
      lastConfirmationReplyAt = Date.now();
    }

    if (generated) {
      if (!generatedAt) {
        generatedAt = Date.now();
        await onProgress("视频已生成，正在进入分享模式并复制链接");
      }
      directVideoUrl ||= pageState.directVideoUrl;

      // 拿到分享链接即交付去水印：分享页是否渲染出视频由去水印接口解析结果确认，
      // 不再先导航到分享页验证（那会离开会话页，还要额外等待与重新分享）。
      const copied = await tryCopyShareLink(win);
      shareFailureReason = copied.reason;
      if (copied.shareUrl) {
        return { shareUrl: copied.shareUrl, directVideoUrl };
      }

      if (Date.now() - generatedAt > 120000) {
        return { shareUrl: null, directVideoUrl, shareFailureReason };
      }
    }

    if (!generatedAt && !historyFallbackAttempted && Date.now() - startedAt >= historyFallbackMs) {
      historyFallbackAttempted = true;
      await onProgress("当前执行窗口未同步完成状态，正在检查该账号最近对话");
      const originalUrl = win.webContents.getURL();
      // 记录会话必须与当前地址一起传入：当前地址可能只是上一次检查遗留的陌生会话。
      const recovery = await findGeneratedConversationAndCopyShare(
        win,
        prompt,
        [preferredConversationUrl, win.webContents.getURL()]
      );
      if (recovery.shareUrl) {
        return { shareUrl: recovery.shareUrl, directVideoUrl };
      }
      if (recovery.generatedMatchCount > 0) {
        return { shareUrl: null, directVideoUrl, shareFailureReason: recovery.shareFailureReason };
      }
      if (originalUrl) {
        await loadUrl(win, originalUrl);
        await wait(1500);
        await dismissDoubaoDesktopDownloadPrompt(win);
      }
    }

    const elapsedSeconds = Math.floor((Date.now() - startedAt) / 1000);
    if (Date.now() - lastProgressAt > 30000) {
      lastProgressAt = Date.now();
      await onProgress(generatedAt
        ? `视频已生成，正在重试复制分享链接 ${Math.floor((Date.now() - generatedAt) / 1000)}s`
        : `已提交${siteLabel}，等待生成完成 ${elapsedSeconds}s`);
    }
    await wait(GENERATION_POLL_INTERVAL_MS);
  }

  if (generatedAt) {
    return { shareUrl: null, directVideoUrl, shareFailureReason };
  }
  await onProgress("当前执行窗口等待超时，正在最后检查该账号最近对话");
  const recovery = await findGeneratedConversationAndCopyShare(
    win,
    prompt,
    [preferredConversationUrl, win.webContents.getURL()]
  );
  if (recovery.shareUrl) {
    return { shareUrl: recovery.shareUrl, directVideoUrl };
  }
  if (recovery.generatedMatchCount > 0) {
    return { shareUrl: null, directVideoUrl, shareFailureReason: recovery.shareFailureReason };
  }
  throw new Error(
    `等待${siteLabel}视频生成超时；历史链接 ${recovery.candidateCount} 条，`
    + `已检查 ${recovery.visitedCount} 条，提示词匹配 ${recovery.promptMatchCount} 条，未找到已生成视频`
  );
}

async function inspectGenerationPage(win: BrowserWindow, scrollToLatest = true) {
  return runPageScript<GenerationPageState>(win, `
    (() => {
      if (${scrollToLatest}) {
        window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
      }
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 20 && rect.height > 20 && style.visibility !== "hidden" && style.display !== "none";
      };
      const pageText = (document.body?.innerText || "").replace(/\\s+/g, " ").trim();
      const extractDoubaoFailureMessage = ${extractDoubaoFailureMessage.toString()};
      const isDoubaoGenerationComplete = ${isDoubaoGenerationComplete.toString()};
      const isDoubaoPromptRewritePage = ${isDoubaoPromptRewritePage.toString()};
      const videos = Array.from(document.querySelectorAll("video")).filter(visible);
      const videoCardImages = Array.from(document.querySelectorAll("img")).filter((image) => {
        if (!visible(image)) return false;
        const source = [
          image.currentSrc,
          image.src,
          image.getAttribute("src"),
          image.getAttribute("data-src")
        ].filter(Boolean).join(" ");
        return /video[_-]|video.*watermark|video_dsz|tplv[^ ]*video/i.test(source);
      });
      const videoSourceLists = videos.map((video) => [
        video.currentSrc,
        video.src,
        video.getAttribute("data-src"),
        video.getAttribute("data-url"),
        video.getAttribute("data-video-url"),
        video.getAttribute("data-download-url"),
        ...Array.from(video.querySelectorAll("source[src]")).map((source) => source.src)
      ].filter(Boolean));
      const videoSources = videoSourceLists.flat();
      const videoUrls = videoSources.filter((value) => /^https?:\\/\\//i.test(value || ""));
      const completedByText = isDoubaoGenerationComplete(pageText);
      const promptRewrite = isDoubaoPromptRewritePage(pageText);
      const playableVideoCount = videos.filter((video, index) => (
        video.readyState >= 1 || videoSourceLists[index].length > 0
      )).length;
      const playableVideo = playableVideoCount > 0;
      const failureMessage = extractDoubaoFailureMessage(pageText);
      return {
        generated: completedByText || (!promptRewrite && playableVideo),
        failed: Boolean(failureMessage),
        failureMessage,
        pageText,
        directVideoUrl: videoUrls[videoUrls.length - 1] || null,
        videoUrls,
        visibleVideoCount: videos.length,
        playableVideoCount,
        videoCardCount: videos.length + videoCardImages.length
      };
    })()
  `);
}

/**
 * 采集页面上的浮层文本与 iframe 描述符，交给纯函数判定是否存在会员/登录拦截。
 * 这里只做「采集合格证据」，判定规则全部在 page-blockers.ts，便于单测与调整。
 */
async function inspectPageBlockers(win: BrowserWindow): Promise<BlockerScanResult> {
  const input = await runPageScript<BlockerScanInput>(win, `
    (() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 20 && rect.height > 20 && style.visibility !== "hidden" && style.display !== "none";
      };
      const overlays = Array.from(document.querySelectorAll(
        '[role="dialog"],[role="alert"],[class*="modal"],[class*="toast"],[class*="popover"],[class*="dialog"]'
      )).filter(visible);
      const overlayTexts = overlays
        .map((el) => (el.innerText || "").replace(/\\s+/g, " ").trim())
        .filter(Boolean)
        .slice(0, 20);
      const frameDescriptors = Array.from(document.querySelectorAll("iframe"))
        .filter(visible)
        .map((frame) => [frame.title, frame.name, frame.getAttribute("aria-label"), frame.src]
          .filter(Boolean).join(" "))
        .filter(Boolean)
        .slice(0, 20);
      return {
        pageText: (document.body?.innerText || "").replace(/\\s+/g, " ").trim(),
        overlayTexts,
        frameDescriptors
      };
    })()
  `);
  return detectPageBlocker(input);
}

function describeBlocker(code: DoubaoFailureCode): string {
  return code === "login_required" ? "登录" : "会员权益";
}

async function findGeneratedConversationAndCopyShare(
  win: BrowserWindow,
  prompt: string,
  preferredConversationUrl: string | null | Array<string | null> = null
) {
  const normalizedPrompt = normalizeComparableText(prompt);
  // 本次提交记录的会话可能有多个来源（记录地址 / 当前地址），全部保留、按序优先。
  const preferredUrls = (Array.isArray(preferredConversationUrl)
    ? preferredConversationUrl
    : [preferredConversationUrl])
    .map((value) => extractDoubaoConversationUrl(value))
    .filter((value): value is string => Boolean(value));
  // 只检查本次提交记录的会话，**绝不扫描侧边栏「最近对话」里的其它会话**。
  //
  // 实测：同一批任务的提示词高度雷同，两个不同任务的提示词互相命中 4/5、5/5 个签名窗口
  // （见 .codebuddy/memory/2026-10-19.md），靠提示词/相似度根本区分不出哪条是本次的。
  // 只要往下扫，本次还没生成完时就一定会拿到上一个任务的旧视频——
  // doubao-66780b12877c48d0 取到第二个对话、doubao-d5e16b2466c4459c 取到第三个对话，
  // 都把无关视频交付给了去水印。
  //
  // 记录会话是提交后 waitForSubmittedConversationUrl 记下的本次会话，只认它；
  // 认不到就判失败退额度，也不能乱认别人的会话。
  const orderedCandidates = preferredUrls;
  const signatureLength = Math.min(42, normalizedPrompt.length);
  const signatureSpan = Math.max(0, normalizedPrompt.length - signatureLength);
  const signatures = Array.from(new Set([0, 0.25, 0.5, 0.75, 1]
    .map((position) => normalizedPrompt.slice(
      Math.floor(signatureSpan * position),
      Math.floor(signatureSpan * position) + signatureLength
    ))
    .filter((value) => value.length >= 12)));
  const requiredSignatureMatches = Math.max(1, Math.ceil(signatures.length * 0.8));
  let promptMatchCount = 0;
  let generatedMatchCount = 0;
  let shareFailureReason: string | null = null;

  // 历史恢复只深检最近的若干会话：优先当前/首选会话，再按“最近”列表顺序，
  // 避免对已完成的旧会话逐个长等（每个无视频会话会等满探针超时）。
  const inspectionCandidates = orderedCandidates.slice(0, 10);
  let visitedCount = 0;
  for (const candidate of inspectionCandidates) {
    if (extractDoubaoConversationUrl(win.webContents.getURL()) !== candidate) {
      try {
        // A stale conversation link must not block recovery indefinitely. The
        // newest conversation is normally near the front of this list.
        await loadUrl(win, candidate, 8000);
      } catch (error) {
        console.warn("跳过无法加载的豆包历史对话", candidate, error);
        continue;
      }
      await wait(600);
      await dismissDoubaoDesktopDownloadPrompt(win);
    }
    visitedCount += 1;

    // 归属闸门：只有「记录会话」或「命中本次提示词」的会话才可能是本次任务的结果。
    // 其余会话里即便有视频，也是以前任务的旧视频，绝不能拿它的分享链接去水印
    // （真机事故：本次未生成，却把第二个对话的视频交付了出去）。
    let pageText = "";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      pageText = await runPageScript<string>(win, `document.body?.innerText || ""`);
      if (pageText.trim()) break;
      await wait(350);
    }
    const normalizedPageText = normalizeComparableText(pageText);
    const signatureMatches = signatures.filter((signature) => normalizedPageText.includes(signature)).length;
    const promptMatched = normalizedPageText.includes(normalizedPrompt)
      || signatureMatches >= requiredSignatureMatches;
    if (promptMatched) {
      promptMatchCount += 1;
    }
    if (!isConversationResultForCurrentTask({
      // 只有记录会话（preferredUrls[0]）是"本次会话"；传入的第二个地址只是兜底，仍需提示词归属。
      isRecordedConversation: candidate === preferredUrls[0],
      promptMatched
    })) {
      continue;
    }

    // 记录会话就是本次任务的归属会话，给它完整等待；兜底地址仍用短探针。
    const probeMs = candidate === preferredUrls[0] ? VIDEO_CARD_WAIT_MS : RECOVERY_VIDEO_PROBE_MS;
    const pageState = await waitForGeneratedVideoCard(win, probeMs);
    if (!pageState.generated || pageState.failed) continue;
    if (pageState.videoCardCount <= 0) {
      shareFailureReason = "匹配对话已完成，但视频卡片仍未渲染";
      continue;
    }
    generatedMatchCount += 1;

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const copied = await tryCopyShareLink(win);
      shareFailureReason = copied.reason;
      if (copied.shareUrl) {
        return {
          shareUrl: copied.shareUrl,
          candidateCount: orderedCandidates.length,
          visitedCount,
          promptMatchCount,
          generatedMatchCount,
          shareFailureReason: null
        };
      }
      await wait(1000);
    }
  }

  // 恢复失败时把窗口停回记录会话，让后续排查（诊断截图）看到的是本次任务的会话，
  // 而不是遍历过程中最后停留的某个无关会话。
  if (preferredUrls[0]) {
    try {
      await loadUrl(win, preferredUrls[0], 8000);
    } catch (error) {
      console.warn("恢复失败后未能回到记录会话", preferredUrls[0], error);
    }
  }

  // 未恢复成功时把检查结果打到日志里：下次排查能直接看出
  // 记录会话是否有效、候选列表到底包含哪些会话。
  console.warn("豆包历史会话恢复失败", JSON.stringify({
    preferredUrls,
    candidateCount: orderedCandidates.length,
    inspectionCandidates,
    visitedCount,
    promptMatchCount,
    generatedMatchCount,
    shareFailureReason
  }));

  return {
    shareUrl: null,
    candidateCount: orderedCandidates.length,
    visitedCount,
    promptMatchCount,
    generatedMatchCount,
    shareFailureReason
  };
}

async function waitForGeneratedVideoCard(win: BrowserWindow, timeoutMs: number) {
  const startedAt = Date.now();
  let state = await inspectGenerationPage(win);
  while (Date.now() - startedAt < timeoutMs) {
    if (state.failureMessage || (state.generated && state.videoCardCount > 0)) return state;
    await wait(500);
    state = await inspectGenerationPage(win);
  }
  return state;
}

/**
 * 豆包复制分享链接用的是 navigator.clipboard.writeText，该方法在页面没有焦点时
 * 会被浏览器拒绝，导致“复制分享链接”点下去但剪贴板始终是旧内容。注入一个回退：
 * 原生写入失败时改用 execCommand("copy")，它同样写入系统剪贴板且不依赖焦点。
 */
async function patchClipboardWrite(win: BrowserWindow) {
  await runPageScript<boolean>(win, `
    (() => {
      if (!navigator.clipboard) return false;
      if (window.__doubaoClipboardPatched) return true;
      const original = navigator.clipboard.writeText
        ? navigator.clipboard.writeText.bind(navigator.clipboard)
        : null;
      const fallback = (text) => {
        const area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.top = "0";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.focus();
        area.select();
        let ok = false;
        try { ok = document.execCommand("copy"); } catch (error) { ok = false; }
        area.remove();
        return ok ? Promise.resolve() : Promise.reject(new Error("clipboard fallback failed"));
      };
      try {
        Object.defineProperty(navigator.clipboard, "writeText", {
          configurable: true,
          value: (text) => (original ? original(text).catch(() => fallback(text)) : fallback(text))
        });
      } catch (error) {
        return false;
      }
      window.__doubaoClipboardPatched = true;
      return true;
    })()
  `).catch(() => false);
}

async function tryCopyShareLink(win: BrowserWindow) {
  return clipboardMutex.runExclusive(async () => {
    if (win.isDestroyed()) return { shareUrl: null, reason: "执行窗口已关闭" } satisfies ShareCopyResult;

    // 页面的 navigator.clipboard.writeText 要求 document.hasFocus()；
    // 隐藏窗口的页面没有焦点，豆包的复制会静默失败（剪贴板拿不到链接）。
    // 复制期间临时显示窗口并聚焦页面，结束后恢复隐藏。
    const wasHidden = !win.isVisible();
    if (wasHidden) {
      win.showInactive();
      win.webContents.focus();
      await wait(400);
    }
    // showInactive 只显示不激活，Windows 上页面仍可能拿不到焦点；
    // 检测到没有焦点时升级为真正激活窗口，保证剪贴板 API 可用。
    const pageFocused = await runPageScript<boolean>(win, "document.hasFocus()").catch(() => true);
    if (!pageFocused) {
      win.show();
      win.focus();
      await wait(400);
    }
    // 兜底：即使页面始终拿不到焦点，也让写入剪贴板有 execCommand 回退路径。
    await patchClipboardWrite(win);

    const before = clipboard.readText();
    const clipboardSentinel = `__doubao_share_${Date.now()}_${Math.random().toString(36).slice(2)}__`;
    clipboard.writeText(clipboardSentinel);
    let result: ShareCopyResult = { shareUrl: null, reason: "未找到分享面板" };

    try {
      await dismissDoubaoDesktopDownloadPrompt(win);

      const generationState = await inspectGenerationPage(win, false);
      if (generationState.failureMessage) {
        result = {
          shareUrl: null,
          reason: `当前任务未产生视频：${generationState.failureMessage}`
        };
        return result;
      }
      if (!generationState.generated) {
        result = { shareUrl: null, reason: "当前对话尚未确认视频生成完成" };
        return result;
      }

      await primeGeneratedVideoCard(win);

      // 只做本地格式校验，拿到链接就直接交给去水印流程。分享链接是否真能解析出
      // 视频，由去水印接口的结果确认——它本身就带 0/5/15/30/60 秒重试。
      // 这里不再请求分享页，也不再导航到分享页验证：那两步都验证不了视频，
      // 只会把网络抖动或页面渲染慢误判成“复制失败”。
      const acceptCopiedShareUrl = async (shareUrl: string) => {
        if (!isValidDoubaoShareUrl(shareUrl)) {
          result = { shareUrl: null, reason: `复制出的地址不是分享链接：${shareUrl}` };
          return false;
        }
        result = { shareUrl, reason: null };
        return true;
      };

      // 实测：豆包会话菜单里的“复制分享链接”绑定了 Ctrl+Shift+C。直接按快捷键
      // 完全不依赖菜单 DOM 定位，是最可靠的路径——按一次就把 /thread/ 链接写进
      // 剪贴板（每次分享都会生成新的快照链接）。失败再回退到菜单点击。
      await sendKeyboard(win, "C", ["control", "shift"], 400);
      const shortcutUrl = await waitForClipboardShareUrl(3200);
      if (shortcutUrl) {
        if (await acceptCopiedShareUrl(shortcutUrl)) return result;
      }

      let shareState = await inspectShareSelection(win);

      if (!shareState.active) {
        await openShareSelection(win);
        // “复制分享链接”这类入口会直接写剪贴板，不会打开分享面板；
        // 复制可能略有延迟，轮询剪贴板而不是只读一次。
        const directlyCopiedUrl = await waitForClipboardShareUrl(CLIPBOARD_WAIT_MS);
        if (directlyCopiedUrl) {
          if (await acceptCopiedShareUrl(directlyCopiedUrl)) return result;
        }
        shareState = await waitForShareSelection(win, SHARE_PANEL_WAIT_MS);
      }

      if (!shareState.active) {
        if (!result.reason || result.reason === "未找到分享面板") {
          result = { shareUrl: null, reason: "未打开分享面板" };
        }
        return result;
      }

      if (!shareState.allSelected) {
        const selectAllPoint = await waitForTextControlPoint(win, ["全选"], [], 1800);
        if (selectAllPoint) {
          await sendMouseClick(win, selectAllPoint.x, selectAllPoint.y);
          shareState = await waitForShareSelection(win, 1200);
        }
      }

      // The copy button starts disabled while the share panel settles or until
      // the target content is selected. Poll for it instead of failing on the
      // first inspection so a slow panel is not treated as a failed copy.
      if (!shareState.copyEnabled) {
        shareState = await waitForShareCopyEnabled(win, SHARE_PANEL_WAIT_MS);
      }

      const copyPoint = await waitForTextControlPoint(win, ["复制链接"], [], 1800);
      if (!copyPoint) {
        result = { shareUrl: null, reason: "未找到复制链接控件" };
        return result;
      }
      if (!shareState.copyEnabled && shareState.checkboxCount > 0) {
        result = { shareUrl: null, reason: "复制链接按钮未启用" };
        return result;
      }

      // A native input event is the reliable path for Doubao's clipboard handler.
      await sendMouseClick(win, copyPoint.x, copyPoint.y);
      const nativeCopiedUrl = await waitForClipboardShareUrl(CLIPBOARD_WAIT_MS);
      if (nativeCopiedUrl) {
        if (await acceptCopiedShareUrl(nativeCopiedUrl)) return result;
      }

      // Keep a DOM click as a bounded fallback for versions that render the
      // clickable label separately from the visible button surface.
      await clickByKeywords(win, ["复制链接"]);
      const domCopiedUrl = await waitForClipboardShareUrl(CLIPBOARD_WAIT_MS);
      if (domCopiedUrl) {
        await acceptCopiedShareUrl(domCopiedUrl);
      } else if (!result.reason) {
        result = { shareUrl: null, reason: "点击复制链接后剪贴板未出现豆包分享地址" };
      }
      return result;
    } catch (error) {
      // Share panels are animated and can be replaced while the generation card
      // updates. Treat a transient inspection error as a retryable miss.
      console.warn("豆包复制分享链接暂时失败", error);
      result = { shareUrl: null, reason: `复制控件检查异常：${errorMessage(error)}` };
      return result;
    } finally {
      if (!result.shareUrl) restoreClipboardAfterFailedShare(before, clipboardSentinel);
      if (wasHidden && !win.isDestroyed()) win.hide();
    }
  });
}

/**
 * 豆包桌面版下载弹窗的文案会不定期更换（使用完整功能 / 免费领取 30 天订阅 /
 * 天天领额度……），逐个补文案规则永远是打地鼠。这些弹窗真正稳定不变的共同点是：
 * 它是一个浮层容器，里面有一个文字含“下载”的按钮，且整体文案提到“电脑版”。
 * 按这个特征判定，以后新增文案变体不必再改规则。
 *
 * 注意不能退化成“全页文本里出现下载电脑版”：侧边栏入口和会话流里的推广位也会
 * 出现这个词，正常页面会被误判成弹窗（实测 6 个账号页面里 4 个有该词且无弹窗）。
 */
const DOUBAO_DESKTOP_PROMPT_HELPERS = `
  const visible = (el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 4
      && rect.height > 4
      && style.visibility !== "hidden"
      && style.display !== "none"
      && style.pointerEvents !== "none";
  };
  const textOf = (el) => [
    el.innerText,
    el.textContent,
    el.getAttribute("aria-label"),
    el.getAttribute("title")
  ].filter(Boolean).join(" ").replace(/\\s+/g, " ").trim();
  const findDesktopDownloadModal = () => {
    let containers = [];
    try {
      containers = Array.from(document.querySelectorAll(
        '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog, ' +
        '[class*="modal" i], [class*="dialog" i], [class*="overlay" i], ' +
        '[class*="mask" i], [class*="popup" i]'
      ));
    } catch {
      // 容器选择器不被支持时不能让整个关闭流程抛异常，降级到纯函数文案判定。
      return null;
    }
    return containers
      .filter(visible)
      .find((container) => {
        const containerText = ((container.innerText || "") + " " + (container.textContent || ""))
          .replace(/\\s+/g, " ");
        // 要求文案提到“电脑版”，把“下载视频”这类无关弹窗排除掉。
        if (!/电脑版/.test(containerText)) return false;
        return Array.from(container.querySelectorAll('button, [role="button"], a, [tabindex]'))
          .filter(visible)
          .some((el) => /下载/.test(textOf(el)));
      }) || null;
  };
`;

async function dismissDoubaoDesktopDownloadPrompt(win: BrowserWindow) {
  if (win.isDestroyed()) return false;

  const prompt = await runPageScript<{
    detected: boolean;
    action: "remind_later" | "close" | null;
  }>(win, `
    (() => {
      ${DOUBAO_DESKTOP_PROMPT_HELPERS}
      const isDoubaoDesktopDownloadPrompt = ${isDoubaoDesktopDownloadPrompt.toString()};
      const pageText = document.body?.innerText || "";
      const modal = findDesktopDownloadModal();
      // 浮层特征是通用判定；纯函数按已知文案兜底，覆盖容器结构变化的情况。
      if (!modal && !isDoubaoDesktopDownloadPrompt(pageText)) {
        return { detected: false, action: null };
      }

      // 关闭按钮只在弹窗容器内找，避免点到页面上其它无关 “×”。
      const scope = modal || document;
      const controls = Array.from(scope.querySelectorAll('button, [role="button"], a, [tabindex]'))
        .filter(visible);
      const clickTarget = (el) => el.closest('button, [role="button"], a, [tabindex]') || el;
      const remindLater = controls.find((el) => textOf(el).replace(/\\s+/g, "") === "下次提醒我");
      if (remindLater) {
        clickTarget(remindLater).click();
        return { detected: true, action: "remind_later" };
      }

      const closeButton = controls.find((el) => {
        const label = [el.getAttribute("aria-label"), el.getAttribute("title")]
          .filter(Boolean).join(" ");
        const text = textOf(el).replace(/\\s+/g, "");
        return /关闭|close|dismiss/i.test(label) || text === "×" || text === "✕";
      });
      if (closeButton) {
        clickTarget(closeButton).click();
        return { detected: true, action: "close" };
      }

      return { detected: true, action: null };
    })()
  `);

  if (!prompt.detected) return false;
  if (!prompt.action) {
    await sendKeyboard(win, "ESC", undefined, 250);
  } else {
    await wait(450);
  }

  // Some Doubao builds accept the click but leave the modal mounted for a
  // short period. Verify the marker is gone before trying the share controls.
  // Esc is harmless when the modal has already closed and prevents a stale
  // overlay from swallowing the next click when it has not.
  try {
    const stillVisible = await runPageScript<boolean>(win, `
      (() => {
        ${DOUBAO_DESKTOP_PROMPT_HELPERS}
        const isDoubaoDesktopDownloadPrompt = ${isDoubaoDesktopDownloadPrompt.toString()};
        const pageText = document.body?.innerText || "";
        return Boolean(findDesktopDownloadModal()) || isDoubaoDesktopDownloadPrompt(pageText);
      })()
    `);
    if (stillVisible) await sendKeyboard(win, "ESC", undefined, 250);
  } catch {
    // The click can trigger a route update; the next page operation will
    // handle a newly mounted prompt if needed.
  }
  return true;
}

async function waitForClipboardShareUrl(timeoutMs = CLIPBOARD_WAIT_MS) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const shareUrl = extractDoubaoShareUrl(clipboard.readText());
    if (shareUrl) return shareUrl;
    await wait(Math.min(150, Math.max(25, timeoutMs - (Date.now() - startedAt))));
  }
  return extractDoubaoShareUrl(clipboard.readText());
}

async function primeGeneratedVideoCard(win: BrowserWindow) {
  const revealed = await runPageScript<boolean>(win, `
    (() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 80
          && rect.height > 60
          && style.visibility !== "hidden"
          && style.display !== "none";
      };
      const posters = Array.from(document.querySelectorAll("img"))
        .filter(visible)
        .map((el) => {
          const rect = el.getBoundingClientRect();
          const source = [
            el.currentSrc,
            el.src,
            el.getAttribute("src"),
            el.getAttribute("data-src")
          ].filter(Boolean).join(" ");
          return { el, rect, source };
        })
        .filter((item) => /video[_-]|video.*watermark|video_dsz|tplv[^ ]*video/i.test(item.source))
        .sort((a, b) => b.rect.bottom - a.rect.bottom);
      const target = posters[0];
      if (!target) return false;
      target.el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      target.el.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      return true;
    })()
  `);
  if (!revealed) return false;
  const startedAt = Date.now();
  while (Date.now() - startedAt < 8000) {
    await wait(500);
    const state = await inspectGenerationPage(win, false);
    if (state.playableVideoCount > 0 || state.videoUrls.length > 0) {
      await wait(700);
      break;
    }
  }
  await sendKeyboard(win, "ESC", undefined, 350);
  await wait(800);
  return true;
}

async function waitForShareSelection(win: BrowserWindow, timeoutMs: number) {
  const startedAt = Date.now();
  let state = await inspectShareSelection(win);
  while (!state.active && Date.now() - startedAt < timeoutMs) {
    await wait(180);
    state = await inspectShareSelection(win);
  }
  return state;
}

async function waitForShareCopyEnabled(win: BrowserWindow, timeoutMs: number) {
  const startedAt = Date.now();
  let state = await inspectShareSelection(win);
  while (!state.copyEnabled && Date.now() - startedAt < timeoutMs) {
    await wait(180);
    state = await inspectShareSelection(win);
  }
  return state;
}

async function waitForTextControlPoint(
  win: BrowserWindow,
  keywords: string[],
  excluded: string[] = [],
  timeoutMs = 1800
) {
  const startedAt = Date.now();
  let point = await findTextControlPoint(win, keywords, excluded);
  while (!point && Date.now() - startedAt < timeoutMs) {
    await wait(150);
    point = await findTextControlPoint(win, keywords, excluded);
  }
  return point;
}

function restoreClipboardAfterFailedShare(before: string, sentinel: string) {
  const current = clipboard.readText();
  if (current === sentinel || !extractDoubaoShareUrl(current)) {
    clipboard.writeText(before);
  }
}

async function inspectShareSelection(win: BrowserWindow) {
  return runPageScript<{
    active: boolean;
    hasSelection: boolean;
    allSelected: boolean;
    checkboxCount: number;
    checkedCount: number;
    copyEnabled: boolean;
  }>(win, `
    (() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 4 && rect.height > 4 && style.visibility !== "hidden" && style.display !== "none";
      };
      const textOf = (el) => [
        el.innerText,
        el.textContent,
        el.getAttribute("aria-label"),
        el.getAttribute("title")
      ].filter(Boolean).join(" ").replace(/\\s+/g, " ").trim();
      const controls = Array.from(document.querySelectorAll('button, [role="button"], [aria-label], [title], [tabindex]'))
        .filter(visible);
      const copyControls = controls.filter((el) => textOf(el).includes("复制链接"));
      const allText = (document.body?.innerText || "").replace(/\\s+/g, " ");
      const checkboxes = Array.from(document.querySelectorAll('input[type="checkbox"], [role="checkbox"]')).filter(visible);
      const checked = checkboxes.filter((el) => el.checked === true || el.getAttribute("aria-checked") === "true");
      const copyEnabled = copyControls.some((el) => !el.disabled && el.getAttribute("aria-disabled") !== "true");
      return {
        active: copyControls.length > 0 && allText.includes("全选"),
        hasSelection: checked.length > 0 || (checkboxes.length === 0 && copyEnabled),
        allSelected: checkboxes.length === 0 ? copyEnabled : checked.length === checkboxes.length,
        checkboxCount: checkboxes.length,
        checkedCount: checked.length,
        copyEnabled
      };
    })()
  `);
}

async function openShareSelection(win: BrowserWindow) {
  const cardSharePoint = await waitForVideoCardSharePoint(win, 5000);
  if (cardSharePoint) {
    await sendMouseClick(win, cardSharePoint.x, cardSharePoint.y);
    if ((await waitForShareSelection(win, SHARE_PANEL_WAIT_MS)).active) return true;
    await sendKeyboard(win, "ESC", undefined, 250);
  }

  // Prefer the header "..." (more) menu share entry. On Doubao builds that use
  // session-level sharing, this menu is the only path that produces a
  // thread/... link embedding the current video resource. A page-level "分享"
  // text control often maps to a message/session chat/... share instead, so it
  // is tried only as a later fallback.
  const menuPoint = await findOverflowMenuPoint(win);
  if (menuPoint) {
    await sendMouseClick(win, menuPoint.x, menuPoint.y);
    // 新版豆包头部“更多”菜单的结构是：
    //   复制  →  复制分享链接
    //            复制会话 ID
    // 必须先 hover/click“复制”展开子菜单，才能看到“复制分享链接”。
    const copySubmenuPoint = await waitForMenuItemPoint(
      win,
      ["复制"],
      ["复制分享链接", "复制会话 ID", "复制链接"],
      1800
    );
    if (copySubmenuPoint) {
      // hover 触发子菜单展开；部分版本需要再点一次才展开，因此重试时改用点击。
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (attempt === 0) {
          await sendMouseMove(win, copySubmenuPoint.x, copySubmenuPoint.y);
        } else {
          await sendMouseClick(win, copySubmenuPoint.x, copySubmenuPoint.y);
        }
        await wait(350);
        const copyLinkPoint = await waitForMenuItemPoint(win, ["复制分享链接"], [], 1500);
        if (copyLinkPoint) {
          await sendMouseClick(win, copyLinkPoint.x, copyLinkPoint.y);
          // “复制分享链接”直接把 /thread/ 链接写进剪贴板，不会弹出分享面板。
          return false;
        }
      }
    }
    // 兜底：如果菜单结构是旧版或有“分享”入口，走分享面板路径。
    const menuSharePoint = await waitForTextControlPoint(win, ["分享"], ["分享图片"], 1800);
    if (menuSharePoint) {
      await sendMouseClick(win, menuSharePoint.x, menuSharePoint.y);
      if ((await waitForShareSelection(win, SHARE_PANEL_WAIT_MS)).active) return true;
    }
    // A wrong header candidate can open an unrelated popover. Close it before
    // trying the next fallback so the next click is not swallowed.
    await sendKeyboard(win, "ESC", undefined, 250);
  }

  // Some Doubao builds label the video-card entry as “分享图片”. It is the
  // share entry for the current media card, not a page-level share action.
  const sharePoint = await waitForTextControlPoint(win, ["分享图片", "分享"], [], 1800);
  if (sharePoint) {
    await sendMouseClick(win, sharePoint.x, sharePoint.y);
    if ((await waitForShareSelection(win, SHARE_PANEL_WAIT_MS)).active) return true;
  }

  // On some Doubao builds the message toolbar is icon-only. Its action order is
  // copy, share, edit, more; use the button immediately before edit when labels
  // are absent as a final fallback after the verified header menu path.
  const shareIconPoint = await findShareIconPoint(win);
  if (shareIconPoint) {
    await sendMouseClick(win, shareIconPoint.x, shareIconPoint.y);
    if ((await waitForShareSelection(win, SHARE_PANEL_WAIT_MS)).active) return true;
  }

  return false;
}

async function waitForVideoCardSharePoint(win: BrowserWindow, timeoutMs: number) {
  const startedAt = Date.now();
  let point = await findVideoCardSharePoint(win);
  while (!point && Date.now() - startedAt < timeoutMs) {
    await wait(180);
    point = await findVideoCardSharePoint(win);
  }
  return point;
}

async function findVideoCardSharePoint(win: BrowserWindow) {
  return runPageScript<{ x: number; y: number } | null>(win, `
    (() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 4 && rect.height > 4
          && style.visibility !== "hidden" && style.display !== "none";
      };
      const textOf = (el) => [
        el.innerText,
        el.textContent,
        el.getAttribute("aria-label"),
        el.getAttribute("title")
      ].filter(Boolean).join(" ").replace(/\\s+/g, " ").trim();
      const media = Array.from(document.querySelectorAll("video, img"))
        .filter(visible)
        .map((el) => {
          const rect = el.getBoundingClientRect();
          const source = [
            el.currentSrc,
            el.src,
            el.getAttribute("src"),
            el.getAttribute("data-src"),
            el.getAttribute("data-video-url"),
            el.getAttribute("data-download-url")
          ].filter(Boolean).join(" ");
          return { el, rect, source };
        })
        .filter((item) => /video[_-]|video.*watermark|video_dsz|tplv[^ ]*video/i.test(item.source))
        .sort((a, b) => b.rect.bottom - a.rect.bottom)[0];
      if (!media) return null;

      let ancestor = media.el.parentElement;
      for (let level = 0; ancestor && level < 9; level += 1, ancestor = ancestor.parentElement) {
        const controls = Array.from(ancestor.querySelectorAll('button, [role="button"], [tabindex], [aria-label], [title]'))
          .filter(visible)
          .map((el) => {
            const rect = el.getBoundingClientRect();
            return { el, rect, text: textOf(el) };
          })
          .filter((item) => item.rect.width <= 240 && item.rect.height <= 100
            && item.rect.bottom >= media.rect.top - 100
            && item.rect.top <= media.rect.bottom + 180);
        const labeled = controls
          .filter((item) => /分享/.test(item.text) && !/下载|电脑版/.test(item.text))
          .sort((a, b) => Number(/分享图片|分享/.test(b.text)) - Number(/分享图片|分享/.test(a.text)));
        if (labeled[0]) {
          const rect = labeled[0].rect;
          return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
        }

        const iconControls = controls
          .filter((item) => !item.text && item.rect.width <= 64 && item.rect.height <= 64)
          .sort((a, b) => a.rect.left - b.rect.left);
        const unique = [];
        for (const item of iconControls) {
          if (!unique.some((existing) => Math.abs(existing.rect.left - item.rect.left) < 8)) unique.push(item);
        }
        if (unique.length >= 3) {
          const target = unique[unique.length - 3].rect;
          return { x: Math.round(target.left + target.width / 2), y: Math.round(target.top + target.height / 2) };
        }
      }
      return null;
    })()
  `);
}

async function findTextControlPoint(win: BrowserWindow, keywords: string[], excluded: string[] = []) {
  return runPageScript<{ x: number; y: number; debug: string } | null>(win, `
    (() => {
      const keywords = ${JSON.stringify(keywords)};
      const excluded = ${JSON.stringify(excluded)};
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 4 && rect.height > 4 && style.visibility !== "hidden" && style.display !== "none";
      };
      const textOf = (el) => [
        el.innerText,
        el.textContent,
        el.getAttribute("aria-label"),
        el.getAttribute("title")
      ].filter(Boolean).join(" ").replace(/\\s+/g, " ").trim();
      const nodes = Array.from(document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], a, label, [tabindex], [aria-label], [title], div, span'))
        .filter(visible)
        .map((el) => {
          const rect = el.getBoundingClientRect();
          const text = textOf(el);
          const exact = keywords.some((word) => text === word);
          const contains = keywords.some((word) => text.includes(word));
          const blocked = excluded.some((word) => text.includes(word));
          const enabled = !el.disabled && el.getAttribute("aria-disabled") !== "true";
          return { el, rect, text, exact, contains, blocked, enabled };
        })
        .filter((item) => item.contains
          && !item.blocked
          && item.rect.width <= 480
          && item.rect.height <= 140)
        .sort((a, b) => Number(b.enabled) - Number(a.enabled)
          || Number(b.exact) - Number(a.exact)
          || b.rect.bottom - a.rect.bottom);
      const target = nodes[0];
      if (!target) return null;
      return {
        x: Math.round(target.rect.left + target.rect.width / 2),
        y: Math.round(target.rect.top + target.rect.height / 2),
        debug: target.text
      };
    })()
  `);
}

/**
 * 只在菜单项（role=menuitem）里按文案找点。豆包头部“更多”菜单是一棵多级菜单，
 * 一级的“复制”需要先 hover 才会展开“复制分享链接 / 复制会话 ID”子菜单；
 * 用通用文本控件查找会命中消息工具栏的“复制”按钮，必须限定在菜单项内。
 */
async function findMenuItemPoint(win: BrowserWindow, keywords: string[], excluded: string[] = []) {
  return runPageScript<{ x: number; y: number } | null>(win, `
    (() => {
      const keywords = ${JSON.stringify(keywords)};
      const excluded = ${JSON.stringify(excluded)};
      const textOf = (el) => [el.innerText, el.textContent, el.getAttribute("aria-label"), el.getAttribute("title")]
        .filter(Boolean).join(" ").replace(/\\s+/g, " ").trim();
      const items = Array.from(document.querySelectorAll('[role="menuitem"]'))
        .filter((el) => {
          const rect = el.getBoundingClientRect();
          if (rect.width < 4 || rect.height < 4) return false;
          const text = textOf(el);
          return keywords.some((k) => text.includes(k))
            && !excluded.some((k) => text.includes(k));
        })
        .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
      const target = items[0];
      if (!target) return null;
      const rect = target.getBoundingClientRect();
      return {
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2)
      };
    })()
  `);
}

async function waitForMenuItemPoint(
  win: BrowserWindow,
  keywords: string[],
  excluded: string[] = [],
  timeoutMs = 1800
) {
  const startedAt = Date.now();
  let point = await findMenuItemPoint(win, keywords, excluded);
  while (!point && Date.now() - startedAt < timeoutMs) {
    await wait(150);
    point = await findMenuItemPoint(win, keywords, excluded);
  }
  return point;
}

async function findOverflowMenuPoint(win: BrowserWindow) {
  return runPageScript<{ x: number; y: number } | null>(win, `
    (() => {
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 4 && rect.height > 4 && style.visibility !== "hidden" && style.display !== "none";
      };
      const textOf = (el) => [el.innerText, el.textContent, el.getAttribute("aria-label"), el.getAttribute("title")]
        .filter(Boolean).join(" ").replace(/\\s+/g, " ").trim();
      const allNodes = Array.from(document.querySelectorAll('button, [role="button"], [tabindex], [aria-label], [title]'))
        .filter(visible)
        .map((el) => {
          const rect = el.getBoundingClientRect();
          return { rect, text: textOf(el) };
        });
      const headerNodes = allNodes.filter((item) => {
        const centerX = item.rect.left + item.rect.width / 2;
        const centerY = item.rect.top + item.rect.height / 2;
        return centerY >= 0
          && centerY <= 120
          && centerX >= window.innerWidth * 0.65
          && item.rect.width <= 180
          && item.rect.height <= 80;
      });
      const labeledNodes = headerNodes
        .filter((item) => /更多|操作|^\\.{3}$|^…$|^⋯$/.test(item.text)
          && !/下载电脑版|播报|朗读|静音/.test(item.text)
          && item.rect.width <= 80
          && item.rect.height <= 80)
        .sort((a, b) => b.rect.right - a.rect.right || a.rect.top - b.rect.top);
      const downloadNode = headerNodes
        .filter((item) => /下载电脑版/.test(item.text))
        .sort((a, b) => a.rect.width - b.rect.width)[0];
      const smallHeaderNodes = headerNodes
        .filter((item) => !/下载电脑版|播报|朗读|静音/.test(item.text)
          && item.rect.width <= 80
          && item.rect.height <= 80);
      const adjacentToDownload = downloadNode
        ? smallHeaderNodes
          .filter((item) => item.rect.right <= downloadNode.rect.left + 12
            && item.rect.right >= downloadNode.rect.left - 120
            && Math.abs((item.rect.top + item.rect.height / 2)
              - (downloadNode.rect.top + downloadNode.rect.height / 2)) <= 26)
          .sort((a, b) => {
            const distanceA = downloadNode.rect.left - a.rect.right;
            const distanceB = downloadNode.rect.left - b.rect.right;
            return distanceA - distanceB;
          })
        : [];
      const target = labeledNodes[0]
        || adjacentToDownload[0]
        || smallHeaderNodes.sort((a, b) => b.rect.right - a.rect.right)[0];
      return target ? {
        x: Math.round(target.rect.left + target.rect.width / 2),
        y: Math.round(target.rect.top + target.rect.height / 2)
      } : null;
    })()
  `);
}

/**
 * 等待会话地址从 /chat/local_... 草稿转正的时长。长提示词 + 多参考图时豆包建立
 * 正式会话明显更慢（真机曾在草稿状态停留超过 8 秒），这里按慢场景放宽。
 */
const SUBMITTED_CONVERSATION_URL_TIMEOUT_MS = 25000;

/**
 * 等待本次提交落到（或新建出）的正式会话地址。
 * 提示词真正发送成功后，豆包会把 /chat/local_... 本地草稿地址切换为服务端正式会话地址。
 * 但若打开账号时正停在前一次任务的旧会话上（失败任务残留的常见状态），初始地址就已经是
 * 正式会话，不能立刻认定它就是本次会话——本次提交很可能另行创建了新会话。
 * 因此要等地址稳定一小段时间，并在地址变化时采用变化后的新地址。
 *
 * 超时也不会被当成提交失败：调用方改用页面证据（提示词是否已进入聊天区）判定。
 */
async function waitForSubmittedConversationUrl(
  win: BrowserWindow,
  timeoutMs = SUBMITTED_CONVERSATION_URL_TIMEOUT_MS
) {
  let conversationUrl = extractDoubaoConversationUrl(win.webContents.getURL());
  let stableSince = Date.now();
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    await wait(200);
    const currentUrl = extractDoubaoConversationUrl(win.webContents.getURL());
    if (currentUrl && currentUrl !== conversationUrl) {
      // 草稿转正、或本次提交另建了新会话：一律以变化后的新地址为准。
      conversationUrl = currentUrl;
      stableSince = Date.now();
      continue;
    }
    if (conversationUrl
      && !isLocalDraftDoubaoConversationUrl(conversationUrl)
      && Date.now() - stableSince >= 1000) {
      break;
    }
  }
  // 若等待超时后仍是草稿地址，说明本次任务没有真正创建豆包会话，
  // 此时不能把草稿地址当作正式会话返回，返回 null 交由上层判定失败。
  if (!conversationUrl || isLocalDraftDoubaoConversationUrl(conversationUrl)) {
    return null;
  }
  return conversationUrl;
}

async function findShareIconPoint(win: BrowserWindow) {
  const overflowPoint = await findOverflowMenuPoint(win);
  if (!overflowPoint) return null;

  return runPageScript<{ x: number; y: number } | null>(win, `
    (() => {
      const anchor = ${JSON.stringify(overflowPoint)};
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 4 && rect.height > 4 && style.visibility !== "hidden" && style.display !== "none";
      };
      const nodes = Array.from(document.querySelectorAll('button, [role="button"], [tabindex], [aria-label], [title]'))
        .filter(visible)
        .map((el) => {
          const rect = el.getBoundingClientRect();
          return {
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
            width: rect.width,
            height: rect.height
          };
        })
        .filter((item) => item.width <= 64
          && item.height <= 64
          && Math.abs(item.y - anchor.y) <= 26
          && item.x <= anchor.x + 12
          && item.x >= anchor.x - 170)
        .sort((a, b) => a.x - b.x);

      const unique = [];
      for (const item of nodes) {
        if (!unique.some((existing) => Math.abs(existing.x - item.x) < 8)) unique.push(item);
      }

      const target = unique.length >= 3 ? unique[unique.length - 3] : null;
      return target ? { x: Math.round(target.x), y: Math.round(target.y) } : null;
    })()
  `);
}

async function clickByKeywords(win: BrowserWindow, keywords: string[]): Promise<boolean> {
  // 可信原生点击优先：取命中元素中心做贝塞尔移动 + 鼠标按下/抬起，
  // 比页面内 el.click()（isTrusted=false 合成点击）更难被风控识别。
  const point = await findKeywordPoint(win, keywords);
  if (point) {
    await sendMouseClick(win, point.x, point.y);
    return true;
  }
  // 坐标拿不到（如控件被父容器盖住）时才回退到页面内合成点击。
  return runPageScript<boolean>(win, `
    (() => {
      const keywords = ${JSON.stringify(keywords.map((item) => item.toLowerCase()))};
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 4 && rect.height > 4 && style.visibility !== "hidden" && style.display !== "none";
      };
      const textOf = (el) => [
        el.innerText,
        el.textContent,
        el.getAttribute("aria-label"),
        el.getAttribute("title"),
        el.getAttribute("placeholder")
      ].filter(Boolean).join(" ").trim();
      const nodes = Array.from(document.querySelectorAll('button, [role="button"], a, label, div[tabindex], span[tabindex]'))
        .filter((el) => visible(el));
      const scored = nodes
        .map((el) => {
          const text = textOf(el).toLowerCase();
          const score = keywords.reduce((sum, keyword) => sum + (text.includes(keyword) ? 1 : 0), 0);
          const tagScore = el.tagName === "BUTTON" ? 3 : el.getAttribute("role") === "button" ? 2 : 1;
          return { el, text, score, tagScore };
        })
        .filter((item) => item.score > 0)
        .sort((a, b) => b.score - a.score || b.tagScore - a.tagScore);
      const target = scored[0]?.el;
      if (!target) return false;
      target.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      target.click();
      return true;
    })()
  `);
}

/** 按稳定结构属性点击可见控件；找不到或不可见时返回 false，交给调用方回退。 */
async function clickBySelector(win: BrowserWindow, selector: string): Promise<boolean> {
  // 可信原生点击优先；坐标拿不到时才回退到页面内合成点击。
  const point = await findElementCenter(win, selector);
  if (point) {
    await sendMouseClick(win, point.x, point.y);
    return true;
  }
  return runPageScript<boolean>(win, `
    (() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      if (rect.width < 4 || rect.height < 4) return false;
      if (style.visibility === "hidden" || style.display === "none") return false;
      el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      el.click();
      return true;
    })()
  `);
}

/** 只读探针：页面上是否存在文本命中任一关键词的可见控件。用于就绪门禁，不产生副作用。 */
async function hasVisibleKeyword(win: BrowserWindow, keywords: string[]): Promise<boolean> {
  return runPageScript<boolean>(win, `
    (() => {
      const keywords = ${JSON.stringify(keywords.map((item) => item.toLowerCase()))};
      const visible = (el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return rect.width > 4 && rect.height > 4 && style.visibility !== "hidden" && style.display !== "none";
      };
      const textOf = (el) => [
        el.innerText,
        el.textContent,
        el.getAttribute("aria-label"),
        el.getAttribute("title"),
        el.getAttribute("placeholder")
      ].filter(Boolean).join(" ").trim();
      return Array.from(document.querySelectorAll('button, [role="button"], a, label, div[tabindex], span[tabindex]'))
        .filter((el) => visible(el))
        .some((el) => {
          const text = textOf(el).toLowerCase();
          return keywords.some((keyword) => text.includes(keyword));
        });
    })()
  `);
}

async function downloadCleanVideoIfNeeded(settings: AppSettings, requestId: string, cleanVideoUrl: string) {
  if (!settings.outputDir.trim()) return null;
  await fs.mkdir(settings.outputDir, { recursive: true });
  const response = await fetch(cleanVideoUrl);
  if (!response.ok) {
    throw new Error(`下载去水印视频失败：HTTP ${response.status}`);
  }

  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (!contentType.startsWith("video/") && !contentType.includes("application/octet-stream")) {
    throw new Error(`下载结果不是视频文件：Content-Type ${contentType || "unknown"}`);
  }

  const outputPath = path.join(settings.outputDir, `${requestId}.mp4`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) {
    throw new Error("下载到的去水印 MP4 文件为空");
  }
  await fs.writeFile(outputPath, bytes);
  return outputPath;
}

function postCallback(request: ApiRequest) {
  if (!request.callbackUrl) return;

  const previous = callbackQueues.get(request.requestId) || Promise.resolve();
  const current = previous
    .catch(() => undefined)
    .then(async () => {
      await fetch(request.callbackUrl!, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(toPublicApiRequest(request)),
        signal: AbortSignal.timeout(CALLBACK_TIMEOUT_MS)
      }).catch(() => undefined);
    });
  callbackQueues.set(request.requestId, current);
  void current.then(() => {
    if (callbackQueues.get(request.requestId) === current) callbackQueues.delete(request.requestId);
  });
}

async function runPageScript<T>(win: BrowserWindow, script: string) {
  // 注意：不能用 `(async () => { return await (${script}); })()` 这类表达式包装脚本！
  // 注入脚本（如拼接 COMPOSER_EDITOR_PROBE 后的）展开是多条语句（const 声明 + IIFE），
  // 括号内只允许单个表达式，会导致整个包装脚本语法错误——executeJavaScript 无法编译、
  // 直接 reject「Script failed to execute」，且包装内部的 catch 根本不执行，丢失所有诊断信息。
  // （doubao-5957ca99e28e47d3：填写提示词后 0.8 秒即失败的根因。）
  const preview = script.replace(/\s+/g, " ").trim().slice(0, 140);
  let lastDetail = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await win.webContents.executeJavaScript(script, true) as Promise<T>;
    } catch (error) {
      lastDetail = error instanceof Error ? error.message : String(error);
      // 页面提交/会话切换（SPA 导航）期间 executeJavaScript 会以笼统文案 reject，
      // 属于瞬态失败：稍候重试吸收掉（doubao-c6d8113a12c047f9）。
      if (!/Script failed to execute/i.test(lastDetail) || attempt === 2) break;
      await wait(500);
    }
  }
  throw new Error(`页面脚本执行失败 [${preview}]：${lastDetail}`);
}

async function getPageText(win: BrowserWindow) {
  return runPageScript<string>(win, `(document.body?.innerText || "").replace(/\\s+/g, " ").trim()`);
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : "执行器未知错误";
}

function operationAction(message: string, status?: ApiRequestStatus) {
  if (status === "success") return "任务完成";
  if (status === "failed") return "任务失败";
  if (message.includes("上传参考图")) return "上传参考图";
  if (message.includes("填写提示词")) return "填写提示词";
  // 这些文案里的站点名（豆包 / Dola）由账号所属站点决定，因此只匹配动作部分。
  if (message.includes("切换") && message.includes("视频生成模式")) return "切换视频生成模式";
  if (message.includes("正在提交") || message.includes("已提交")) return "提交视频任务";
  if (message.includes("复制分享")) return "复制分享地址";
  if (message.includes("去水印")) return "去水印解析";
  if (message.includes("等待视频") || message.includes("定位")) return "等待视频结果";
  return "任务进度";
}

function formatElapsed(milliseconds: number) {
  const seconds = Math.max(1, Math.ceil(milliseconds / 1000));
  return `${seconds} 秒`;
}

function formatWatermarkResolution(input: { elapsedMs: number; retryCount: number }) {
  return `耗时 ${formatElapsed(input.elapsedMs)}，第 ${input.retryCount + 1} 次解析`;
}

function wait(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}
