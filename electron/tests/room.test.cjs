'use strict';
/**
 * 联机核心测试（node:test + 真实 ws + 随机端口，不依赖 Electron）：
 * 直连房主模式（内嵌 RoomHub + RoomGame）与中继模式（server/index.cjs）跑同一套流程，
 * 覆盖：加入/准备/开始/行动事件序列/角色隔离/踢人/移交房主/视图裁剪/错误码/重连补发/限流/人类守密人。
 */
const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { WebSocketServer, WebSocket } = require('ws');

const ROOT = path.join(__dirname, '..', '..');
const P = require('../../shared/protocol.cjs');
const { RoomHub, publicScenario } = require('../../shared/room-hub.cjs');
const { RoomGame } = require('../services/room-game.cjs');
const fallback = require('../engine/fallback.cjs');
const gm = require('../services/gm.cjs');
const { BUILTIN_SCENARIO, BUILTIN_CHARACTER } = require('../builtin.cjs');

after(() => { setTimeout(() => process.exit(0), 200); });

const clone = (o) => JSON.parse(JSON.stringify(o));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeChar(name, extra = {}) {
  const ch = clone(BUILTIN_CHARACTER);
  ch.name = name;
  ch.id = 'char_' + name;
  return Object.assign(ch, extra);
}

class Client {
  constructor(ws) {
    this.ws = ws;
    this.messages = [];
    this.waiters = [];
    ws.on('message', (data) => {
      let m;
      try { m = JSON.parse(String(data)); } catch (_) { return; }
      this.messages.push(m);
      this.waiters = this.waiters.filter((w) => {
        if (w.pred(m)) { clearTimeout(w.timer); w.resolve(m); return false; }
        return true;
      });
    });
    ws.on('error', () => {});
  }
  static connect(port) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`);
      ws.once('open', () => resolve(new Client(ws)));
      ws.once('error', reject);
    });
  }
  send(m) { this.ws.send(JSON.stringify(m)); }
  waitFor(pred, timeout = 5000, label = '') {
    const hit = this.messages.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const w = { pred, resolve };
      w.timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new Error('timeout waiting ' + label + '; got: ' + this.messages.map((m) => m.t + (m.code ? ':' + m.code : '') + (m.event ? ':' + m.event.type : '')).join(',')));
      }, timeout);
      this.waiters.push(w);
    });
  }
  events() { return this.messages.filter((m) => m.t === 'room:event').map((m) => m.event); }
  close() { return new Promise((r) => { try { this.ws.once('close', r); this.ws.close(); } catch (_) { r(); } }); }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function joinClient(port, payload) {
  const c = await Client.connect(port);
  c.send(Object.assign({ t: 'room:join' }, payload));
  const msg = await c.waitFor((m) => m.t === 'room:joined' || m.t === 'room:error', 5000, 'join');
  return { c, joined: msg };
}

function makeIntentHandler({ game, getMembers, pub, sync, sendError }) {
  return async function handleIntent(clientId, playerId, msg) {
    try {
      if (msg.t === 'room:start') {
        const r = game.start(getMembers());
        const by = r.byPlayer || {};
        for (const pid of Object.keys(by)) {
          for (const e of by[pid].entries || []) pub(e, pid);
          pub({ type: 'suggestions', suggestions: by[pid].suggestions || [] }, pid);
        }
        sync();
      } else if (msg.t === 'room:act') {
        const who = (getMembers().find((m) => m.playerId === playerId) || {}).name || '';
        pub({ type: 'gm_thinking', thinking: true, name: who }, playerId);
        let r;
        try { r = await game.handleAction(playerId, msg.text); } finally { pub({ type: 'gm_thinking', thinking: false }, playerId); }
        for (const e of (r && r.entries) || []) pub(e, playerId);
        pub({ type: 'suggestions', suggestions: (r && r.suggestions) || [] }, playerId);
        if (r && r.finished) pub({ type: 'finished' }, playerId);
        sync();
      } else if (msg.t === 'room:interlude') {
        const r = game.handleInterlude(playerId, msg.mode, {});
        for (const e of r.entries || []) pub(e, playerId);
        pub({ type: 'suggestions', suggestions: r.suggestions || [] }, playerId);
        sync();
      } else if (msg.t === 'room:dice') {
        const who = (getMembers().find((m) => m.playerId === playerId) || {}).name || '调查员';
        const r = game.handleDice(playerId, msg.expr, msg.reason, who);
        for (const e of r.entries || []) pub(e, playerId);
        pub({ type: 'suggestions', suggestions: r.suggestions || [] }, playerId);
        if (r.finished) pub({ type: 'finished' }, playerId);
        sync();
      } else if (msg.t === 'room:gmAction') {
        const r = game.handleGmAction(playerId, msg);
        const targets = r.targets || {};
        for (const pid of Object.keys(targets)) {
          for (const e of targets[pid].entries || []) pub(e, pid);
          pub({ type: 'suggestions', suggestions: targets[pid].suggestions || [] }, pid);
          if (targets[pid].finished) pub({ type: 'finished' }, pid);
        }
        sync();
      }
    } catch (e) {
      if (sendError) sendError(clientId, String((e && e.message) || e), playerId);
    }
  };
}

async function createDirectHost({ mode = 'ai', settings = {}, apiKey = '' } = {}) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', maxPayload: P.LIMITS.msgBytes });
  await new Promise((r) => wss.once('listening', r));
  const port = wss.address().port;
  const sockets = new Map();
  const hostToken = 'a'.repeat(48);
  let game = null;
  let hub = null;
  const handleIntent = makeIntentHandler({
    game: { get start() { return game.start.bind(game); }, get handleAction() { return game.handleAction.bind(game); }, get handleInterlude() { return game.handleInterlude.bind(game); }, get handleDice() { return game.handleDice.bind(game); }, get handleGmAction() { return game.handleGmAction.bind(game); } },
    getMembers: () => hub.getMembers(room.code),
    pub: (evt, toPid) => hub.publishEvent(room.code, evt, toPid ? { toPlayerId: toPid } : undefined),
    sync: () => hub.setGameState(room.code, game.fullState()),
    sendError: (clientId, message) => hub.send(clientId, { t: 'room:error', code: 'BAD_STATE', message }),
  });
  hub = new RoomHub({
    send: (clientId, m) => { const ws = sockets.get(clientId); if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)); },
    onGameIntent: (roomCode, clientId, playerId, m) => { Promise.resolve(handleIntent(clientId, playerId, m)).catch(() => {}); },
  });
  const room = hub.createRoom({ hostToken, mode, scenario: BUILTIN_SCENARIO, options: { mode } });
  game = new RoomGame({ scenario: BUILTIN_SCENARIO, mode, settings: { useAI: false, ...settings }, apiKey, hasKey: !!apiKey });
  wss.on('connection', (ws, req) => {
    const clientId = P.genId('c', 5);
    sockets.set(clientId, ws);
    const ip = (req.socket && req.socket.remoteAddress) || '127.0.0.1';
    ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(String(data)); } catch (_) { hub.send(clientId, { t: 'room:error', code: 'BAD_MESSAGE', message: P.errText('BAD_MESSAGE') }); return; }
      hub.handleClient(clientId, msg, { ip });
    });
    ws.on('close', () => { sockets.delete(clientId); hub.disconnect(clientId); });
    ws.on('error', () => {});
  });
  return {
    port, hub, room, game, hostToken,
    close: () => new Promise((r) => {
      for (const ws of sockets.values()) { try { ws.terminate(); } catch (_) { /* ignore */ } }
      sockets.clear();
      try { wss.close(() => r()); } catch (_) { r(); }
      setTimeout(r, 300);
    }),
  };
}

async function waitTurn(client, turn) {
  return client.waitFor((m) => m.t === 'room:state' && m.state.turn === turn, 6000, 'state turn ' + turn);
}

const NEW_SECRET = '未发现线索的秘密文本XYZ';
const NPC_SECRET = 'NPC秘密XYZ';
const ENDING_SECRET = '结局秘密文本XYZ';
const SYNOPSIS_SECRET = '真相秘密文本XYZ';

/* ============================== 1. 协议单元 ============================== */

test('协议：房间码 6 位、昵称清洗、宾客视图物理删除秘密', () => {
  const code = P.genRoomCode();
  assert.match(code, /^\d{6}$/);
  assert.equal(P.isRoomCode(code), true);
  assert.equal(P.isRoomCode('12345'), false);
  assert.equal(P.isRoomCode('12a456'), false);
  assert.equal(P.sanitizeName('  甲\n乙\t丙  '), '甲 乙 丙');
  assert.equal(Array.from(P.sanitizeName('一二三四五六七八九十十一十二十三十四')).length, 12);
  assert.equal(P.sanitizeName(''), '调查员');

  const full = {
    cluesFound: ['s1c1'],
    clues: [
      { id: 's1c1', name: '木桩上的抓痕', text: '已发现的线索文本', skill: '侦查', sceneName: '第一幕' },
      { id: 's1c2', name: '雾里的低语', text: NEW_SECRET, skill: '聆听', sceneName: '第一幕' },
    ],
    scenario: {
      id: 'sc', title: '测试剧本', synopsis: SYNOPSIS_SECRET, secrets: ['顶层秘密'],
      npcs: [{ id: 'n1', name: '船夫', role: 'NPC', description: '公开描述', secret: NPC_SECRET }],
      scenes: [{ name: '第一幕', description: '场景详细描述', clues: [{ id: 's1c2', text: NEW_SECRET }] }],
      endings: [{ title: '结局', text: ENDING_SECRET }],
      world: '大字段世界书', rawText: '原文大字段',
    },
    log: [{ type: 'gm', text: '已经发生的旁白' }],
    hostToken: 'tok_should_never_leak',
    secrets: ['x'],
  };
  const guest = P.guestView(full);
  const gs = JSON.stringify(guest);
  assert.ok(!gs.includes(NEW_SECRET), '未发现线索文本不得下发');
  assert.ok(!gs.includes(SYNOPSIS_SECRET), 'synopsis 不得下发');
  assert.ok(!gs.includes(NPC_SECRET), 'npc.secret 不得下发');
  assert.ok(!gs.includes(ENDING_SECRET), '结局文本不得下发');
  assert.ok(!gs.includes('大字段世界书'));
  assert.ok(!gs.includes('原文大字段'));
  assert.ok(!gs.includes('tok_should_never_leak'));
  assert.ok(gs.includes('已发现的线索文本'));
  assert.equal(guest.clues.length, 1);
  assert.equal(guest.scenario.scenes[0].clues, undefined);
  assert.equal(guest.scenario.endings, undefined);
  assert.equal(guest.scenario.npcs[0].secret, undefined);

  const host = P.hostView(full);
  assert.equal(host.scenario.synopsis, SYNOPSIS_SECRET);
  assert.equal(host.scenario.npcs[0].secret, NPC_SECRET);
  assert.ok(!JSON.stringify(host).includes('tok_should_never_leak'));
});

/* ============================== 2. 直连全流程 ============================== */

test('直连：创建→加入→准备→开始→行动事件序列（action→check→gm→clue）；各玩家只收自己的线事件', async () => {
  const host = await createDirectHost({ mode: 'ai' });
  const hostChar = makeChar('林默');
  const guestChar = makeChar('周澜');
  const hostCl = await Client.connect(host.port);
  hostCl.send({ t: 'room:join', code: host.room.code, name: '房主', character: hostChar, hostToken: host.hostToken });
  const hj = await hostCl.waitFor((m) => m.t === 'room:joined');
  assert.equal(hj.you.isHost, true);
  assert.match(host.room.code, /^\d{6}$/);

  const { c: guestCl, joined: gj } = await joinClient(host.port, { code: host.room.code, name: '玩家乙', character: guestChar });
  assert.equal(gj.you.isHost, false);
  assert.equal(gj.state.members.length, 2);
  // 技能/属性只给本人：宾客看不到房主技能与属性，自己的完整
  const hostInGuest = gj.state.members.find((m) => m.isHost);
  assert.equal(hostInGuest.character.skills, undefined);
  assert.equal(hostInGuest.character.STR, undefined);
  const selfInGuest = gj.state.members.find((m) => m.playerId === gj.you.playerId);
  assert.ok(Array.isArray(selfInGuest.character.skills));
  assert.equal(selfInGuest.character.STR, guestChar.STR);
  assert.equal(JSON.stringify(gj).includes(host.hostToken), false);

  // 未准备时开始被拒
  hostCl.send({ t: 'room:start' });
  const err = await hostCl.waitFor((m) => m.t === 'room:error');
  assert.equal(err.code, 'NOT_READY');
  assert.ok(err.message.length > 0);

  hostCl.send({ t: 'room:ready', ready: true });
  guestCl.send({ t: 'room:ready', ready: true });
  await guestCl.waitFor((m) => m.t === 'room:state' && m.state.members.every((x) => x.ready));
  hostCl.send({ t: 'room:start' });
  const started = await hostCl.waitFor((m) => m.t === 'room:state' && m.state.phase === 'playing');
  assert.ok(started.state.log.some((e) => e.type === 'gm' && e.meta && e.meta.sceneIntro));
  assert.equal(started.state.log[0].meta.sceneIntro, true, '开局第一条是第一幕正文');
  // 房主快照只有自己的线（没有 A/B 映射表；别人的日志/线索不在其中）
  assert.equal('lines' in started.state, false);
  assert.equal(JSON.stringify(started.state).includes('周澜'), true, '成员摘要仍有昵称');
  assert.equal(started.state.log.some((e) => e.type === 'clue'), false);

  const guestStarted = await guestCl.waitFor((m) => m.t === 'room:state' && m.state.phase === 'playing');
  assert.equal(guestStarted.state.log.length, 1, '宾客开局也只有自己线的第一幕正文');
  const baseSeq = Math.max(...hostCl.events().map((e) => e.seq), 0);
  const baseActionCount = hostCl.events().filter((e) => e.type === 'action').length;
  const guestBaseLogLen = guestStarted.state.log.length;

  // 房主（行动者）反复尝试侦查，直到发现 s1c1
  let succeeded = false;
  let turn = 0;
  for (let i = 0; i < 14 && !succeeded; i += 1) {
    turn += 1;
    hostCl.send({ t: 'room:act', text: '用【侦查】查看码头的木桩' });
    const st = await waitTurn(hostCl, turn);
    succeeded = st.state.cluesFound.includes('s1c1');
  }
  assert.equal(succeeded, true, '多次尝试后应发现首条线索');

  const evs = hostCl.events().filter((e) => e.seq > baseSeq);
  for (let i = 1; i < evs.length; i += 1) assert.ok(evs[i].seq > evs[i - 1].seq, 'seq 必须严格递增');
  const types = evs.map((e) => e.type).filter((t) => !['gm_thinking', 'suggestions', 'presence'].includes(t));
  assert.equal(types[0], 'action', '本轮第一条应为玩家行动');
  const aIdx = types.indexOf('action');
  const cIdx = types.indexOf('check');
  const gIdx = types.indexOf('gm', cIdx);
  const clueIdx = types.indexOf('clue');
  assert.ok(aIdx === 0 && cIdx > aIdx && gIdx > cIdx, '顺序应为 action → check → gm');
  assert.ok(clueIdx > gIdx, '发现线索时 clue 应在检定与旁白之后');
  const actionEv = evs.find((e) => e.type === 'action');
  assert.equal(actionEv.meta.name, '房主');
  const checkEv = evs.find((e) => e.type === 'check');
  assert.equal(checkEv.meta.actorName, '林默');
  assert.equal(checkEv.meta.skill, '侦查');
  const clueEv = evs.find((e) => e.type === 'clue');
  assert.equal(clueEv.meta.clueId, 's1c1');

  // 房主收到的最新状态：线索板含 s1c1，不含 s1c2
  const hostLast = hostCl.messages.filter((m) => m.t === 'room:state').slice(-1)[0].state;
  assert.ok(hostLast.clues.some((c) => c.id === 's1c1' && c.text.length > 0));
  assert.equal(hostLast.clues.some((c) => c.id === 's1c2'), false);
  assert.ok(hostLast.log.some((e) => e.type === 'player' && e.meta && e.meta.name === '房主'));

  // 宾客只收到自己的线：没有房主的行动/检定/线索事件，state.log 也没有增长
  const guestEvents = guestCl.events().filter((e) => e.seq > baseSeq);
  assert.equal(guestEvents.some((e) => e.type === 'action' || e.type === 'clue'), false, '房主线事件不应发给宾客');
  const guestLast = guestCl.messages.filter((m) => m.t === 'room:state').slice(-1)[0].state;
  assert.equal(guestLast.clues.length, 0, '房主的线索不进入宾客线');
  assert.equal(guestLast.log.length, guestBaseLogLen, '房主的行动不写入宾客日志');
  assert.equal(guestLast.turn, 0);
  const bAfter = guestLast.members.find((m) => m.playerId === gj.you.playerId).character;
  assert.equal(bAfter.hp, guestChar.hp);
  assert.equal(bAfter.san, guestChar.san);
  assert.equal(hostCl.events().filter((e) => e.type === 'action').length > baseActionCount, true);

  // 宾客掷骰：只进入自己的线，房主收不到该骰点事件
  guestCl.send({ t: 'room:dice', expr: '1d100', reason: '测试' });
  const diceEv = await guestCl.waitFor((m) => m.t === 'room:event' && m.event.type === 'dice');
  assert.match(diceEv.event.text, /玩家乙/);
  assert.ok(diceEv.event.meta.total >= 1 && diceEv.event.meta.total <= 100);
  await sleep(120);
  assert.equal(hostCl.events().some((e) => e.type === 'dice'), false, '宾客骰点不广播给房主');

  await hostCl.close();
  await guestCl.close();
  await host.close();
});

test('直连：宾客踢人被拒、房主踢人、移交房主、房间已开始禁止新加入', async () => {
  const host = await createDirectHost({ mode: 'ai' });
  const hostCl = await Client.connect(host.port);
  hostCl.send({ t: 'room:join', code: host.room.code, name: '房主', character: makeChar('林默'), hostToken: host.hostToken });
  await hostCl.waitFor((m) => m.t === 'room:joined');
  const { c: g1, joined: j1 } = await joinClient(host.port, { code: host.room.code, name: '乙', character: makeChar('乙') });
  const { c: g2 } = await joinClient(host.port, { code: host.room.code, name: '丙', character: makeChar('丙') });

  // 宾客踢人 → NOT_HOST
  g1.send({ t: 'room:kick', playerId: j1.you.playerId });
  const e1 = await g1.waitFor((m) => m.t === 'room:error');
  assert.equal(e1.code, 'NOT_HOST');

  // 房主踢掉乙：乙收到 room:closed(KICKED)，其余人收到 presence
  hostCl.send({ t: 'room:kick', playerId: j1.you.playerId });
  const closed = await g1.waitFor((m) => m.t === 'room:closed');
  assert.equal(closed.reason, 'KICKED');
  await hostCl.waitFor((m) => m.t === 'room:event' && m.event.type === 'presence' && m.event.members.length === 2 && !m.event.members.some((x) => x.playerId === j1.you.playerId));

  // 移交房主给丙
  hostCl.send({ t: 'room:transferHost', playerId: 'p_nobody' });
  const bad = await hostCl.waitFor((m) => m.t === 'room:error' && m.code === 'BAD_MESSAGE');
  assert.ok(bad);
  // 找到丙的 playerId：从 presence 事件里取
  const pres = [...hostCl.events()].reverse().find((e) => e.type === 'presence');
  const cId = pres.members.find((m) => m.name === '丙').playerId;
  hostCl.send({ t: 'room:transferHost', playerId: cId });
  await g2.waitFor((m) => m.t === 'room:state' && m.state.members.some((x) => x.playerId === cId && x.isHost));
  // 旧房主再开始应被拒
  hostCl.send({ t: 'room:start' });
  const e2 = await hostCl.waitFor((m) => m.t === 'room:error' && m.code === 'NOT_HOST');
  assert.equal(e2.code, 'NOT_HOST');

  // 新旅主准备并开始
  await g2.waitFor((m) => m.t === 'room:state' && m.state.members.some((x) => x.name === '丙' && x.isHost));
  hostCl.send({ t: 'room:ready', ready: true });
  g2.send({ t: 'room:ready', ready: true });
  await g2.waitFor((m) => m.t === 'room:state' && m.state.members.every((x) => x.ready));
  g2.send({ t: 'room:start' });
  await g2.waitFor((m) => m.t === 'room:state' && m.state.phase === 'playing');

  // 已开始后新玩家加入 → ROOM_STARTED
  const { c: late, joined: lateRes } = await joinClient(host.port, { code: host.room.code, name: '迟到者', character: makeChar('迟到者') });
  assert.equal(lateRes.t, 'room:error');
  assert.equal(lateRes.code, 'ROOM_STARTED');

  await hostCl.close(); await g2.close(); await late.close(); await g1.close();
  await host.close();
});

test('防剧透投影：即使 gameState 中混入秘密，宾客 state/event 序列化后也不含未发现线索/synopsis/npc.secret/结局/他人技能', async () => {
  const host = await createDirectHost({ mode: 'ai' });
  const hostCl = await Client.connect(host.port);
  hostCl.send({ t: 'room:join', code: host.room.code, name: '房主', character: makeChar('林默'), hostToken: host.hostToken });
  await hostCl.waitFor((m) => m.t === 'room:joined');
  const { c: guestCl, joined: gj } = await joinClient(host.port, { code: host.room.code, name: '乙', character: makeChar('周澜') });

  const room = host.room;
  const base = host.game.publicState();
  const contaminated = Object.assign({}, base, {
    synopsis: SYNOPSIS_SECRET,
    secrets: [SYNOPSIS_SECRET],
    clues: base.clues.concat([{ id: 's1c2', name: '雾里的低语', text: NEW_SECRET, skill: '聆听', sceneName: '第一幕' }]),
    scenario: {
      id: 'sc', title: '测试', synopsis: SYNOPSIS_SECRET, meta: {},
      npcs: [{ id: 'n1', name: '船夫', role: 'NPC', description: '公开', secret: NPC_SECRET }],
      scenes: [{ name: '第一幕', clues: [{ id: 's1c2', text: NEW_SECRET }] }],
      endings: [{ title: '坏结局', text: ENDING_SECRET }],
      world: '大字段世界书',
    },
    characters: base.characters,
  });
  const prevCount = guestCl.messages.length;
  host.hub.setGameState(room.code, contaminated);
  const stMsg = await guestCl.waitFor((m) => m.t === 'room:state' && m.state.log && m.state.seq >= room.seq, 4000, 'contaminated state');
  const gs = JSON.stringify(stMsg.state);
  assert.ok(!gs.includes(NEW_SECRET), '未发现线索文本泄露');
  assert.ok(!gs.includes(SYNOPSIS_SECRET), 'synopsis 泄露');
  assert.ok(!gs.includes(NPC_SECRET), 'npc.secret 泄露');
  assert.ok(!gs.includes(ENDING_SECRET), '结局文本泄露');
  assert.ok(!gs.includes('大字段世界书'));
  assert.equal(stMsg.state.clues.some((c) => c.id === 's1c2'), false);
  // 宾客看不到他人的 skills（房主 in state from host-view? guest 成员列表里含房主摘要无 skills）
  const hostSummary = stMsg.state.members.find((m) => m.isHost);
  assert.equal(hostSummary.character && hostSummary.character.skills, undefined);

  // 新加入的宾客收到的每条消息都不包含秘密（joined.state 同样经过投影）
  const { c: guest2, joined: g2j } = await joinClient(host.port, { code: room.code, name: '丙', character: makeChar('丙') });
  const g2s = JSON.stringify(g2j);
  assert.ok(!g2s.includes(NEW_SECRET) && !g2s.includes(SYNOPSIS_SECRET) && !g2s.includes(NPC_SECRET) && !g2s.includes(ENDING_SECRET));
  // v0.5：房主也只看自己的线；快照（含房主）不再携带 synopsis/secrets 等真相字段
  hostCl.send({ t: 'ping' });
  const hostStateMsgs = hostCl.messages.filter((m) => m.t === 'room:state');
  const lastHostState = hostStateMsgs[hostStateMsgs.length - 1].state;
  assert.equal(JSON.stringify(lastHostState).includes(SYNOPSIS_SECRET), false, '房主快照也不应广播 synopsis');
  assert.equal(JSON.stringify(lastHostState).includes(NEW_SECRET), false);
  assert.ok(hostCl.messages.length > 0 && guestCl.messages.length > prevCount);

  await hostCl.close(); await guestCl.close(); await guest2.close();
  await host.close();
});

/* ============================== 3. 错误码 / 限流 / 长度 ============================== */

test('错误码：BAD_CODE / ROOM_NOT_FOUND / ROOM_FULL（第 9 人）/ TOO_LARGE（行动、聊天）', async () => {
  const host = await createDirectHost({ mode: 'ai' });
  // BAD_CODE
  const c1 = await Client.connect(host.port);
  c1.send({ t: 'room:join', code: 'abc', name: '甲', character: makeChar('甲') });
  const eBad = await c1.waitFor((m) => m.t === 'room:error');
  assert.equal(eBad.code, 'BAD_CODE');
  await c1.close();

  // ROOM_NOT_FOUND（用另一个 hub 避免限流计数干扰）
  const host2 = await createDirectHost({ mode: 'ai' });
  const c2 = await Client.connect(host2.port);
  c2.send({ t: 'room:join', code: '000001', name: '甲', character: makeChar('甲') });
  const eNf = await c2.waitFor((m) => m.t === 'room:error');
  assert.equal(eNf.code, 'ROOM_NOT_FOUND');
  await c2.close();

  // 8 人满员：房主 + 7 名玩家 → 第 9 人 ROOM_FULL
  const hostCl = await Client.connect(host.port);
  hostCl.send({ t: 'room:join', code: host.room.code, name: '房主', character: makeChar('林默'), hostToken: host.hostToken });
  await hostCl.waitFor((m) => m.t === 'room:joined');
  const guests = [];
  for (let i = 0; i < 7; i += 1) {
    const { c, joined } = await joinClient(host.port, { code: host.room.code, name: '玩家' + i, character: makeChar('角色' + i) });
    assert.equal(joined.t, 'room:joined');
    guests.push(c);
  }
  const c9 = await Client.connect(host.port);
  c9.send({ t: 'room:join', code: host.room.code, name: '第九人', character: makeChar('第九人') });
  const eFull = await c9.waitFor((m) => m.t === 'room:error');
  assert.equal(eFull.code, 'ROOM_FULL');

  // 准备并开始
  hostCl.send({ t: 'room:ready', ready: true });
  for (const g of guests) g.send({ t: 'room:ready', ready: true });
  await hostCl.waitFor((m) => m.t === 'room:state' && m.state.members.length >= 8 && m.state.members.every((x) => x.ready), 6000);
  hostCl.send({ t: 'room:start' });
  await hostCl.waitFor((m) => m.t === 'room:state' && m.state.phase === 'playing', 6000);

  // 行动超长 → TOO_LARGE
  hostCl.send({ t: 'room:act', text: '调'.repeat(P.LIMITS.act + 1) });
  const eAct = await hostCl.waitFor((m) => m.t === 'room:error' && m.code === 'TOO_LARGE');
  assert.equal(eAct.code, 'TOO_LARGE');

  // 聊天超长 → TOO_LARGE；聊天正常 → chat 事件
  hostCl.send({ t: 'room:chat', text: '聊'.repeat(P.LIMITS.chat + 1) });
  const eChat = await hostCl.waitFor((m) => m.t === 'room:error' && m.code === 'TOO_LARGE' && m.message === P.errText('TOO_LARGE'));
  assert.ok(eChat);
  guests[0].send({ t: 'room:chat', text: '大家好' });
  const chatEv = await guests[1].waitFor((m) => m.t === 'room:event' && m.event.type === 'chat');
  assert.equal(chatEv.event.text, '大家好');
  assert.equal(chatEv.event.meta.name, '玩家0');

  // 宾客越权：room:start / room:close
  guests[0].send({ t: 'room:start' });
  const eNotHost = await guests[0].waitFor((m) => m.t === 'room:error' && m.code === 'NOT_HOST');
  assert.ok(eNotHost);

  for (const g of guests) await g.close();
  await hostCl.close(); await c9.close();
  await host.close(); await host2.close();
});

test('接入限流：同一 IP 每分钟 5 次失败后返回 RATE_LIMITED', async () => {
  const host = await createDirectHost({ mode: 'ai' });
  const c = await Client.connect(host.port);
  let last = null;
  for (let i = 0; i < 6; i += 1) {
    c.send({ t: 'room:join', code: '000002', name: '猜码', character: makeChar('猜码') });
    // eslint-disable-next-line no-await-in-loop
    last = await c.waitFor((m) => m.t === 'room:error' && (m.code === 'ROOM_NOT_FOUND' || m.code === 'RATE_LIMITED') && !m._seen, 4000, 'attempt ' + i);
    // 标记已读避免命中旧消息
    c.messages = c.messages.filter((m) => m !== last);
  }
  assert.equal(last.code, 'RATE_LIMITED');
  // 被限流后即使房间码正确也被拒
  const hostCl = await Client.connect(host.port);
  hostCl.send({ t: 'room:join', code: '000003', name: '正常', character: makeChar('正常') });
  const limited = await hostCl.waitFor((m) => m.t === 'room:error');
  assert.equal(limited.code, 'RATE_LIMITED');
  await c.close(); await hostCl.close();
  await host.close();
});

/* ============================== 4. 断线重连 / 补发 ============================== */

test('断线重连：离线标记、lastSeq 只补发缺失事件、缺口过大回全量 state、原身份回座', async () => {
  const host = await createDirectHost({ mode: 'ai' });
  const hostCl = await Client.connect(host.port);
  hostCl.send({ t: 'room:join', code: host.room.code, name: '房主', character: makeChar('林默'), hostToken: host.hostToken });
  await hostCl.waitFor((m) => m.t === 'room:joined');
  const { c: g1, joined: j1 } = await joinClient(host.port, { code: host.room.code, name: '乙', character: makeChar('周澜') });
  hostCl.send({ t: 'room:ready', ready: true });
  g1.send({ t: 'room:ready', ready: true });
  await g1.waitFor((m) => m.t === 'room:state' && m.state.members.every((x) => x.ready));
  hostCl.send({ t: 'room:start' });
  await g1.waitFor((m) => m.t === 'room:state' && m.state.phase === 'playing');

  const lastSeq = Math.max(...g1.events().map((e) => e.seq), 0);
  const pid = j1.you.playerId;
  const rt = j1.you.resumeToken;
  await g1.close();
  await sleep(120);
  // 房主看到乙离线
  const off = await hostCl.waitFor((m) => m.t === 'room:state' && m.state.members.some((x) => x.playerId === pid && x.online === false));
  assert.ok(off);

  // 乙离线期间房主掷骰 / 聊天产生新事件
  hostCl.send({ t: 'room:dice', expr: '1d20', reason: '离线期间' });
  hostCl.send({ t: 'room:chat', text: '你还在吗' });
  await hostCl.waitFor((m) => m.t === 'room:event' && m.event.type === 'chat');
  await sleep(100);

  // 带 lastSeq 重连：只补发 seq > lastSeq 的事件
  const { c: g2, joined: j2 } = await joinClient(host.port, { code: host.room.code, name: '乙', character: makeChar('周澜'), playerId: pid, resumeToken: rt, lastSeq });
  assert.equal(j2.t, 'room:joined');
  assert.equal(j2.you.playerId, pid, '应以原身份回到原座位');
  assert.ok(Array.isArray(j2.events) && j2.events.length > 0);
  assert.ok(j2.events.every((e) => e.seq > lastSeq), '只补发 lastSeq 之后的事件');
  const seqs = j2.events.map((e) => e.seq);
  for (let i = 1; i < seqs.length; i += 1) assert.ok(seqs[i] > seqs[i - 1]);
  assert.ok(j2.events.some((e) => e.type === 'chat' && e.text === '你还在吗'));
  assert.equal(j2.state.members.filter((m) => m.playerId === pid).length, 1, '不应产生重复成员');
  assert.equal(j2.state.members.find((m) => m.playerId === pid).online, true);
  assert.ok(j2.state.log.length > 0, '全量 state 包含完整日志');

  // 缺口过大（lastSeq 远小于当前 seq - 300）→ 不补发事件，改回全量 state
  const room = host.room;
  await g2.close();
  // 模拟历史远超环形缓冲（当前 seq 已比最后一条事件大 400）
  room.seq += P.LIMITS.replay + 100;
  const bigLast = 0;
  await sleep(80);
  const { c: g3, joined: j3 } = await joinClient(host.port, { code: host.room.code, name: '乙', character: makeChar('周澜'), playerId: pid, resumeToken: rt, lastSeq: bigLast });
  assert.equal(j3.t, 'room:joined');
  assert.equal(j3.events.length, 0, '缺口过大不补发事件，由全量 state 兜底');
  assert.ok(j3.state.log.length > 0);
  assert.equal(j3.state.roomCode, host.room.code);

  await hostCl.close(); await g3.close();
  await host.close();
});

/* ============================== 5. 人类守密人模式 ============================== */

test('人类守密人：房主不挂角色卡、GM 旁白/检定/发线索/调数值/推进/结局', async () => {
  const host = await createDirectHost({ mode: 'human' });
  const hostCl = await Client.connect(host.port);
  // 人类守密人房主不需要角色卡
  hostCl.send({ t: 'room:join', code: host.room.code, name: '守密人', hostToken: host.hostToken });
  const hj = await hostCl.waitFor((m) => m.t === 'room:joined');
  assert.equal(hj.you.isHost, true);
  assert.equal(hj.you.isGM, true);
  const { c: g1, joined: j1 } = await joinClient(host.port, { code: host.room.code, name: '乙', character: makeChar('周澜') });
  const { c: g2, joined: j2 } = await joinClient(host.port, { code: host.room.code, name: '丙', character: makeChar('陈屿') });

  // 只有乙准备：丙未准备 → start 被拒 NOT_READY
  g1.send({ t: 'room:ready', ready: true });
  await hostCl.waitFor((m) => m.t === 'room:state' && m.state.members.some((x) => x.name === '乙' && x.ready));
  hostCl.send({ t: 'room:start' });
  const e = await hostCl.waitFor((m) => m.t === 'room:error');
  assert.equal(e.code, 'NOT_READY');

  g2.send({ t: 'room:ready', ready: true });
  await hostCl.waitFor((m) => m.t === 'room:state' && m.state.members.filter((x) => !x.isGM).length === 2 && m.state.members.filter((x) => !x.isGM).every((x) => x.ready));
  hostCl.send({ t: 'room:start' });
  const st = await g1.waitFor((m) => m.t === 'room:state' && m.state.phase === 'playing');
  assert.equal(st.state.members.length, 3);
  const gmMember = st.state.members.find((m) => m.isGM);
  assert.equal(gmMember.character, null);

  // 玩家发行动：人类守密人模式下不自动生成旁白
  g1.send({ t: 'room:act', text: '我推开灯塔的门' });
  const t1 = await waitTurn(g1, 1);
  assert.ok(t1.state.log.some((e2) => e2.type === 'player' && e2.meta.name === '乙'));
  assert.equal(t1.state.log.some((e2) => e2.type === 'gm' && e2.meta && e2.meta.gm === true), false);
  assert.equal(t1.state.log[t1.state.log.length - 1].type, 'player', '人类守密人模式下玩家行动后不应自动生成旁白');

  // GM 旁白
  // 未指定 linePlayerId 时 GM 操作默认作用于第一条线（乙），且只发给乙
  hostCl.send({ t: 'room:gmAction', kind: 'narrate', text: '门轴发出一声长长的呻吟，霉味扑面而来。' });
  const narr = await g1.waitFor((m) => m.t === 'room:event' && m.event.type === 'gm' && /门轴/.test(m.event.text));
  assert.ok(narr);

  // GM 发起技能检定（对乙）
  hostCl.send({ t: 'room:gmAction', kind: 'check', playerId: j1.you.playerId, skill: '侦查', difficulty: 'regular' });
  const chk = await g1.waitFor((m) => m.t === 'room:event' && m.event.type === 'check' && m.event.meta && m.event.meta.kind === 'skill');
  assert.equal(chk.event.meta.actorName, '乙');

  // GM 调整丙的 HP -2，乙不变
  const beforeB = j1.state.members.find((m) => m.playerId === j1.you.playerId).character.hp;
  hostCl.send({ t: 'room:gmAction', kind: 'effect', playerId: j2.you.playerId, hp: -2, status: '划伤' });
  const st2 = await g1.waitFor((m) => { if (m.t !== 'room:state') return false; const mm = m.state.members.find((x) => x.playerId === j2.you.playerId); return !!(mm && mm.character && mm.character.hp < 10); });
  assert.equal(st2.state.members.find((x) => x.playerId === j1.you.playerId).character.hp, beforeB, '非目标调查员数值不变');
  assert.ok(st2.state.members.find((x) => x.playerId === j2.you.playerId).character.statuses.includes('划伤'));

  // GM 发放线索：s1c1（第一幕）
  hostCl.send({ t: 'room:gmAction', kind: 'clue', clueId: 's1c1' });
  const clueEv = await g1.waitFor((m) => m.t === 'room:event' && m.event.type === 'clue' && m.event.meta.clueId === 's1c1');
  assert.ok(clueEv);

  // GM 发放 handout
  hostCl.send({ t: 'room:gmAction', kind: 'handout', linePlayerId: j1.you.playerId, title: '船夫的字条', content: '别在午夜之后点灯。' });
  await g1.waitFor((m) => m.t === 'room:event' && m.event.type === 'item' && /船夫的字条/.test(m.event.text));

  // GM 推进到第二幕，再回退
  hostCl.send({ t: 'room:gmAction', kind: 'advance' });
  await g1.waitFor((m) => m.t === 'room:state' && m.state.sceneIndex === 1);
  await sleep(100);
  assert.equal(g2.messages.filter((m) => m.t === 'room:state').slice(-1)[0].state.sceneIndex, 0, '只推进乙的线，丙仍在第一幕');
  hostCl.send({ t: 'room:gmAction', kind: 'rewind' });
  await g1.waitFor((m) => m.t === 'room:state' && m.state.sceneIndex === 0);

  // GM 结局
  hostCl.send({ t: 'room:gmAction', kind: 'finish', linePlayerId: j1.you.playerId, text: '灯塔熄灭了，海面重归平静。' });
  const fin = await g1.waitFor((m) => m.t === 'room:state' && m.state.finished === true);
  assert.equal(fin.state.finished, true);
  assert.equal(fin.state.phase, 'playing', '仅乙的线结束，整场等待其他线或房主结束');
  await sleep(100);
  assert.equal(g2.messages.filter((m) => m.t === 'room:state').slice(-1)[0].state.finished, false, '丙的线不受乙结局影响');
  assert.ok(fin.state.log.some((e2) => e2.type === 'gm' && e2.meta && e2.meta.ending));

  // 玩家尝试 gmAction → NOT_HOST
  g1.send({ t: 'room:gmAction', kind: 'narrate', text: '我也想当守密人' });
  const nh = await g1.waitFor((m) => m.t === 'room:error' && m.code === 'NOT_HOST');
  assert.ok(nh);

  // 导出 Markdown 含玩家名与旁白
  const md = host.game.exportMarkdown();
  assert.match(md, /《雾屿灯塔》/);
  assert.match(md, /\*\*乙\*\*：我推开灯塔的门/);
  assert.match(md, /门轴发出/);

  await hostCl.close(); await g1.close(); await g2.close();
  await host.close();
});

/* ============================== 6. 多角色引擎 / AI GM ============================== */

function makeSession(people) {
  const sc = clone(BUILTIN_SCENARIO);
  return {
    participants: people.map((p) => ({ playerId: p.playerId, name: p.name, isGM: false, character: clone(p.character) })),
    character: clone(people[0].character),
    sceneIndex: 0, visited: ['s1'], cluesFound: [], handouts: [], log: [], suggestions: [], turn: 0, finished: false,
  };
}

test('多角色引擎：fallback.act 传入 opts.character 只对行动者检定，旧调用不传 opts 行为不变', () => {
  const A = makeChar('林默');
  const B = makeChar('周澜');
  const session = makeSession([{ playerId: 'pA', name: '甲', character: A }, { playerId: 'pB', name: '乙', character: B }]);
  const actorA = session.participants[0].character;
  const beforeB = clone(session.participants[1].character);
  const r = fallback.act(session, clone(BUILTIN_SCENARIO), '用【侦查】查看码头的木桩', { character: actorA });
  const check = r.entries.find((e) => e.type === 'check');
  assert.equal(check.meta.actorName, '林默');
  assert.deepEqual(session.participants[1].character, beforeB, '非行动者角色不应被修改');

  // 单人旧调用（不传 opts）仍使用 session.character
  const solo = { character: clone(B), sceneIndex: 0, visited: [], cluesFound: [], handouts: [], log: [], turn: 0, finished: false };
  const r2 = fallback.act(solo, clone(BUILTIN_SCENARIO), '用【聆听】听一听雾里的动静');
  const c2 = r2.entries.find((e) => e.type === 'check');
  assert.equal(c2.meta.actorName || solo.character.name, '周澜');
  assert.ok(Array.isArray(r2.suggestions));
});

test('多角色 AI 守密人：系统提示列出全部调查员与轮次行动者，skill_check/apply_effect 支持 actor 参数', () => {
  const A = makeChar('林默', { hp: 10, san: 65 });
  const B = makeChar('周澜', { hp: 12, san: 70 });
  const session = makeSession([{ playerId: 'pA', name: '甲', character: A }, { playerId: 'pB', name: '乙', character: B }]);
  session.actorPlayerId = 'pA';
  session.actorName = '甲';
  session.actorCharacter = session.participants[0].character;
  const prompt = gm.buildSystemPrompt(session, clone(BUILTIN_SCENARIO), { strictness: '按规则书', narrativeScale: '标准' });
  assert.match(prompt, /甲/);
  assert.match(prompt, /乙/);
  assert.match(prompt, /本轮行动者：甲/);
  assert.match(prompt, /用“你们”称呼全体/);
  assert.ok(gm.TOOLS.find((t) => t.function.name === 'skill_check').function.parameters.properties.actor);
  assert.ok(gm.TOOLS.find((t) => t.function.name === 'apply_effect').function.parameters.properties.actor);

  const entries = [];
  const ctx = { session, scenario: clone(BUILTIN_SCENARIO), entries, actorCharacter: session.participants[0].character };
  // apply_effect 缺省作用于行动者甲
  gm.executeTool('apply_effect', { san: -3 }, ctx);
  assert.equal(session.participants[0].character.san, 62);
  assert.equal(session.participants[1].character.san, 70);
  // apply_effect 指定 actor=乙 → 只扣乙
  const res = gm.executeTool('apply_effect', { hp: -4, actor: '乙' }, ctx);
  assert.equal(res.actor, '乙');
  assert.equal(session.participants[1].character.hp, 8);
  assert.equal(session.participants[0].character.hp, 10);
  // skill_check 指定 actor=乙：只以乙为对象，不改甲
  const res2 = gm.executeTool('skill_check', { skill: '侦查', actor: '乙' }, ctx);
  assert.equal(res2.actor, '乙');
  const checkEntry = entries[entries.length - 1];
  assert.equal(checkEntry.type, 'check');
  assert.equal(checkEntry.meta.actorName, '乙');
  assert.match(checkEntry.text, /^【乙】/);
  assert.ok(res2.roll >= 1 && res2.roll <= 100);
});

test('AI GM 分线闭环（mock LLM）：每线单角色提示词，A 的行动/检定/数值变化不进入 B 的线', async () => {
  const requests = [];
  let i = 0;
  const script = [
    {
      id: 'c1', model: 'm', usage: { prompt_tokens: 100, completion_tokens: 20 },
      choices: [{ message: { role: 'assistant', content: null, tool_calls: [
        { id: 't1', type: 'function', function: { name: 'skill_check', arguments: JSON.stringify({ skill: '侦查', actor: '乙' }) } },
        { id: 't2', type: 'function', function: { name: 'apply_effect', arguments: JSON.stringify({ san: -2, actor: '乙' }) } },
      ] }, finish_reason: 'tool_calls' }],
    },
    {
      id: 'c2', model: 'm', usage: { prompt_tokens: 150, completion_tokens: 60 },
      choices: [{ message: { role: 'assistant', content: '甲俯身查看木桩，脸色微微发白。\n\n**你们可以尝试：**\n1. 用【聆听】细听雾里的动静\n2. 走向灯塔' }, finish_reason: 'stop' }],
    },
  ];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      requests.push(JSON.parse(body));
      const reply = script[Math.min(i, script.length - 1)];
      i += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    const game = new RoomGame({
      scenario: BUILTIN_SCENARIO, mode: 'ai',
      settings: { useAI: true, baseUrl: `http://127.0.0.1:${port}/v1`, model: 'mock-model', strictness: '按规则书', narrativeScale: '标准' },
      apiKey: 'sk-test', hasKey: true,
    });
    const A = makeChar('林默', { san: 65 });
    const B = makeChar('周澜', { san: 70 });
    game.start([
      { playerId: 'pA', name: '甲', isHost: true, isGM: false, character: A },
      { playerId: 'pB', name: '乙', isHost: false, isGM: false, character: B },
    ]);
    const lineA = game.lineOf('pA');
    const lineB = game.lineOf('pB');
    const bLogBefore = lineB.log.length;
    const r = await game.handleAction('pA', '我检查木桩');
    const types = r.entries.map((e) => e.type);
    assert.equal(types[0], 'player');
    assert.ok(types.includes('gm') && types.includes('check'));

    const sys = requests[0].messages[0].content;
    assert.match(sys, /调查员：林默/, '每线单角色会话，提示词只含自己的调查员');
    assert.equal(sys.includes('周澜'), false, '不把其他玩家的角色带进 prompt（防串线）');
    assert.equal(sys.includes('本轮行动者'), false);
    assert.match(requests[0].messages[1].content, /^玩家行动：我检查木桩/);
    assert.equal(requests[0].messages[1].content.includes('本轮行动者'), false);

    // 工具里的 actor=乙 在单人线里找不到其他角色 → 只作用于本线行动者甲
    assert.equal(lineA.character.san, 63, 'A 线角色被 apply_effect 扣 2 SAN');
    assert.equal(lineB.character.san, 70, 'B 线角色完全不受影响');
    assert.equal(lineB.character.hp, B.hp);
    assert.equal(lineB.turn, 0);
    assert.equal(lineB.log.length, bLogBefore, 'B 的日志没有新增 A 的检定/旁白');
    assert.equal(lineB.log.some((e) => e.type === 'check' || e.type === 'player'), false);
    assert.deepEqual(lineA.suggestions, ['用【聆听】细听雾里的动静', '走向灯塔']);
    assert.ok(lineA.log.some((e) => e.type === 'player' && e.meta && e.meta.name === '甲'));
    assert.ok(lineA.log.some((e) => e.type === 'check' && e.meta.actorName === '甲'));
    // 快照隔离：A 快照含自己的检定/旁白与选项；B 快照只含 B 自己的线
    const members = [
      { playerId: 'pA', name: '甲', isHost: true, ready: true, online: true, character: lineA.character },
      { playerId: 'pB', name: '乙', isHost: false, ready: true, online: true, character: lineB.character },
    ];
    const room = {
      code: '123456', phase: 'playing', mode: 'ai', options: {}, relay: false, seq: 1, scenario: game.publicState().scenario,
      members, gameState: game.fullState(),
    };
    const snapA = P.buildSnapshot(room, 'pA');
    const snapB = P.buildSnapshot(room, 'pB');
    assert.equal(snapA.suggestions.length, 2);
    assert.ok(snapA.log.some((e) => e.type === 'gm'));
    assert.equal(JSON.stringify(snapB).includes('甲俯身'), false, 'B 快照不含 A 的旁白');
    assert.equal(snapB.log.some((e) => e.type === 'check'), false);
    assert.ok(snapB.suggestions.length >= 2);
  } finally {
    server.close();
  }
});

/* ============================== 7. 中继模式等价 ============================== */

async function startRelay() {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'index.cjs')], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  for (let i = 0; i < 60; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    await sleep(100);
    try {
      // eslint-disable-next-line no-await-in-loop
      const r = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (r.ok) return { port, child };
    } catch (_) { /* not ready */ }
    if (child.exitCode != null) break;
  }
  try { child.kill(); } catch (_) { /* ignore */ }
  throw new Error('relay did not start: ' + out);
}

test('中继服务器：房间/加入/准备/开始/行动转发等价，事件 seq 递增，宾客无秘密，/healthz 可用', async () => {
  const relay = await startRelay();
  try {
    // healthz
    const h = await (await fetch(`http://127.0.0.1:${relay.port}/healthz`)).json();
    assert.equal(h.ok, true);

    // 房主代理（模拟 Electron 主进程通过中继跑 RoomGame）
    const hostToken = 'b'.repeat(48);
    const agent = new WebSocket(`ws://127.0.0.1:${relay.port}`);
    await new Promise((res, rej) => { agent.once('open', res); agent.once('error', rej); });
    const agentMsgs = [];
    let game = null;
    let members = [];
    const sendAgent = (m) => agent.send(JSON.stringify(m));
    const handleIntent = makeIntentHandler({
      game: { get start() { return game.start.bind(game); }, get handleAction() { return game.handleAction.bind(game); }, get handleDice() { return game.handleDice.bind(game); }, get handleGmAction() { return game.handleGmAction.bind(game); } },
      getMembers: () => members,
      pub: (evt, toPid) => sendAgent(Object.assign({ t: 'host:event', roomCode, event: evt }, toPid ? { to: toPid } : {})),
      sync: () => sendAgent({ t: 'host:state', roomCode, state: game.fullState() }),
      sendError: (clientId, message) => sendAgent({ t: 'host:error', roomCode, playerId: clientId, code: 'BAD_STATE', message }),
    });
    let roomCode = '';
    agent.on('message', async (data) => {
      const m = JSON.parse(String(data));
      agentMsgs.push(m);
      if (m.t === 'host:intent') {
        if (Array.isArray(m.members)) members = m.members;
        await handleIntent(null, m.playerId, m.msg);
      } else if (m.t === 'host:presence') {
        if (Array.isArray(m.members)) members = m.members;
      }
    });
    const created = new Promise((resolve, reject) => {
      const onMsg = (data) => {
        const m = JSON.parse(String(data));
        if (m.t === 'relay:hostCreated') { agent.off('message', onMsg); resolve(m); }
        if (m.t === 'room:error') { agent.off('message', onMsg); reject(new Error(m.message)); }
      };
      agent.on('message', onMsg);
    });
    game = new RoomGame({ scenario: BUILTIN_SCENARIO, mode: 'ai', settings: { useAI: false }, apiKey: '', hasKey: false });
    agent.send(JSON.stringify({ t: 'relay:hostCreate', hostToken, mode: 'ai', scenario: publicScenario(BUILTIN_SCENARIO), options: { mode: 'ai' } }));
    const cr = await created;
    roomCode = cr.roomCode;
    assert.match(roomCode, /^\d{6}$/);

    // 房主渲染层（普通客户端）带 hostToken 通过中继加入
    const hostCl = await Client.connect(relay.port);
    hostCl.send({ t: 'room:join', code: roomCode, name: '房主', character: makeChar('林默'), hostToken });
    const hj = await hostCl.waitFor((m) => m.t === 'room:joined');
    assert.equal(hj.you.isHost, true);
    const { c: guestCl, joined: gj } = await joinClient(relay.port, { code: roomCode, name: '玩家乙', character: makeChar('周澜') });
    assert.equal(gj.t, 'room:joined');
    assert.equal(gj.state.members.length, 2);

    // 房主客户端在开始前不准备会被拒
    hostCl.send({ t: 'room:start' });
    const err1 = await hostCl.waitFor((m) => m.t === 'room:error');
    assert.equal(err1.code, 'NOT_READY');

    hostCl.send({ t: 'room:ready', ready: true });
    guestCl.send({ t: 'room:ready', ready: true });
    await hostCl.waitFor((m) => m.t === 'room:state' && m.state.members.every((x) => x.ready));
    hostCl.send({ t: 'room:start' });
    const started = await guestCl.waitFor((m) => m.t === 'room:state' && m.state.phase === 'playing' && m.state.log.length > 0);
    assert.ok(started.state.log.length > 0);

    // 宾客行动 → 经中继转发给房主代理 → 房主广播事件
    let turn = 0;
    let ok = false;
    for (let i = 0; i < 14 && !ok; i += 1) {
      turn += 1;
      guestCl.send({ t: 'room:act', text: '用【侦查】查看码头的木桩' });
      // eslint-disable-next-line no-await-in-loop
      const st = await waitTurn(guestCl, turn);
      ok = st.state.cluesFound.includes('s1c1');
    }
    assert.equal(ok, true);
    const evs = guestCl.events().filter((e) => !['gm_thinking', 'suggestions', 'presence'].includes(e.type));
    for (let i = 1; i < guestCl.events().length; i += 1) {
      const all = guestCl.events();
      assert.ok(all[i].seq > all[i - 1].seq);
    }
    const types = evs.map((e) => e.type);
    const aIdx = types.indexOf('action');
    const cIdx = types.indexOf('check', aIdx);
    const gIdx = types.indexOf('gm', cIdx);
    const clueIdx = types.indexOf('clue');
    assert.ok(aIdx >= 0 && cIdx > aIdx && gIdx > cIdx, '中继模式事件顺序应等价于直连：action → check → gm');
    assert.ok(clueIdx > gIdx);
    const checkEv = evs.find((e) => e.type === 'check');
    assert.equal(checkEv.meta.actorName, '周澜');
    const guestFinal = guestCl.messages.filter((m) => m.t === 'room:state').slice(-1)[0].state;
    assert.ok(guestFinal.clues.some((c) => c.id === 's1c1'));
    const hostRelayFinal = hostCl.messages.filter((m) => m.t === 'room:state').slice(-1)[0].state;
    assert.equal(hostRelayFinal.clues.length, 0, '宾客通过中继的行动/线索不下发给房主自己的线');
    // 中继模式下下发的 state 同样经过投影：不含未发现线索文本
    const rawClue2 = BUILTIN_SCENARIO.scenes[0].clues.find((c) => c.id === 's1c2').text;
    assert.equal(JSON.stringify(hostCl.messages.filter((m) => m.t === 'room:state' && m.state.you)).includes(rawClue2), false);
    // 聊天经中继广播
    hostCl.send({ t: 'room:chat', text: '中继聊天测试' });
    const chat = await guestCl.waitFor((m) => m.t === 'room:event' && m.event.type === 'chat' && m.event.text === '中继聊天测试');
    assert.equal(chat.event.meta.name, '房主');

    await hostCl.close(); await guestCl.close();
    try { agent.close(); } catch (_) { /* ignore */ }
  } finally {
    try { relay.child.kill(); } catch (_) { /* ignore */ }
  }
});
