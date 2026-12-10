/**
 * Gemini 专用代理的校验与规范化。
 *
 * 纯函数模块：不依赖 Electron，便于单测。
 *
 * 支持 http://、https://、socks5:// 代理地址；只接受明确的 host:port 形式，
 * 不允许路径、查询或锚点。http/https 可在地址中携带 username:password（含
 * #、!、& 等特殊字符），解析后凭据会从 rules 里剥离、单独返回，由调用方在
 * 代理 407 挑战时注入；socks5 因 Chromium 不支持带凭据的认证，仍只接受
 * host:port。空字符串表示未配置，调用方应 fail-fast 而不是直连。
 */

export type ProxyValidationResult =
  | { ok: true; rules: string; scheme: string; username?: string; password?: string }
  | { ok: false; error: string };

const SCHEME_RE = /^(https?|socks5):\/\//i;

/** 安全解码：只解码合法的百分号序列，非法（裸 % 或截断序列）保持原样。 */
function decodeCredential(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * 从 authority（host[:port]，可能为 [::1]:port）里提取端口文本。
 * 不用 URL.port：new URL 会把默认端口（http 80 / https 443）归一化丢弃。
 */
function extractPort(authority: string): string {
  if (authority.startsWith("[")) {
    const close = authority.indexOf("]");
    if (close < 0) return "";
    const rest = authority.slice(close + 1);
    return rest.startsWith(":") ? rest.slice(1) : "";
  }
  const colon = authority.lastIndexOf(":");
  return colon < 0 ? "" : authority.slice(colon + 1);
}

export function validateGeminiProxyUrl(raw: string | null | undefined): ProxyValidationResult {
  const text = (raw ?? "").trim();
  if (!text) return { ok: false, error: "未配置 Gemini 代理，请在配置管理中填写代理地址" };

  const schemeMatch = SCHEME_RE.exec(text);
  if (!schemeMatch) {
    return { ok: false, error: "Gemini 代理仅支持 http://、https:// 或 socks5:// 协议" };
  }
  const scheme = schemeMatch[1].toLowerCase();
  const rest = text.slice(schemeMatch[0].length);

  // 代理地址形如 scheme://[user[:pass]@]host:port。主机/端口不含 @，因此用
  // 最后一个 @ 切分凭据与主机；密码里出现 @ 也能正确归属，不会被误切。
  let userinfo = "";
  let authority = rest;
  const atIndex = rest.lastIndexOf("@");
  if (atIndex >= 0) {
    userinfo = rest.slice(0, atIndex);
    authority = rest.slice(atIndex + 1);
  }

  // host:port 之后不允许再出现路径、查询或锚点。
  if (/[/?#]/.test(authority)) {
    return { ok: false, error: "Gemini 代理地址不能包含路径、查询参数或锚点" };
  }

  // 端口先从 authority 直接提取校验，覆盖默认端口（http 80 / https 443）。
  const portText = extractPort(authority);
  const port = Number(portText);
  if (!/^\d+$/.test(portText) || port < 1 || port > 65535) {
    return { ok: false, error: "Gemini 代理地址缺少有效端口" };
  }

  // 再用 URL 校验主机名，覆盖 IPv6 字面量（[::1]）等边界；此时端口已合法，不会因端口越界误报。
  let parsed: URL;
  try {
    parsed = new URL(`${scheme}://${authority}`);
  } catch {
    return { ok: false, error: "Gemini 代理地址不是合法 URL" };
  }
  if (!parsed.hostname) {
    return { ok: false, error: "Gemini 代理地址缺少主机名" };
  }

  let username: string | undefined;
  let password: string | undefined;
  if (userinfo) {
    const colon = userinfo.indexOf(":");
    const rawUser = colon >= 0 ? userinfo.slice(0, colon) : userinfo;
    const rawPass = colon >= 0 ? userinfo.slice(colon + 1) : "";
    username = decodeCredential(rawUser);
    password = decodeCredential(rawPass);
    if (scheme === "socks5") {
      return { ok: false, error: "Gemini 代理为 socks5 时暂不支持用户名密码认证" };
    }
  }

  return {
    ok: true,
    rules: `${scheme}://${authority}`,
    scheme,
    username,
    password
  };
}

export const GEMINI_PROXY_BYPASS = "localhost;127.0.0.1;[::1]";
