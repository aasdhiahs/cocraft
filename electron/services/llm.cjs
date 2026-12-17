'use strict';
/** OpenAI 兼容 Chat Completions 客户端（主进程调用，密钥不出主进程） */
const crypto = require('node:crypto');

/** 记录已确认需要 x-opencode-session 的自定义网关地址（进程内），后续请求直接带头不再试错 */
const sessionRequiredBases = new Set();

/** OpenCode Go / Zen 网关要求请求带稳定的 x-opencode-session；其它兼容网关忽略该头 */
function needsOpenCodeSession(baseUrl) {
  const base = String(baseUrl || '').trim();
  try {
    const u = new URL(base);
    return /(^|\.)opencode\.ai$/i.test(u.hostname) || /opencode/i.test(u.hostname);
  } catch (_) {
    return /opencode/i.test(base);
  }
}

function sessionIdOf(settings) {
  const s = settings && settings.llmSessionId != null ? String(settings.llmSessionId).trim() : '';
  return s || ('oc_' + crypto.randomBytes(16).toString('hex'));
}

/** 把网关返回的错误体压缩成一句可读提示（保留 HTTP 状态码） */
function formatHttpError(status, text) {
  const raw = String(text || '').trim();
  let detail = raw.slice(0, 200);
  try {
    const j = JSON.parse(raw);
    const e = j && j.error;
    if (e && typeof e === 'object') {
      const type = e.type || e.code || '';
      const msg = e.message || '';
      if (msg && type && !String(msg).includes(String(type))) detail = `${type}: ${msg}`;
      else if (msg) detail = msg;
      else if (type) detail = type;
    } else if (e) {
      detail = String(e);
    } else if (j && j.message) {
      detail = String(j.message);
    }
  } catch (_) { /* 非 JSON，保留原文 */ }
  return `HTTP ${status}: ${detail}`;
}

function buildHeaders(apiKey, withSession, sessionId) {
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey };
  if (withSession) headers['x-opencode-session'] = sessionId;
  return headers;
}

async function postOnce({ url, body, apiKey, withSession, sessionId, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: buildHeaders(apiKey, withSession, sessionId),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    return { res, text };
  } finally {
    clearTimeout(timer);
  }
}

async function chat({ settings, apiKey, messages, tools, temperature, timeoutMs = 90000 }) {
  const base = String(settings.baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('未配置 LLM 接口地址');
  if (!apiKey) throw new Error('未配置 API Key');
  const url = base + '/chat/completions';
  const body = {
    model: (settings.model || 'gpt-4o-mini').trim(),
    messages,
    temperature: temperature != null ? temperature : Number.isFinite(Number(settings.temperature)) ? Number(settings.temperature) : 0.8,
  };
  if (tools && tools.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }
  const sessionId = sessionIdOf(settings);
  // 已知 OpenCode 网关（或显式开启）直接带头；其它自定义/反代地址若返回 MissingSessionID 再自动补头重试一次
  let withSession = needsOpenCodeSession(base) || !!(settings.opencodeSessionHeader) || sessionRequiredBases.has(base);
  let data = null;
  try {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      const { res, text } = await postOnce({ url, body, apiKey, withSession, sessionId, timeoutMs });
      if (res.ok) {
        try {
          data = JSON.parse(text);
        } catch (_) {
          throw new Error('LLM 返回了无法解析的内容');
        }
        break;
      }
      const missingSession = res.status === 400 && /x-opencode-session|MissingSessionID/i.test(text);
      if (missingSession && !withSession && attempt === 0) {
        withSession = true;
        sessionRequiredBases.add(base);
        continue;
      }
      throw new Error(formatHttpError(res.status, text));
    }
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('请求超时');
    throw e;
  }
  if (!data || typeof data !== 'object') throw new Error('LLM 返回了无法解析的内容');
  if (data.error) {
    const err = data.error;
    throw new Error((err && (err.message || err.type)) || 'LLM 返回错误');
  }
  return data;
}

async function testConnection({ settings, apiKey }) {
  const data = await chat({
    settings,
    apiKey,
    messages: [{ role: 'user', content: '只回复两个字母：OK' }],
    temperature: 0,
    timeoutMs: 25000,
  });
  const reply = data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content : '';
  return { ok: true, model: data.model || settings.model, reply: String(reply || '').slice(0, 60) };
}

module.exports = { chat, testConnection, needsOpenCodeSession, sessionIdOf, formatHttpError };
