export type LoginStatus = "unknown" | "logged_in" | "logged_out";
export type AccountRuntimeStatus = "idle" | "busy" | "error" | "login_required";
/** 账号所属站点：豆包（国内版）、Dola（海外版）或 Gemini（图片生成）。 */
export type AccountAppType = "doubao" | "dola" | "gemini";
export type DoubaoModel = "seedance_2_0_mini" | "seedance_2_0_fast";
/** Gemini 图片生成模型：对外暴露稳定标识，页面侧使用当前默认图片模型。 */
export type ImageModel = "gemini_image";
/** Gemini 图片生成支持的画面比例。 */
export type ImageAspectRatio = "1:1" | "9:16" | "3:4" | "4:3" | "16:9";
export type VideoDuration =
  | "4s" | "5s" | "6s" | "7s" | "8s" | "9s" | "10s" | "11s" | "12s" | "13s" | "14s" | "15s";
export type VideoAspectRatio = "1:1" | "3:4" | "4:3" | "9:16" | "16:9" | "21:9";
export type ApiRequestStatus = "accepted" | "running" | "success" | "failed" | "stopped";
export type OperationLogStatus = "info" | "success" | "failed";

export interface Account {
  id: number;
  appType: AccountAppType;
  name: string;
  partition: string;
  remark: string;
  enabled: boolean;
  loginStatus: LoginStatus;
  currentStatus: AccountRuntimeStatus;
  dailyQuotaLimit: number;
  quotaRemaining: number;
  quotaUsedToday: number;
  lastQuotaResetDate: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
  userAgent: string;
  hardwareConcurrency: number;
  deviceMemory: number;
  platform: string;
}

export interface AccountCreateInput {
  remark?: string;
  appType?: AccountAppType;
}

/** 从系统浏览器导入 Cookie 的结果（用于「系统浏览器登录 + Cookie 回灌」）。 */
export interface CookieImportResult {
  /** 成功写入隔离分区的条数。 */
  imported: number;
  /** 解析或写入失败的条数。 */
  failed: number;
  /** 写入的 cookie 涉及的域名（去重）。 */
  domains: string[];
  /** 回灌后重新检测出的登录状态。 */
  loginStatus: LoginStatus;
  /** 回读分区后发现的登录凭证 Cookie 名（sessionid 等）；为空说明登录凭证没落地。 */
  sessionCookieNames: string[];
}

export interface AccountUpdateInput {
  id: number;
  enabled?: boolean;
  remark?: string;
  loginStatus?: LoginStatus;
  currentStatus?: AccountRuntimeStatus;
  dailyQuotaLimit?: number;
  quotaRemaining?: number;
  quotaUsedToday?: number;
}

export interface AppSettings {
  apiServiceEnabled: boolean;
  apiPort: number;
  apiKey: string;
  executorEnabled: boolean;
  showExecutorWindow: boolean;
  autoCloseExecutorWindow: boolean;
  /** 拟人化输入：分段打字节奏、贝塞尔鼠标轨迹、随机抖动延时。 */
  humanizationEnabled: boolean;
  /** 激进指纹补全：webdriver/plugins/chrome/WebGL/canvas/audio/语言时区。 */
  aggressiveFingerprint: boolean;
  doubaoChatUrl: string;
  dolaChatUrl: string;
  geminiChatUrl: string;
  /** Gemini 账号访问使用的全局代理；仅作用于 Gemini 分区。 */
  geminiProxyUrl: string;
  /** Gemini 图片任务单次额度消耗。 */
  imageCost: number;
  defaultModel: DoubaoModel;
  dailyQuotaLimit: number;
  miniCost: number;
  fastCost: number;
  dailyResetTime: string;
  generationTimeoutSeconds: number;
  maxConcurrentAccounts: number;
  retryCount: number;
  autoRemoveWatermark: boolean;
  /** 使用本地 scripts/nowatermark_downloader.py 解析，而非远程去水印接口。 */
  localWatermarkEnabled: boolean;
  watermarkApiUrl: string;
  watermarkApiToken: string;
  outputDir: string;
}

export type AppSettingsUpdateInput = Partial<AppSettings>;

export interface ApiRequest {
  id: number;
  requestId: string;
  source: string;
  model: DoubaoModel;
  accountId: number | null;
  accountName: string | null;
  accountPartition: string | null;
  status: ApiRequestStatus;
  message: string;
  prompt: string;
  referenceImagePath: string | null;
  referenceImagePaths: string[];
  removeWatermark: boolean;
  callbackUrl: string | null;
  /** 请求的视频时长；null 表示未指定，沿用豆包默认。 */
  duration: VideoDuration | null;
  /** 请求的视频比例；null 表示未指定，沿用豆包默认。 */
  aspectRatio: VideoAspectRatio | null;
  doubaoThreadUrl: string | null;
  rawVideoUrl: string | null;
  cleanVideoUrl: string | null;
  outputVideoPath: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface ApiRequestCreateInput {
  requestId: string;
  source?: string;
  model: DoubaoModel;
  accountId?: number | null;
  status: ApiRequestStatus;
  message?: string;
  prompt: string;
  referenceImagePath?: string | null;
  referenceImagePaths?: string[];
  removeWatermark?: boolean;
  callbackUrl?: string | null;
  duration?: VideoDuration | null;
  aspectRatio?: VideoAspectRatio | null;
}

export interface ApiRequestUpdateInput {
  requestId: string;
  status?: ApiRequestStatus;
  message?: string;
  doubaoThreadUrl?: string | null;
  rawVideoUrl?: string | null;
  cleanVideoUrl?: string | null;
  outputVideoPath?: string | null;
}

export interface ImageRequest {
  id: number;
  requestId: string;
  source: string;
  model: ImageModel;
  accountId: number | null;
  accountName: string | null;
  accountPartition: string | null;
  status: ApiRequestStatus;
  message: string;
  prompt: string;
  referenceImagePaths: string[];
  callbackUrl: string | null;
  /** 请求的图片比例；null 表示未指定，沿用 Gemini 默认。 */
  aspectRatio: ImageAspectRatio | null;
  /** 已保存到本地的图片绝对路径。 */
  outputImagePaths: string[];
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface ImageRequestCreateInput {
  requestId: string;
  source?: string;
  model: ImageModel;
  accountId?: number | null;
  status: ApiRequestStatus;
  message?: string;
  prompt: string;
  referenceImagePaths?: string[];
  callbackUrl?: string | null;
  aspectRatio?: ImageAspectRatio | null;
}

export interface ImageRequestUpdateInput {
  requestId: string;
  status?: ApiRequestStatus;
  message?: string;
  outputImagePaths?: string[];
}

export interface GenerateImageRequestBody {
  model?: ImageModel;
  prompt: string;
  referenceImagePath?: string | null;
  referenceImagePaths?: string[];
  referenceImageUrl?: string | null;
  callbackUrl?: string | null;
  source?: string;
  /** 图片比例，如 "16:9"；不传则沿用 Gemini 默认。 */
  aspectRatio?: unknown;
}

export interface OperationLog {
  id: number;
  requestId: string | null;
  accountId: number | null;
  accountName: string | null;
  accountPartition: string | null;
  action: string;
  status: OperationLogStatus;
  message: string;
  targetUrl: string | null;
  createdAt: string;
}

export interface OperationLogCreateInput {
  requestId?: string | null;
  accountId?: number | null;
  action: string;
  status?: OperationLogStatus;
  message: string;
  targetUrl?: string | null;
}

export interface ApiServerStatus {
  version: string;
  enabled: boolean;
  running: boolean;
  port: number;
  url: string | null;
  message: string;
}

export interface GenerateRequestBody {
  model?: DoubaoModel;
  prompt: string;
  referenceImagePath?: string | null;
  referenceImagePaths?: string[];
  referenceImageUrl?: string | null;
  removeWatermark?: boolean;
  callbackUrl?: string | null;
  source?: string;
  /** 视频时长，如 "10s"；不传则沿用豆包默认。 */
  duration?: unknown;
  /** 视频比例，如 "16:9"；不传则沿用豆包默认。 */
  aspectRatio?: unknown;
}
