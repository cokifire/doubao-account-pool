/**
 * Gemini 页面控件定位常量。
 *
 * Gemini 前端的类名会频繁漂移，优先使用稳定 role / aria / testid，禁用
 * 易失效的 CSS 类名。改版时优先改这里，而不是散落在执行脚本里。
 */

/** 输入框候选：Gemini 使用 contenteditable 聊天输入框。 */
export const GEMINI_COMPOSER_SELECTOR = 'textarea, [contenteditable], [role="textbox"], input[type="text"]';

/** 发送按钮：按可访问名称命中（覆盖英文/简繁中文，避免依赖 CSS 属性选择器的 i 标志）。 */
export const GEMINI_SEND_SELECTOR = [
  'button[aria-label*="send"]',
  'button[aria-label*="Send"]',
  'button[aria-label*="发送"]',
  'button[aria-label*="發送"]',
  'button[aria-label*="傳送"]',
  'button[aria-label*="送出"]',
  '[role="button"][aria-label*="send"]',
  '[role="button"][aria-label*="Send"]',
  '[role="button"][aria-label*="發送"]',
  '[role="button"][aria-label*="傳送"]'
].join(", ");

/** 文件上传 input：Gemini 点击附件/加号后出现。 */
export const GEMINI_FILE_INPUT_SELECTOR = 'input[type="file"]';

/** 图片专用 file input（accept 含 image，用于上传参考图）。 */
export const GEMINI_IMAGE_FILE_INPUT_SELECTOR = 'input[type="file"][accept*="image"]';

/**
 * 上传入口按钮（加号）。Gemini 界面语言可能为繁中/简中/英文，按 aria-label 命中。
 * 注意：不要匹配「新增」（Add），否则会误命中侧栏的「新增筆記本」。
 */
export const GEMINI_UPLOAD_BUTTON_SELECTOR = [
  'button[aria-label*="上傳"]',
  'button[aria-label*="上传"]',
  'button[aria-label*="Upload"]',
  'button[aria-label*="Attach"]'
].join(", ");

/** 结果区域里的图片：排除头像、图标等小图。 */
export const GEMINI_RESULT_IMAGE_SELECTOR = 'img';
