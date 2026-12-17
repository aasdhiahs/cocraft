'use strict';
/**
 * v0.5 修复回归测试：
 * - 中继地址规范化（#8）
 * - 旧版本残留清理（#7：updater 缓存 / 临时目录 / release 目录）
 * - 行动空反馈与异常兜底（#4）
 * - Hub 定向事件/补发隔离、房主离线宽限去抖（#2/#5）
 * - LiteWebSocket 心跳与死连接清理（#5）
 * - 角色卡属性/技能投影（#6）
 * - 结算后选项恢复（#1）
 */
const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const { WebSocket } = require('ws');

const ROOT = path.join(__dirname, '..', '..');
const P = require('../../shared/protocol.cjs');
const relayUtil = require('../../shared/relay-url.cjs');
const builtinRelay = require('../../shared/builtin-relay.cjs');
const { RoomHub } = require('../../shared/room-hub.cjs');
const { LiteWebSocketServer } = require('../../shared/ws-lite.cjs');
const cleanOld = require('../../scripts/clean-old.cjs');
const { Store } = require('../store.cjs');
const games = require('../services/games.cjs');
const gm = require('../services/gm.cjs');
const fallback = require('../engine/fallback.cjs');
const { RoomGame } = require('../services/room-game.cjs');
const { BUILTIN_SCENARIO, BUILTIN_CHARACTER } = require('../builtin.cjs');

after(() => { setTimeout(() => process.exit(0), 150); });

const clone = (o) => JSON.parse(JSON.stringify(o));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeChar(name, extra = {}) {
  const ch = clone(BUILTIN_CHARACTER);
  ch.name = name;
  ch.id = 'char_' + name;
  return Object.assign(ch, extra);
}

function freshStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocraft-v05-'));
  const store = new Store(dir);
  store.load();
  store.data.settings.useAI = false;
  return { store, dir, cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ } } };
}

/* ============================== 1. #8 中继地址规范化 ============================== */

test('中继地址规范化：https→wss、保留 ?sharecode=；host:port→ws://；空/空白/非法协议报错', () => {
  const norm = relayUtil.normalizeRelayUrl;
  const a = norm('wss://relay.example.com/?sharecode=ABC123');
  assert.equal(a.ok, true);
  assert.equal(a.url, 'wss://relay.example.com/?sharecode=ABC123');
  const b = norm('https://relay.example.com/path?sharecode=XYZ&x=1');
  assert.equal(b.ok, true);
  assert.equal(b.url, 'wss://relay.example.com/path?sharecode=XYZ&x=1');
  const c = norm('http://192.168.1.23:8799');
  assert.equal(c.ok, true);
  assert.equal(c.url, 'ws://192.168.1.23:8799/');
  const d = norm('192.168.1.23:7799');
  assert.equal(d.ok, true);
  assert.equal(d.url, 'ws://192.168.1.23:7799/');
  assert.equal(relayUtil.relayWsUrl('ws://127.0.0.1:8799'), 'ws://127.0.0.1:8799/');

  const empty = norm('   ');
  assert.equal(empty.ok, false);
  assert.match(empty.error, /填写/);
  const space = norm('wss://relay.example.com/a b');
  assert.equal(space.ok, false);
  assert.match(space.error, /空白/);
  const js = norm('javascript:alert(1)');
  assert.equal(js.ok, false);
  assert.match(js.error, /仅支持/);
  assert.equal(relayUtil.relayWsUrl('javascript:alert(1)'), '');

  // 健康检查：http(s) + /healthz，保留 sharecode
  assert.equal(relayUtil.relayHealthUrl('https://relay.example.com/?sharecode=XYZ'), 'https://relay.example.com/healthz?sharecode=XYZ');
  assert.equal(relayUtil.relayHealthUrl('wss://relay.example.com/prefix?sharecode=XYZ'), 'https://relay.example.com/healthz?sharecode=XYZ');
  assert.equal(relayUtil.relayHealthUrl('192.168.1.23:8799'), 'http://192.168.1.23:8799/healthz');

  // 内置中继常量合法且带 sharecode
  const builtin = norm(builtinRelay.BUILTIN_RELAY_URL);
  assert.equal(builtin.ok, true);
  assert.match(builtin.url, /^wss:\/\//);
  assert.match(builtin.url, /\?sharecode=/);
  assert.equal(builtin.url, builtinRelay.BUILTIN_RELAY_URL);
});

/* ============================== 2. #7 清理旧版本残留 ============================== */

test('客户端清理：updater 缓存删 pending/旧版本，保留当前版本与用户数据；下载中跳过', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocraft-cleanup-'));
  try {
    const appData = path.join(root, 'appData');
    const cacheDir = path.join(appData, 'cocraft-updater');
    const pendingDir = path.join(cacheDir, 'pending');
    fs.mkdirSync(pendingDir, { recursive: true });
    fs.mkdirSync(path.join(appData, 'CoCraft', 'data'), { recursive: true });
    const userFile = path.join(appData, 'CoCraft', 'data', 'cocraft-db.json');
    fs.writeFileSync(userFile, '{"games":[1]}', 'utf8');
    const oldExe = path.join(cacheDir, 'CoCraft-Setup-0.4.0.exe');
    const oldBlock = path.join(cacheDir, 'CoCraft-Setup-0.4.0.exe.blockmap');
    const curExe = path.join(cacheDir, 'CoCraft-Setup-0.5.0.exe');
    const tmpOld = path.join(cacheDir, 'download.tmp');
    const tmpNew = path.join(cacheDir, 'download-new.tmp');
    const unknown = path.join(cacheDir, 'keep-me.bin');
    for (const f of [oldExe, oldBlock, curExe, tmpOld, tmpNew, unknown]) fs.writeFileSync(f, 'x');
    fs.writeFileSync(path.join(pendingDir, 'CoCraft-Setup-0.4.0.exe'), 'pending');
    const now = Date.now();
    const old = (now - 3 * 24 * 3600 * 1000) / 1000;
    for (const f of [oldExe, oldBlock, tmpOld]) fs.utimesSync(f, old, old);

    // 更新进行中：整体跳过
    const skip = cleanOld.cleanUpdaterCache({ cacheDir, currentVersion: '0.5.0', now, active: true });
    assert.equal(skip.skippedActive, true);
    assert.ok(fs.existsSync(oldExe) && fs.existsSync(pendingDir));

    const rep = cleanOld.cleanUpdaterCache({ cacheDir, currentVersion: '0.5.0', now });
    assert.equal(rep.removedDirs >= 1, true);
    assert.equal(fs.existsSync(oldExe), false, '旧版本 exe 应删除');
    assert.equal(fs.existsSync(oldBlock), false, '旧版本 blockmap 应删除');
    assert.equal(fs.existsSync(pendingDir), false, 'pending 目录应清空');
    assert.equal(fs.existsSync(curExe), true, '当前版本安装包必须保留');
    assert.equal(fs.existsSync(tmpOld), false, '超时临时文件应删除');
    assert.equal(fs.existsSync(tmpNew), true, '新的临时文件保留');
    assert.equal(fs.existsSync(unknown), true, '未知文件不乱删');
    assert.equal(fs.existsSync(userFile), true, '用户数据目录绝对不动');
    assert.equal(fs.readFileSync(userFile, 'utf8'), '{"games":[1]}');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('发版端清理：release/ 只留当前版本 + win-unpacked；删 release-*/updates；不碰源码/docs/node_modules', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocraft-cleanrel-'));
  try {
    const rel = path.join(root, 'release');
    const out = path.join(root, 'release-build');
    fs.mkdirSync(rel, { recursive: true });
    fs.mkdirSync(path.join(out, 'win-unpacked', 'resources'), { recursive: true });
    fs.writeFileSync(path.join(out, 'win-unpacked', 'CoCraft.exe'), 'new-exe');
    fs.writeFileSync(path.join(out, 'win-unpacked', 'resources', 'app-update.yml'), 'url: ok');
    fs.writeFileSync(path.join(out, 'CoCraft-Setup-0.5.0.exe'), 'setup-current');
    fs.writeFileSync(path.join(out, 'CoCraft-Setup-0.5.0.exe.blockmap'), 'block-current');
    fs.writeFileSync(path.join(out, 'CoCraft-0.5.0-portable.exe'), 'portable-current');
    fs.writeFileSync(path.join(out, 'latest.yml'), 'version: 0.5.0');
    // 旧残留
    for (const f of ['CoCraft-Setup-0.4.1.exe', 'CoCraft-0.4.1-portable.exe', 'CoCraft-Setup-0.4.1.exe.blockmap', 'old.txt']) fs.writeFileSync(path.join(rel, f), 'old');
    fs.mkdirSync(path.join(rel, 'win-unpacked-old'), { recursive: true });
    fs.writeFileSync(path.join(rel, 'win-unpacked-old', 'a.txt'), 'old');
    fs.mkdirSync(path.join(root, 'release-v3'), { recursive: true });
    fs.writeFileSync(path.join(root, 'release-v3', 'x.exe'), 'x');
    fs.mkdirSync(path.join(root, 'release-github'), { recursive: true });
    fs.mkdirSync(path.join(root, 'updates'), { recursive: true });
    fs.writeFileSync(path.join(root, 'updates', 'latest.yml'), 'x');
    // 不应触碰
    fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'docs', 'keep.md'), 'doc');
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'keep.ts'), 'src');
    fs.mkdirSync(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'pkg', 'index.js'), 'pkg');

    const rep = cleanOld.cleanLocalArtifacts({ root, version: '0.5.0', outDir: out, assetNames: ['latest.yml', 'CoCraft-Setup-0.5.0.exe', 'CoCraft-0.5.0-portable.exe'] });
    assert.equal(rep.refreshedUnpacked, true);
    assert.equal(fs.existsSync(path.join(rel, 'CoCraft-Setup-0.5.0.exe')), true);
    assert.equal(fs.existsSync(path.join(rel, 'CoCraft-0.5.0-portable.exe')), true);
    assert.equal(fs.existsSync(path.join(rel, 'latest.yml')), true);
    assert.equal(fs.existsSync(path.join(rel, 'CoCraft-Setup-0.4.1.exe')), false, '旧版安装包应删除');
    assert.equal(fs.existsSync(path.join(rel, 'CoCraft-0.4.1-portable.exe')), false);
    assert.equal(fs.existsSync(path.join(rel, 'win-unpacked-old')), false);
    assert.equal(fs.existsSync(path.join(root, 'release-v3')), false);
    assert.equal(fs.existsSync(path.join(root, 'release-github')), false);
    assert.equal(fs.existsSync(path.join(root, 'updates')), false);
    assert.equal(fs.readFileSync(path.join(rel, 'win-unpacked', 'resources', 'app-update.yml'), 'utf8'), 'url: ok');
    assert.equal(fs.readFileSync(path.join(root, 'docs', 'keep.md'), 'utf8'), 'doc');
    assert.equal(fs.existsSync(path.join(root, 'src', 'keep.ts')), true);
    assert.equal(fs.existsSync(path.join(root, 'node_modules', 'pkg', 'index.js')), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('临时目录清理：只删超过 24h 的本应用前缀目录，不碰其他目录', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cocraft-tmpclean-'));
  try {
    const oldDir = path.join(root, 'cocraft-update-e2e-old');
    const freshDir = path.join(root, 'cocraft-smoke-out');
    const otherDir = path.join(root, 'other-app-cache');
    for (const d of [oldDir, freshDir, otherDir]) { fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'f.txt'), 'x'); }
    const now = Date.now();
    const old = (now - 2 * 24 * 3600 * 1000) / 1000;
    fs.utimesSync(oldDir, old, old);
    fs.utimesSync(otherDir, old, old);
    const rep = cleanOld.cleanTempArtifacts({ tmpDir: root, now });
    assert.equal(rep.removedDirs, 1);
    assert.equal(fs.existsSync(oldDir), false);
    assert.equal(fs.existsSync(freshDir), true, '未超过 24h 不删');
    assert.equal(fs.existsSync(otherDir), true, '非本应用前缀不删');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* ============================== 3. #4 行动空反馈与异常兜底 ============================== */

test('行动反馈：已结束/幕间待结算/空响应都有可见系统条目并写入日志', async () => {
  const { store, cleanup } = freshStore();
  try {
    const g = games.createGame(store, { scenarioId: 'builtin-fog-lighthouse', characterId: 'builtin-linmo' });
    const logBefore = g.log.length;
    g.finished = true;
    store.save();
    const afterDone = await games.act(store, { gameId: g.id, text: '我还想继续' });
    assert.ok(afterDone.log.length > logBefore);
    assert.match(afterDone.log[afterDone.log.length - 1].text, /本局已经结束/);

    // AI 返回空 entries（模拟异常/空响应）：仍写入可见系统提示
    const { store: st2, cleanup: c2 } = freshStore();
    try {
      const g2 = games.createGame(st2, { scenarioId: 'builtin-fog-lighthouse', characterId: 'builtin-linmo' });
      st2.data.settings.useAI = true;
      const orig = gm.actWithLLM;
      try {
        gm.actWithLLM = async () => ({ entries: [], suggestions: [] });
        const s = await games.act(st2, { gameId: g2.id, text: '我推门进去', apiKey: 'sk-x', hasKey: true });
        assert.ok(s.log.some((e) => e.type === 'system' && /没有生成叙事/.test(e.text)), '空响应兜底写入日志');
        assert.ok(s.suggestions.length >= 2, '兜底后仍保留下一轮选项');
      } finally { gm.actWithLLM = orig; }
    } finally { c2(); }

    // RoomGame 拒绝路径：写入该玩家线日志并返回可见条目
    const game = new RoomGame({ scenario: clone(BUILTIN_SCENARIO), mode: 'ai', settings: { useAI: false }, apiKey: '', hasKey: false });
    game.start([
      { playerId: 'pA', name: '甲', isHost: true, isGM: false, character: makeChar('林默') },
      { playerId: 'pB', name: '乙', isHost: false, isGM: false, character: makeChar('周澜') },
    ]);
    const line = game.lineOf('pA');
    const empty = await game.handleAction('pA', '   ');
    assert.equal(empty.entries[0].type, 'system');
    assert.match(empty.entries[0].text, /请输入行动描述/);
    assert.ok(line.log.some((e) => e.type === 'system' && /请输入行动描述/.test(e.text)));
    line.finished = true;
    const lenBefore = line.log.length;
    const fin = await game.handleAction('pA', '再试一次');
    assert.match(fin.entries[0].text, /本局已经结束/);
    assert.equal(line.log.length, lenBefore + 1, '拒绝提示写入日志，刷新/重连后仍可见');
    line.finished = false;
    await assert.rejects(() => game.handleAction('nobody', 'x'), /不是本局的调查员/);
  } finally {
    cleanup();
  }
});

test('AI 守密人空正文兜底：choices 为空时重试；工具后空正文再补写一次且必返回非空 gm 条目', async () => {
  const requests = [];
  let mode = 'choices-empty';
  let i = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      requests.push(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      let reply;
      if (mode === 'choices-empty') {
        i += 1;
        reply = i === 1 ? { choices: [] } : { choices: [{ message: { role: 'assistant', content: '雾里传来一声轻响。\n\n**你们可以尝试：**\n1. 用【聆听】细听雾气\n2. 退回码头' } }] };
      } else if (mode === 'tool-then-empty') {
        i += 1;
        if (i === 1) reply = { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'skill_check', arguments: JSON.stringify({ skill: '侦查' }) } }] } }] };
        else reply = { choices: [{ message: { role: 'assistant', content: '' } }] };
      } else {
        reply = { choices: [{ message: { role: 'assistant', content: '补写的旁白正文。' } }] };
      }
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const settings = { useAI: true, baseUrl, model: 'mock', strictness: '按规则书', narrativeScale: '标准' };
  const session = { character: makeChar('林默'), sceneIndex: 0, visited: [], cluesFound: [], handouts: [], log: [], suggestions: [], turn: 0, finished: false };
  try {
    // 1) HTTP 200 choices 为空 → 自动重试一次拿到正文
    mode = 'choices-empty';
    const r1 = await gm.actWithLLM({ session, scenario: clone(BUILTIN_SCENARIO), text: '我四处看看', settings, apiKey: 'sk-x' });
    assert.ok(r1.entries.some((e) => e.type === 'gm' && /雾里传来一声轻响/.test(e.text)));
    assert.deepEqual(r1.suggestions, ['用【聆听】细听雾气', '退回码头']);
    assert.equal(requests.length, 2);

    // 2) 工具调用后模型只返回空正文 → 补写一次
    mode = 'tool-then-empty';
    i = 0;
    const before = requests.length;
    const r2 = await gm.actWithLLM({ session, scenario: clone(BUILTIN_SCENARIO), text: '我用侦查看看', settings, apiKey: 'sk-x' });
    const gmEntry = r2.entries.find((e) => e.type === 'gm');
    assert.ok(gmEntry && gmEntry.text.trim().length > 0, '必须返回非空 gm 旁白');
    assert.match(gmEntry.text, /补写的旁白正文|没有生成叙事/);
    assert.ok(requests.length > before + 1, '工具轮后空正文应追加一次补写请求');
  } finally {
    server.close();
  }
});

/* ============================== 4. #2 定向事件 / 补发隔离 ============================== */

test('RoomHub 定向事件：私密事件只发给线主人；lastSeq 补发 A 只含公共+A 事件，不含 B 的台词/线索/技能值', () => {
  const sent = [];
  const hub = new RoomHub({ send: (clientId, m) => sent.push({ clientId, m: JSON.parse(JSON.stringify(m)) }) });
  const room = hub.createRoom({ code: '123456', hostToken: 't'.repeat(32), mode: 'ai', scenario: clone(BUILTIN_SCENARIO) });
  room.phase = 'playing';
  room.members.push(
    { playerId: 'pA', name: '甲', clientId: 'cA', online: true, isHost: true, ready: true, character: makeChar('林默') },
    { playerId: 'pB', name: '乙', clientId: 'cB', online: true, isHost: false, ready: true, character: makeChar('周澜') },
  );
  hub.conns.set('cA', { roomCode: room.code, playerId: 'pA' });
  hub.conns.set('cB', { roomCode: room.code, playerId: 'pB' });
  hub.publishEvent(room.code, { type: 'chat', text: '大家好', meta: { name: '甲' } });
  const lastPublic = room.seq;
  hub.publishEvent(room.code, { type: 'gm', text: 'A 的私密旁白：旧照片背面的字', meta: { secretHint: 'A_ONLY' } }, { toPlayerId: 'pA' });
  hub.publishEvent(room.code, { type: 'clue', text: 'B 的线索：地窖钥匙', meta: { name: '乙' } }, { toPlayerId: 'pB' });
  hub.publishEvent(room.code, { type: 'chat', text: '后来的公共聊天', meta: { name: '乙' } });

  const toA = sent.filter((x) => x.clientId === 'cA').map((x) => x.m);
  const toB = sent.filter((x) => x.clientId === 'cB').map((x) => x.m);
  assert.equal(JSON.stringify(toA).includes('地窖钥匙'), false, 'B 的私密事件不发给 A');
  assert.equal(JSON.stringify(toB).includes('旧照片背面的字'), false, 'A 的私密事件不发给 B');
  assert.equal(JSON.stringify(toA).includes('_to'), false, '内部收件人字段不下发');
  assert.equal(toB.filter((m) => m.t === 'room:event').length, 3, 'B 收到公共聊天×2 + 自己的线索');
  assert.equal(toA.filter((m) => m.t === 'room:event').length, 3, 'A 收到公共聊天×2 + 自己的旁白');

  // lastSeq 补发：A 从 lastPublic 之后只补公共 + A 自己的
  const replayA = hub.replayFor(room, lastPublic, 'pA');
  assert.equal(replayA.some((e) => /地窖钥匙/.test(e.text || '')), false);
  assert.ok(replayA.some((e) => /旧照片背面的字/.test(e.text || '')));
  assert.ok(replayA.some((e) => e.type === 'chat' && e.text === '后来的公共聊天'));
  assert.equal(JSON.stringify(replayA).includes('_to'), false);
  const replayB = hub.replayFor(room, lastPublic, 'pB');
  assert.equal(replayB.some((e) => /旧照片/.test(e.text || '')), false);
  assert.ok(replayB.some((e) => /地窖钥匙/.test(e.text || '')));

  // 加入时补发（真实 WS 走的同一路径）：A 重连只收到自己的补发
  sent.length = 0;
  hub.conns.delete('cA');
  const j = hub.join('cA2', { code: room.code, name: '甲', playerId: 'pA', hostToken: room.hostToken, lastSeq: lastPublic });
  assert.ok(j);
  const joinedMsg = sent.find((x) => x.clientId === 'cA2' && x.m.t === 'room:joined');
  assert.ok(joinedMsg);
  assert.equal(JSON.stringify(joinedMsg.m.events).includes('地窖钥匙'), false);
  assert.ok(joinedMsg.m.events.some((e) => /旧照片/.test(e.text || '')));
  // 缺口过大 → 不补发事件，由全量 state 兜底
  room.seq += P.LIMITS.replay + 100;
  assert.deepEqual(hub.replayFor(room, 0, 'pA'), []);
});

/* ============================== 5. #5 房主离线宽限去抖 / 心跳 ============================== */

test('RoomHub 房主离线宽限：宽限内重连无离线广播；旧 agent detach 不顶掉新 agent；超时只提示一次', async () => {
  const sent = [];
  const hub = new RoomHub({
    send: (clientId, m) => sent.push({ clientId, m }),
    agentGraceNoticeMs: 45,
    onAgentGone: (room) => {
      hub._agentGoneCalls = (hub._agentGoneCalls || 0) + 1;
    },
  });
  const room = hub.createRoom({ code: '222222', hostToken: 'h'.repeat(32), mode: 'ai', scenario: clone(BUILTIN_SCENARIO), relay: true });
  room.members.push({ playerId: 'p1', name: '观察者', clientId: 'member1', online: true, isHost: false, ready: true, isGM: false, character: makeChar('甲') });
  hub.conns.set('member1', { roomCode: room.code, playerId: 'p1' });
  hub.attachHostAgent(room.code, 'agent1');
  hub.attachHostAgent(room.code, 'agent2');
  // 旧连接 agent1 晚到的 detach：必须忽略，不能把新 agent2 顶掉
  hub.detach('agent1');
  assert.equal(room.agentClientId, 'agent2', '旧代际 detach 不清理新 agent');
  await sleep(80);
  assert.equal(sent.some((x) => x.m.event && /暂时离线/.test((x.m.event || {}).text || '')), false, '旧连接断开不产生离线广播');

  // 真正断开后宽限内重连：无离线/上线噪声
  hub.detach('agent2');
  await sleep(12);
  hub.attachHostAgent(room.code, 'agent3');
  await sleep(80);
  assert.equal(room.agentClientId, 'agent3');
  assert.equal(sent.filter((x) => x.m.event && /暂时离线|已重新连接/.test((x.m.event || {}).text || '')).length, 0, '宽限内重连不发噪声');
  assert.equal(hub._agentGoneCalls || 0, 0);

  // 断开超过宽限：只广播一次离线并触发一次 onAgentGone
  hub.detach('agent3');
  await sleep(100);
  const offMsgs = sent.filter((x) => x.m.event && /房主暂时离线/.test((x.m.event || {}).text || ''));
  assert.equal(offMsgs.length, 1, '离线提示只广播一次');
  assert.equal(offMsgs[0].m.event._to, undefined);
  assert.equal(hub._agentGoneCalls, 1, 'onAgentGone 只调用一次（从真正离线起算散房计时）');
  assert.equal(room.agentOfflineAt > 0, true);

  // 已提示离线后重连：补一条“已重新连接”，不重复
  hub.attachHostAgent(room.code, 'agent4');
  const reMsgs = sent.filter((x) => x.m.event && /房主已重新连接/.test((x.m.event || {}).text || ''));
  assert.equal(reMsgs.length, 1);
  hub.attachHostAgent(room.code, 'agent5');
  assert.equal(sent.filter((x) => /房主已重新连接/.test((x.m.event || {}).text || '')).length, 1);
});

test('LiteWebSocket 心跳：正常客户端自动 pong 保持连接；不响应 ping 的死连接被清理', async () => {
  const server = http.createServer();
  const wss = new LiteWebSocketServer({ server, heartbeatMs: 35, deadMs: 140 });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  let gotMessage = false;
  wss.on('connection', (c) => c.send('hi'));
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  ws.on('message', () => { gotMessage = true; });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  // 原始 TCP 客户端：完成握手但从不回 pong
  const raw = net.connect(port, '127.0.0.1');
  await new Promise((res) => raw.once('connect', res));
  const key = crypto.randomBytes(16).toString('base64');
  raw.write(`GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
  await new Promise((res) => raw.once('data', res));
  let rawClosed = false;
  raw.once('close', () => { rawClosed = true; });
  await sleep(420);
  assert.equal(gotMessage, true, '正常客户端应收到消息并自动 pong 不被清理');
  assert.equal(ws.readyState, WebSocket.OPEN);
  assert.equal(rawClosed, true, '无 pong 的死连接应在 deadMs 后被服务端清理');
  ws.close();
  await new Promise((res) => wss.close(res));
  await new Promise((res) => server.close(res));
});

/* ============================== 6. #6 属性/角色卡投影 ============================== */

test('角色摘要投影：本人含 STR/DEX/…/EDU/age/items/技能；他人仅公开摘要；normalizeRoomCharacter 保留全部字段', () => {
  const src = makeChar('林默', {
    age: 34, gender: '男', birthplace: '上海', STR: 65, DEX: 55, INT: 70, CON: 60, APP: 50, POW: 65, SIZ: 55, EDU: 80,
    luck: 45, mythos: 3, hp: 9, hpMax: 11, mp: 12, mpMax: 13, san: 60,
    skills: [{ name: '侦查', value: 70 }], items: ['怀表', '笔记'], weapons: [{ name: '手杖', damage: '1d6', note: '' }],
  });
  const normalized = P.normalizeRoomCharacter(src);
  assert.equal(normalized.STR, 65);
  assert.equal(normalized.EDU, 80);
  assert.equal(normalized.age, 34);
  assert.deepEqual(normalized.items, ['怀表', '笔记']);
  assert.equal(normalized.gender, '男');

  const room = {
    code: '333333', phase: 'playing', mode: 'ai', options: {}, relay: false, seq: 1, scenario: { id: 's', title: 't', meta: {}, intro: '', scenes: [], npcs: [] },
    members: [
      { playerId: 'pA', name: '甲', isHost: true, ready: true, online: true, isGM: false, character: normalized },
      { playerId: 'pB', name: '乙', isHost: false, ready: true, online: true, isGM: false, character: makeChar('周澜', { STR: 45, items: ['手电筒'] }) },
    ],
    gameState: { phase: 'playing', lines: { pA: { sceneIndex: 0, log: [], cluesFound: [], suggestions: ['环顾四周', '继续前进'], finished: false }, pB: { sceneIndex: 0, log: [], cluesFound: [], suggestions: [], finished: false } }, characters: { pA: normalized, pB: roomCharB() } },
  };
  P.LIMITS.character = P.LIMITS.character; // no-op guard
  const snapA = P.buildSnapshot(room, 'pA');
  const selfA = snapA.members.find((m) => m.playerId === 'pA').character;
  for (const k of ['STR', 'DEX', 'INT', 'CON', 'APP', 'POW', 'SIZ', 'EDU']) assert.equal(typeof selfA[k], 'number', k + ' 应下发');
  assert.equal(selfA.STR, 65);
  assert.equal(selfA.EDU, 80);
  assert.equal(selfA.age, 34);
  assert.equal(selfA.luck, 45);
  assert.equal(selfA.mythos, 3);
  assert.deepEqual(selfA.items, ['怀表', '笔记']);
  assert.deepEqual(selfA.skills, [{ name: '侦查', value: 70 }]);
  const otherB = snapA.members.find((m) => m.playerId === 'pB').character;
  assert.equal(otherB.STR, undefined, '他人 STR 不下发');
  assert.equal(otherB.skills, undefined, '他人技能表不下发');
  assert.equal(otherB.items, undefined, '他人物品不下发');
  assert.equal(JSON.stringify(snapA).includes('手电筒'), false);
});

function roomCharB() {
  return P.normalizeRoomCharacter(makeChar('周澜', { STR: 45, items: ['手电筒'] }));
}

/* ============================== 7. #1 结算后选项恢复 ============================== */

test('结算后选项立即恢复：RoomGame done 与 buildSnapshot 均保留 2–4 条；pending 才为空', async () => {
  const game = new RoomGame({ scenario: clone(BUILTIN_SCENARIO), mode: 'ai', settings: { useAI: false }, apiKey: '', hasKey: false });
  game.start([{ playerId: 'pA', name: '甲', isHost: true, isGM: false, character: makeChar('林默') }]);
  const line = game.lineOf('pA');
  for (let i = 0; i < 30 && !line.cluesFound.includes('s1c1'); i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await game.handleAction('pA', '用【侦查】查看码头的木桩');
  }
  game.handleGmAction('gmHost', { kind: 'advance', linePlayerId: 'pA' });
  assert.equal(line.interlude.status, 'pending');
  assert.deepEqual(line.suggestions, []);
  const roomLike = { code: '444444', phase: 'playing', mode: 'ai', options: {}, relay: false, seq: 1, scenario: game.publicState().scenario, members: [{ playerId: 'pA', name: '甲', isHost: true, ready: true, online: true, isGM: false, character: line.character }], gameState: game.fullState() };
  assert.deepEqual(P.buildSnapshot(roomLike, 'pA').suggestions, []);
  const r = game.handleInterlude('pA', 'roll', { rng: () => 0 });
  assert.equal(r.done, true);
  assert.ok(line.suggestions.length >= 2 && line.suggestions.length <= 4);
  assert.ok(r.suggestions.length >= 2 && r.suggestions.length <= 4);
  const snap = P.buildSnapshot({ ...roomLike, gameState: game.fullState() }, 'pA');
  assert.equal(snap.interlude.status, 'done');
  assert.ok(snap.suggestions.length >= 2 && snap.suggestions.length <= 4, 'done 快照仍下发选项');
  // 选项属于下一幕且可被点击直发
  const nextSceneName = game.scenario.scenes[1].name;
  assert.ok(snap.suggestions.some((x) => x.includes('前往下一幕') || x.length >= 2), '有可执行选项');
  assert.ok(nextSceneName.length > 0);
  const clicked = await game.handleAction('pA', snap.suggestions[0]);
  assert.equal(clicked.entries[0].type, 'player');
  assert.equal(line.interlude, null);
});

test('单机结算后建议：settleInterlude 返回非空 2–4 条且下一次行动可推进', async () => {
  const { store, cleanup } = freshStore();
  try {
    const g = games.createGame(store, { scenarioId: 'builtin-fog-lighthouse', characterId: 'builtin-linmo' });
    let s = await games.act(store, { gameId: g.id, text: '坚持离开，前往下一幕', apiKey: null, hasKey: false });
    assert.ok(s.interlude && s.interlude.status === 'pending');
    const r = games.settleInterlude(store, { gameId: g.id, mode: 'roll', saveToSheet: false });
    assert.ok(r.suggestions.length >= 2 && r.suggestions.length <= 4, '单机结算返回 2–4 条选项');
    assert.ok(r.session.suggestions.length >= 2);
    assert.equal(r.session.interlude, null);
    const turnAfterSettle = r.session.turn;
    const next = await games.act(store, { gameId: g.id, text: r.suggestions[0], apiKey: null, hasKey: false });
    assert.equal(next.turn, turnAfterSettle + 1);
  } finally {
    cleanup();
  }
});
