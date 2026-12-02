/**
 * Gemini 专用代理的校验与规范化。
 *
 * 纯函数模块：不依赖 Electron，便于单测。
 *
 * 支持 http://、https://、socks5:// 代理地址；只接受明确的 host:port 形式，
 * 不允许路径、查询或凭据。空字符串表示未配置，调用方应 fail-fast 而不是直连。
 */

export type ProxyValidationResult =
  | { ok: true; rules: string; scheme: string }
  | { ok: false; error: string };

const ALLOWED_PROTOCOLS = new Set(["http:", "https:", "socks5:"]);

export function validateGeminiProxyUrl(raw: string | null | undefined): ProxyValidationResult {
  const text = (raw ?? "").trim();
  if (!text) return { ok: false, error: "未配置 Gemini 代理，请在配置管理中填写代理地址" };

  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return { ok: false, error: "Gemini 代理地址不是合法 URL" };
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    return { ok: false, error: "Gemini 代理仅支持 http://、https:// 或 socks5:// 协议" };
  }
  if (!parsed.hostname) {
    return { ok: false, error: "Gemini 代理地址缺少主机名" };
  }
  if (parsed.pathname && parsed.pathname !== "/") {
    return { ok: false, error: "Gemini 代理地址不能包含路径" };
  }
  if (parsed.search || parsed.hash) {
    return { ok: false, error: "Gemini 代理地址不能包含查询参数或锚点" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "Gemini 代理暂不支持在地址中携带用户名密码" };
  }
  if (!parsed.port || Number(parsed.port) < 1 || Number(parsed.port) > 65535) {
    return { ok: false, error: "Gemini 代理地址缺少有效端口" };
  }

  return { ok: true, rules: `${parsed.protocol}//${parsed.host}`, scheme: parsed.protocol.slice(0, -1) };
}

export const GEMINI_PROXY_BYPASS = "localhost;127.0.0.1;[::1]";
