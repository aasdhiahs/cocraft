'use strict';
/** OpenAI 兼容 Chat Completions 客户端（主进程调用，密钥不出主进程） */

async function chat({ settings, apiKey, messages, tools, temperature, timeoutMs = 90000 }) {
  const base = String(settings.baseUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('未配置 LLM 接口地址');
  if (!apiKey) throw new Error('未配置 API Key');
  const url = base + '/chat/completions';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const body = {
      model: (settings.model || 'gpt-4o-mini').trim(),
      messages,
      temperature: temperature != null ? temperature : Number.isFinite(Number(settings.temperature)) ? Number(settings.temperature) : 0.8,
    };
    if (tools && tools.length) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 160)}`);
    let data;
    try {
      data = JSON.parse(text);
    } catch (_) {
      throw new Error('LLM 返回了无法解析的内容');
    }
    if (data.error) throw new Error(data.error.message || 'LLM 返回错误');
    return data;
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('请求超时');
    throw e;
  } finally {
    clearTimeout(timer);
  }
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

module.exports = { chat, testConnection };
