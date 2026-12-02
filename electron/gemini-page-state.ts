/**
 * Gemini 图片生成页面的结构化判定纯函数。
 *
 * 不依赖 Electron、DOM 或数据库，便于单测。
 */

export type GeminiFailureCode =
  | "login_required"
  | "quota_exhausted"
  | "content_rejected"
  | "generation_failed"
  | "submission_failed"
  | "unknown";

const LOGIN_REQUIRED_PATTERNS = [
  /Sign in to Gemini/,
  /请先登录/,
  /登录 Google 账号/,
  /choose an account/i,
  /使用 Google 账号登录/
];

const QUOTA_EXHAUSTED_PATTERNS = [
  /已达(?:到)?(?:免费|每日)?上限/,
  /daily (?:free )?limit/i,
  /usage limit/i,
  /升级到 Gemini Advanced/i,
  /upgrade to Gemini Advanced/i,
  /quota/i
];

const CONTENT_REJECTED_PATTERNS = [
  /无法生成(?:这张|该)?图片/,
  /内容(?:政策|安全)/,
  /policy/i,
  /can'?t (?:create|generate) that/i,
  /refused/i,
  /safety/i
];

const GENERATION_FAILED_PATTERNS = [
  /图片生成失败/,
  /未能生成图片/,
  /something went wrong/i,
  /生成出错/,
  /error generating/i
];

function matchesAny(text: string, patterns: RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

export function classifyGeminiFailure(message: string | null | undefined): GeminiFailureCode {
  const text = (message || "").replace(/\s+/g, " ").trim();
  if (!text) return "unknown";

  if (matchesAny(text, LOGIN_REQUIRED_PATTERNS)) return "login_required";
  if (matchesAny(text, QUOTA_EXHAUSTED_PATTERNS)) return "quota_exhausted";
  if (matchesAny(text, CONTENT_REJECTED_PATTERNS)) return "content_rejected";
  if (matchesAny(text, GENERATION_FAILED_PATTERNS)) return "generation_failed";
  return "unknown";
}

const REFUND_CODES: ReadonlySet<GeminiFailureCode> = new Set<GeminiFailureCode>([
  "login_required",
  "content_rejected",
  "submission_failed"
]);

export function shouldRefundGeminiQuota(code: GeminiFailureCode): boolean {
  return REFUND_CODES.has(code);
}

/**
 * 从当前页面图片 URL 集合里挑出“本次生成新增”的图片地址。
 *
 * 只接受 http(s) 地址，且不是已知站点自身地址（头像/图标/logo），
 * 并排除基线里已经存在的历史图片。
 */
export function pickNewImageUrls(currentUrls: readonly string[], baselineUrls: readonly string[]): string[] {
  const baseline = new Set(baselineUrls);
  const seen = new Set<string>();
  const result: string[] = [];

  for (const url of currentUrls) {
    if (!url || !/^(https?|blob|data):/i.test(url)) continue;
    if (baseline.has(url) || seen.has(url)) continue;

    seen.add(url);
    result.push(url);
  }

  return result;
}
