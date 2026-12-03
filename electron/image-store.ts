/**
 * 图片字节的内存存储。
 *
 * 图片生成结果以字节形式保存在主进程内存中，通过本地 HTTP 端点以 URL 提供，
 * 不写入磁盘。适合「OpenAI 兼容图片接口返回 url」的用法；进程重启后缓存即失效。
 */

export interface StoredImage {
  bytes: Buffer;
  contentType: string;
}

const store = new Map<string, StoredImage>();

export function putImage(id: string, bytes: Buffer, contentType: string): void {
  store.set(id, { bytes, contentType });
}

export function getImage(id: string): StoredImage | undefined {
  return store.get(id);
}

export function deleteImage(id: string): void {
  store.delete(id);
}
