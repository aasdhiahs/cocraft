'use strict';
/**
 * AI 守密人端到端测试（本地 mock OpenAI 兼容服务）：
 * 验证 工具调用 → 规则引擎执行 → 线索发放 → 旁白/建议解析 → token 统计 的完整闭环。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../store.cjs');
const games = require('../services/games.cjs');
const gm = require('../services/gm.cjs');

function startMock(script) {
  const requests = [];
  let i = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const json = JSON.parse(body);
      requests.push({ url: req.url, headers: req.headers, body: json });
      const reply = script[Math.min(i, script.length - 1)];
      i += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, requests, port: server.address().port }));
  });
}

const toolCallResponse = (calls) => ({
  id: 'cmpl_1', model: 'mock-model', usage: { prompt_tokens: 120, completion_tokens: 30 },
  choices: [{ message: { role: 'assistant', content: null, tool_calls: calls }, finish_reason: 'tool_calls' }],
});
const textResponse = (content, usage = { prompt_tokens: 200, completion_tokens: 80 }) => ({
  id: 'cmpl_2', model: 'mock-model', usage,
  choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
});

test('splitSuggestions：解析“你们可以尝试”列表', () => {
  const text = '你俯下身，看见木桩上深深浅浅的抓痕。\n\n**你们可以尝试：**\n1. 用聆听细听雾里的动静\n2. 走向石阶\n- 和船夫聊聊\n\n（也可以自由行动）';
  const r = gm.splitSuggestions(text);
  assert.match(r.body, /木桩上深深浅浅的抓痕/);
  assert.deepEqual(r.suggestions.slice(0, 3), ['用聆听细听雾里的动静', '走向石阶', '和船夫聊聊']);
  const plain = gm.splitSuggestions('只是普通的旁白，没有任何选项。');
  assert.equal(plain.suggestions.length, 0);
});

test('AI GM：工具调用闭环（skill_check + reveal_clue）后生成旁白与建议', async () => {
  const narration = '你俯下身，指尖划过木桩内侧。\n\n**你们可以尝试：**\n1. 用【聆听】侧耳细听雾里的动静\n2. 沿着石阶走向灯塔\n3. 回头观察船夫的神色';
  const mock = await startMock([
    toolCallResponse([
      { id: 'call_a', type: 'function', function: { name: 'skill_check', arguments: JSON.stringify({ skill: '侦查', difficulty: 'regular', reason: '检查木桩' }) } },
      { id: 'call_b', type: 'function', function: { name: 'reveal_clue', arguments: JSON.stringify({ clueId: 's1c1' }) } },
    ]),
    textResponse(narration),
  ]);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocraft-gm-test-'));
  const store = new Store(dir);
  store.load();
  store.data.settings.useAI = true;
  store.data.settings.baseUrl = `http://127.0.0.1:${mock.port}/v1`;
  store.data.settings.model = 'mock-model';

  const g = games.createGame(store, { scenarioId: 'builtin-fog-lighthouse', characterId: 'builtin-linmo' });
  const initialLogLen = g.log.length;
  const after = await games.act(store, { gameId: g.id, text: '我检查木桩', apiKey: 'sk-test', hasKey: true });
  const added = after.log.slice(initialLogLen).map((e) => e.type);

  // 日志顺序：玩家 → 旁白 → 检定卡 → 线索卡
  assert.deepEqual(added, ['player', 'gm', 'check', 'clue']);
  const checkEntry = after.log.find((e) => e.type === 'check');
  assert.equal(checkEntry.meta.skill, '侦查');
  assert.equal(checkEntry.meta.skillValue, 70);
  assert.ok(['critical', 'extreme', 'hard', 'regular', 'fail', 'fumble'].includes(checkEntry.meta.level));
  assert.equal(after.cluesFound.includes('s1c1'), true);
  assert.deepEqual(after.suggestions, ['用【聆听】侧耳细听雾里的动静', '沿着石阶走向灯塔', '回头观察船夫的神色']);
  assert.equal(after.tokenUsage.prompt, 320);
  assert.equal(after.tokenUsage.completion, 110);

  // 第二次请求应带 tools，并把真实检定结果作为 tool 消息回填
  assert.equal(mock.requests.length, 2);
  const first = mock.requests[0].body;
  assert.equal(first.model, 'mock-model');
  assert.equal(mock.requests[0].url, '/v1/chat/completions');
  assert.equal(mock.requests[0].headers.authorization, 'Bearer sk-test');
  assert.ok(Array.isArray(first.tools) && first.tools.some((t) => t.function.name === 'skill_check'));
  const sys = first.messages[0].content;
  assert.match(sys, /不编造骰点/);
  assert.match(sys, /严禁透露/);
  assert.match(sys, /雾屿灯塔/);

  const second = mock.requests[1].body;
  const toolMsgs = second.messages.filter((m) => m.role === 'tool');
  assert.equal(toolMsgs.length, 2);
  const checkResult = JSON.parse(toolMsgs[0].content);
  assert.equal(checkResult.skill, '侦查');
  assert.equal(typeof checkResult.passed, 'boolean');
  const clueResult = JSON.parse(toolMsgs[1].content);
  assert.equal(clueResult.ok, true);

  mock.server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('AI GM：模型报错时自动降级到离线模板守秘', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'mock failure' } }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocraft-gm-fallback-'));
  const store = new Store(dir);
  store.load();
  store.data.settings.useAI = true;
  store.data.settings.baseUrl = `http://127.0.0.1:${port}/v1`;

  const g = games.createGame(store, { scenarioId: 'builtin-fog-lighthouse', characterId: 'builtin-linmo' });
  const after = await games.act(store, { gameId: g.id, text: '用【侦查】查看码头的木桩', apiKey: 'sk-test', hasKey: true });
  const tail = after.log.slice(-3).map((e) => e.type);
  // 有系统降级提示，且离线模板守秘仍完成了检定
  assert.ok(after.log.some((e) => e.type === 'system' && /AI 守密人暂时无法响应/.test(e.text)));
  assert.ok(after.log.some((e) => e.type === 'check' && e.meta && e.meta.kind === 'skill'));
  assert.ok(tail.includes('check'));
  assert.ok(after.cluesFound.length >= 0);

  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
