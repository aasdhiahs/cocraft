'use strict';
/**
 * 中继地址规范化（主进程 / 渲染层 / 中继测试共用）：
 * - 允许 ws:// wss:// http:// https:// 或 host:port[/path][?query]
 * - https → wss、http → ws，保留路径与 ?sharecode=… 查询串
 * - 空串、含空白、其它协议（javascript: 等）返回明确中文错误
 */
function normalizeRelayUrl(raw) {
  const input = String(raw == null ? '' : raw).trim();
  if (!input) return { ok: false, url: '', error: '请填写中继服务器地址', input };
  if (/\s/.test(input)) return { ok: false, url: '', error: '中继服务器地址不能包含空白字符', input };
  let candidate = input;
  const scheme = candidate.match(/^([a-z][a-z0-9+.-]*):/i);
  if (scheme) {
    const proto = scheme[1].toLowerCase();
    if (!['ws', 'wss', 'http', 'https'].includes(proto)) {
      return { ok: false, url: '', error: '中继地址仅支持 ws://、wss://、http:// 或 https://', input };
    }
    if (proto === 'https') candidate = 'wss:' + candidate.slice(scheme[0].length);
    else if (proto === 'http') candidate = 'ws:' + candidate.slice(scheme[0].length);
  } else if (/^\/\//.test(candidate)) {
    candidate = 'wss:' + candidate;
  } else {
    candidate = 'ws://' + candidate.replace(/^\/+/, '');
  }
  let u;
  try {
    u = new URL(candidate);
  } catch (_) {
    return { ok: false, url: '', error: '中继服务器地址格式不正确', input };
  }
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
    return { ok: false, url: '', error: '中继地址仅支持 ws://、wss://、http:// 或 https://', input };
  }
  if (!u.hostname) return { ok: false, url: '', error: '中继服务器地址缺少主机名', input };
  if (u.username || u.password) return { ok: false, url: '', error: '中继地址不能包含账号密码', input };
  if (!u.pathname) u.pathname = '/';
  // URL 序列化会保留 ?sharecode=… 查询串；hash 不参与 WebSocket 路径但一并保留无妨
  return { ok: true, url: u.href, error: '', input };
}

/** 兼容旧调用：合法返回规范化 ws(s) 地址，非法/空返回 '' */
function relayWsUrl(raw) {
  const r = normalizeRelayUrl(raw);
  return r.ok ? r.url : '';
}

/** 健康检查地址：协议换 http(s)，路径改 /healthz，保留 ?sharecode= 等查询参数 */
function relayHealthUrl(raw) {
  const r = normalizeRelayUrl(raw);
  if (!r.ok) return '';
  const u = new URL(r.url);
  u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
  u.pathname = '/healthz';
  return u.href;
}

/** 是否是明显的 http(s) 输入（用于 UI 提示将自动转换） */
function looksHttpInput(raw) {
  return /^https?:\/\//i.test(String(raw == null ? '' : raw).trim());
}

module.exports = { normalizeRelayUrl, relayWsUrl, relayHealthUrl, looksHttpInput };
