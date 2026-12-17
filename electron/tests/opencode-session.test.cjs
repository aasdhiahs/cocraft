'use strict';
/** v0.4.1：OpenCode Go / Zen 网关 x-opencode-session 会话头兼容测试 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const llm = require('../services/llm.cjs');
const { Store } = require('../store.cjs');

function startServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      requests.push({ url: req.url, headers: req.headers, body });
      handler(req, res, requests.length);
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, requests, port: server.address().port })));
}

const okBody = JSON.stringify({ id: 'x', model: 'mock', choices: [{ message: { role: 'assistant', content: 'OK' } }] });
const missingSession = JSON.stringify({
  type: 'error',
  error: { type: 'MissingSessionID', message: 'Error from provider (Console Go): Request is missing x-opencode-session and cannot be routed efficiently. Please see https://opencode.ai/docs/go/#where-can-i-use-it' },
});

test('needsOpenCodeSession：识别 opencode 网关地址，其它兼容服务不误判', () => {
  assert.equal(llm.needsOpenCodeSession('https://opencode.ai/zen/go/v1'), true);
  assert.equal(llm.needsOpenCodeSession('https://opencode.ai/zen/v1'), true);
  assert.equal(llm.needsOpenCodeSession('https://api.opencode.ai/v1'), true);
  assert.equal(llm.needsOpenCodeSession('https://my-opencode-relay.example.com/v1'), true);
  assert.equal(llm.needsOpenCodeSession('https://api.openai.com/v1'), false);
  assert.equal(llm.needsOpenCodeSession('https://api.deepseek.com/v1'), false);
  assert.equal(llm.needsOpenCodeSession('http://127.0.0.1:11434/v1'), false);
});

test('testConnection：自定义反代地址首次 400 MissingSessionID → 自动补 x-opencode-session 重试成功，且会话 id 跨请求稳定', async () => {
  const mock = await startServer((req, res) => {
    if (!req.headers['x-opencode-session']) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(missingSession);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(okBody);
  });
  try {
    const settings = {
      baseUrl: `http://127.0.0.1:${mock.port}/v1`,
      model: 'gpt-5.1-codex',
      temperature: 0,
      llmSessionId: 'oc_test_fixed_session',
    };
    const r = await llm.testConnection({ settings, apiKey: 'sk-test' });
    assert.equal(r.ok, true);
    assert.equal(r.reply, 'OK');
    assert.equal(mock.requests.length, 2, '应自动重试一次');
    assert.equal(mock.requests[0].url, '/v1/chat/completions');
    assert.equal(mock.requests[0].headers['x-opencode-session'], undefined, '首次按普通 OpenAI 兼容请求发送');
    assert.equal(mock.requests[1].headers['x-opencode-session'], 'oc_test_fixed_session');
    assert.match(mock.requests[1].headers.authorization, /^Bearer sk-test$/);
    assert.equal(JSON.parse(mock.requests[1].body).model, 'gpt-5.1-codex');

    // 第二次对话请求直接带同一个稳定 session（不再需要先失败一次）
    await llm.chat({ settings, apiKey: 'sk-test', messages: [{ role: 'user', content: 'hi' }] });
    const last = mock.requests[mock.requests.length - 1];
    assert.equal(last.headers['x-opencode-session'], 'oc_test_fixed_session', '同一安装/会话的 session id 应稳定复用');
    assert.equal(mock.requests.length, 3);
  } finally {
    mock.server.close();
  }
});

test('已知 OpenCode 网关或显式开启时，首次请求即带 x-opencode-session', async () => {
  const mock = await startServer((req, res) => {
    if (!req.headers['x-opencode-session']) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(missingSession);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(okBody);
  });
  try {
    const r = await llm.testConnection({
      settings: {
        baseUrl: `http://127.0.0.1:${mock.port}/v1`, model: 'm', temperature: 0,
        llmSessionId: 'oc_forced', opencodeSessionHeader: true,
      },
      apiKey: 'sk-x',
    });
    assert.equal(r.ok, true);
    assert.equal(mock.requests.length, 1, '首次就带头，不应重试');
    assert.equal(mock.requests[0].headers['x-opencode-session'], 'oc_forced');
  } finally {
    mock.server.close();
  }
});

test('持续 MissingSessionID：两次后失败，错误信息压缩为可读的 HTTP 400 + MissingSessionID 说明', async () => {
  const mock = await startServer((req, res) => {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(missingSession);
  });
  try {
    await assert.rejects(
      () => llm.chat({
        settings: { baseUrl: `http://127.0.0.1:${mock.port}/v1`, model: 'm', temperature: 0, llmSessionId: 'oc_s' },
        apiKey: 'sk-x',
        messages: [{ role: 'user', content: 'hi' }],
      }),
      (e) => {
        assert.match(e.message, /^HTTP 400: /);
        assert.match(e.message, /MissingSessionID/);
        assert.match(e.message, /x-opencode-session/);
        return true;
      },
    );
    assert.equal(mock.requests.length, 2, '补头后仍 400 则停止重试');
  } finally {
    mock.server.close();
  }
});

test('Store：首次加载生成稳定的 llmSessionId 并持久化，重启后不变', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocraft-oc-'));
  try {
    const a = new Store(dir);
    a.load();
    const id1 = a.data.settings.llmSessionId;
    assert.match(id1, /^oc_[0-9a-f]{32}$/);
    const b = new Store(dir);
    b.load();
    assert.equal(b.data.settings.llmSessionId, id1);
    // 旧数据缺少 llmSessionId 时自动补齐
    const raw = JSON.parse(fs.readFileSync(path.join(dir, 'cocraft-db.json'), 'utf8'));
    delete raw.settings.llmSessionId;
    fs.writeFileSync(path.join(dir, 'cocraft-db.json'), JSON.stringify(raw), 'utf8');
    const c = new Store(dir);
    c.load();
    assert.match(c.data.settings.llmSessionId, /^oc_[0-9a-f]{32}$/);
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
});
