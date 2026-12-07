/**
 * OpenAI 兼容图片生成接口的比例解析。
 *
 * `size` 保持 OpenAI 风格的 WIDTHxHEIGHT / auto 语义，再映射到 Gemini 支持的比例；
 * `aspect_ratio` 是本项目的扩展字段，用于明确指定五种比例，避免最近比例映射产生歧义。
 */

import type { ImageAspectRatio } from "./types.js";

export const VALID_IMAGE_ASPECT_RATIOS: readonly ImageAspectRatio[] = ["1:1", "9:16", "3:4", "4:3", "16:9"];

const IMAGE_ASPECT_RATIO_VALUES = VALID_IMAGE_ASPECT_RATIOS.map((ratio) => {
  const [width, height] = ratio.split(":").map(Number);
  return { ratio, value: width / height };
});

export type ImageAspectRatioInputResult =
  | { ok: true; aspectRatio: ImageAspectRatio | null }
  | { ok: false; error: string };

function optionalString(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") return "";
  return value.trim() || null;
}

/** 保留 OpenAI 标准横竖屏尺寸的既有映射，避免 3:2 / 2:3 被最近比例算法归到 4:3 / 3:4。 */
const OPENAI_STANDARD_SIZE_RATIOS = new Map<string, ImageAspectRatio>([
  ["1024x1024", "1:1"],
  ["1536x1024", "16:9"],
  ["1024x1536", "9:16"]
]);

/** 将像素尺寸映射为 Gemini 比例，保留 3:4 / 4:3 等真实宽高比信息。 */
function sizeToImageAspectRatio(size: string): ImageAspectRatio | null | undefined {
  if (!size) return null;
  if (size.toLowerCase() === "auto") return null;

  const match = size.toLowerCase().match(/^(\d+)x(\d+)$/);
  if (!match) return undefined;
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    return undefined;
  }

  const standard = OPENAI_STANDARD_SIZE_RATIOS.get(`${width}x${height}`);
  if (standard) return standard;

  const value = width / height;
  return IMAGE_ASPECT_RATIO_VALUES.reduce((closest, candidate) =>
    Math.abs(Math.log(value / candidate.value)) < Math.abs(Math.log(value / closest.value))
      ? candidate
      : closest
  ).ratio;
}

export function normalizeImageAspectRatioInput(input: {
  size?: unknown;
  aspect_ratio?: unknown;
}): ImageAspectRatioInputResult {
  const size = optionalString(input.size);
  const explicit = optionalString(input.aspect_ratio);
  if (size === "" || explicit === "") {
    return { ok: false, error: "size and aspect_ratio must be strings" };
  }

  let aspectRatio: ImageAspectRatio | null = null;
  if (size) {
    const mapped = sizeToImageAspectRatio(size);
    if (mapped === undefined) {
      return { ok: false, error: "size must be in WxH format (e.g. 1024x1024) or auto" };
    }
    aspectRatio = mapped;
  }

  if (explicit) {
    if (!VALID_IMAGE_ASPECT_RATIOS.includes(explicit as ImageAspectRatio)) {
      return { ok: false, error: "aspect_ratio must be one of 1:1, 3:4, 4:3, 9:16, 16:9" };
    }
    if (aspectRatio && aspectRatio !== explicit) {
      return { ok: false, error: `aspect_ratio conflicts with size (size maps to ${aspectRatio})` };
    }
    aspectRatio = explicit as ImageAspectRatio;
  }

  return { ok: true, aspectRatio };
}
