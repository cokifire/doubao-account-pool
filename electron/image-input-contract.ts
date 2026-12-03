/**
 * Gemini 图片生成的比例白名单。
 *
 * 图片生成现在走 OpenAI 兼容接口 POST /v1/images/generations，`size` 参数在 main.ts
 * 里映射为画面比例；这里只保留数据库层校验 `image_requests.aspect_ratio` 列所用的白名单。
 */

import type { ImageAspectRatio } from "./types.js";

export const VALID_IMAGE_ASPECT_RATIOS: readonly ImageAspectRatio[] = ["1:1", "9:16", "3:4", "4:3", "16:9"];
