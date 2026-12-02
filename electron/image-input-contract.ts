/**
 * 对外图片生成接口（POST /api/generate-image）的入参契约。
 *
 * 纯函数模块：不依赖 Electron 运行时，便于单测。
 *
 * 与视频接口保持一致的白名单思路：multipart 与 JSON 都会把字段变成字符串，
 * 脏值不能流进队列。Gemini 目前只有一个稳定模型标识 `gemini_image`。
 */

import type { ImageAspectRatio, ImageModel } from "./types.js";
import { normalizeCallbackUrl, normalizeReferenceImagePaths } from "./input-contract.js";

export const VALID_IMAGE_MODELS: readonly ImageModel[] = ["gemini_image"];
export const VALID_IMAGE_ASPECT_RATIOS: readonly ImageAspectRatio[] = ["1:1", "9:16", "3:4", "4:3", "16:9"];
export const MAX_IMAGE_PROMPT_LENGTH = 4000;
export const MAX_IMAGE_SOURCE_LENGTH = 64;
export const FALLBACK_IMAGE_MODEL: ImageModel = "gemini_image";

export interface NormalizedImageGenerateInput {
  model: ImageModel;
  prompt: string;
  referenceImagePaths: string[];
  callbackUrl: string | null;
  source: string;
  aspectRatio: ImageAspectRatio | null;
}

export type ImageGenerateInputResult =
  | { ok: true; value: NormalizedImageGenerateInput }
  | { ok: false; error: string };

export interface ImageGenerateInputDefaults {
  maxReferenceImages: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function normalizeImageGenerateInput(
  raw: unknown,
  defaults: ImageGenerateInputDefaults
): ImageGenerateInputResult {
  if (!isPlainObject(raw)) return { ok: false, error: "request body must be an object" };

  const prompt = asString(raw.prompt).trim();
  if (!prompt) return { ok: false, error: "prompt is required" };
  if (prompt.length > MAX_IMAGE_PROMPT_LENGTH) {
    return { ok: false, error: `prompt is too long (max ${MAX_IMAGE_PROMPT_LENGTH} characters)` };
  }

  const rawModel = asString(raw.model).trim();
  if (rawModel && !VALID_IMAGE_MODELS.includes(rawModel as ImageModel)) {
    return { ok: false, error: "unsupported model" };
  }
  const model: ImageModel = rawModel ? (rawModel as ImageModel) : FALLBACK_IMAGE_MODEL;

  const rawAspectRatio = asString(raw.aspectRatio).trim();
  if (rawAspectRatio && !(VALID_IMAGE_ASPECT_RATIOS as readonly string[]).includes(rawAspectRatio)) {
    return { ok: false, error: "unsupported aspectRatio" };
  }
  const aspectRatio: ImageAspectRatio | null = rawAspectRatio
    ? (rawAspectRatio as ImageAspectRatio)
    : null;

  const callback = normalizeCallbackUrl(raw.callbackUrl);
  if ("error" in callback) return { ok: false, error: callback.error };

  const referenceImagePaths = normalizeReferenceImagePaths(raw.referenceImagePaths);
  if (referenceImagePaths === null) {
    return { ok: false, error: "referenceImagePaths must be an array or comma separated string" };
  }
  if (referenceImagePaths.length > defaults.maxReferenceImages) {
    return { ok: false, error: `参考图数量超出限制，最多 ${defaults.maxReferenceImages} 张` };
  }

  return {
    ok: true,
    value: {
      model,
      prompt,
      referenceImagePaths,
      callbackUrl: callback.value,
      source: asString(raw.source).trim().slice(0, MAX_IMAGE_SOURCE_LENGTH),
      aspectRatio
    }
  };
}
