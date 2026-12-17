'use strict';
/** 真实 Electron 客户端 + 中继服务器端到端验证（房主在 UI 选「中继服务器」创建房间） */
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WebSocket = require('C:/Users/27342/WorkBuddy/2026-12-17-14-57-28/cocraft/node_modules/ws');
const { BUILTIN_CHARACTER } = require('C:/Users/27342/WorkBuddy/2026-12-17-14-57-28/cocraft/electron/builtin.cjs');

const PROJECT = 'C:/Users/27342/WorkBuddy/2026-12-17-14-57-28/cocraft';
const EXE = process.env.COCRAFT_EXE || path.join(PROJECT, 'release-v8/win-unpacked/CoCraft.exe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJson = (url) => new Promise((res, rej) => { http.get(url, (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej); });

function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); }); }

(async () => {
  const relayPort = await freePort();
  const relay = spawn(process.execPath, [path.join(PROJECT, 'server/index.cjs')], { env: { ...process.env, PORT: String(relayPort) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let relayOut = '';
  relay.stdout.on('data', (d) => { relayOut += d; });
  relay.stderr.on('data', (d) => { relayOut += d; });
  for (let i = 0; i < 60; i += 1) { await sleep(100); try { const r = await fetch(`http://127.0.0.1:${relayPort}/healthz`); if (r.ok) break; } catch (_) {} }

  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocraft-relay-e2e-'));
  const debugPort = 9340;
  const app = spawn(EXE, [`--remote-debugging-port=${debugPort}`, '--disable-gpu', '--no-sandbox'], { env: { ...process.env, COCRAFT_DATA_DIR: dataDir }, stdio: ['ignore', 'ignore', 'ignore'] });
  const result = { ok: false };
  let ws = null; let guest = null;
  try {
    let target = null;
    for (let i = 0; i < 80; i += 1) {
      await sleep(400);
      try { const list = await getJson(`http://127.0.0.1:${debugPort}/json`); target = list.find((t) => t.type === 'page' && t.url && t.url.includes('index.html')); if (target && target.webSocketDebuggerUrl) break; } catch (_) {}
    }
    if (!target) throw new Error('no CDP target');
    ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    let id = 0; const pending = new Map();
    ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
    const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.result && r.result.exceptionDetails) throw new Error('eval: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 300));
      return r.result && r.result.result ? r.result.result.value : undefined;
    };
    for (let i = 0; i < 40; i += 1) { if (await evaluate(`typeof window.api !== 'undefined' && !!window.__cocraftNav && !!document.querySelector('.brand-name')`).catch(() => false)) break; await sleep(250); }

    await evaluate(`window.api.invoke('settings:save', { relayUrl: 'ws://127.0.0.1:${relayPort}' })`);
    result.health = await (await fetch(`http://127.0.0.1:${relayPort}/healthz`)).json();
    await evaluate(`window.__cocraftNav('multi')`);
    await sleep(900);
    const switched = await evaluate(`(function(){ const panel = document.querySelector('.multi-panel'); if (!panel) return 'no-panel'; const s = [...panel.querySelectorAll('select')].find((x) => [...x.options].some((o) => o.value === 'relay')); if (!s) return 'no-select'; const setter = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set; setter.call(s, 'relay'); s.dispatchEvent(new Event('change', { bubbles: true })); return 'ok'; })()`);
    result.switched = switched;
    await sleep(400);
    const clicked = await evaluate(`(function(){ const b = [...document.querySelectorAll('.multi-panel button')].find((x) => /创建联机房间/.test(x.textContent || '')); if (b) { b.click(); return true; } return false; })()`);
    let roomCode = '';
    for (let i = 0; i < 50; i += 1) { await sleep(200); roomCode = await evaluate(`(function(){ const el = document.querySelector('.room-code'); return el ? el.textContent.trim() : ''; })()`); if (/^\d{6}$/.test(roomCode)) break; }
    result.clicked = clicked;
    result.roomCode = roomCode;
    result.lobbyText = await evaluate(`(document.body.innerText.includes('联机大厅') + '|' + document.body.innerText.includes('中继地址'))`);
    if (!/^\d{6}$/.test(roomCode)) throw new Error('relay room code not shown; body=' + (await evaluate(`document.body.innerText.slice(0, 300)`)));

    // 脚本玩家直接连中继
    guest = new WebSocket(`ws://127.0.0.1:${relayPort}`);
    const gq = [];
    guest.on('message', (d) => gq.push(JSON.parse(String(d))));
    await new Promise((res, rej) => { guest.once('open', res); guest.once('error', rej); });
    const gsend = (m) => guest.send(JSON.stringify(m));
    const gwait = async (pred, ms = 8000, label = '') => { const end = Date.now() + ms; while (Date.now() < end) { const i = gq.findIndex(pred); if (i >= 0) return gq.splice(i, 1)[0]; await sleep(50); } throw new Error('guest timeout ' + label + '; got ' + gq.map((m) => m.t + (m.code ? ':' + m.code : '') + (m.event ? ':' + m.event.type : '')).join(',')); };
    gsend({ t: 'room:join', code: roomCode, name: '中继玩家', character: Object.assign({}, BUILTIN_CHARACTER, { name: '周澜' }) });
    const joined = await gwait((m) => m.t === 'room:joined', 8000, 'joined');
    result.guestJoined = { playerId: joined.you.playerId, members: joined.state.members.length };
    gsend({ t: 'room:ready', ready: true });
    await sleep(400);

    // 房主端点击「准备」「开始游戏」
    result.hostReadyClicked = await evaluate(`(function(){ const row = [...document.querySelectorAll('.member-row')].find((r) => /你/.test(r.textContent || '')); if (!row) return 'no-row'; const b = [...row.querySelectorAll('button')].find((x) => /^准备$/.test((x.textContent || '').trim())); if (b) { b.click(); return true; } return false; })()`);
    await gwait((m) => m.t === 'room:state' && m.state.members.length === 2 && m.state.members.every((x) => x.ready), 6000, 'all ready');
    await sleep(400);
    result.startClicked = await evaluate(`(function(){ const b = [...document.querySelectorAll('button')].find((x) => /开始游戏/.test(x.textContent || '') && !x.disabled); if (b) { b.click(); return true; } return false; })()`);
    const started = await gwait((m) => m.t === 'room:state' && m.state.phase === 'playing' && m.state.log.length > 0, 10000, 'started');
    await sleep(500);
    gsend({ t: 'room:act', text: '用【侦查】查看码头的木桩' });
    const st = await gwait((m) => m.t === 'room:state' && m.state.turn === 1, 15000, 'turn1');
    await sleep(900);
    result.phase = started.state.phase;
    result.turn = st.state.turn;
    result.hasCheck = st.state.log.some((e) => e.type === 'check');
    // v0.5 分线：房主 UI 只显示自己的剧情线，不出现宾客的行动气泡/台词
    result.hostOwnLineOnly = (await evaluate(`document.querySelectorAll('.entry-player').length`)) === 0;
    result.hostDomOnPlay = await evaluate(`!!document.querySelector('.play-body')`);
    result.ok = result.phase === 'playing' && result.turn === 1 && result.hasCheck === true && result.hostOwnLineOnly === true && result.hostDomOnPlay === true && result.lobbyText === 'true|true';
    await evaluate(`window.api.invoke('room:hostStop')`);
  } catch (e) {
    result.error = String((e && e.message) || e);
    result.body = await (async () => { try { return await (async () => '')(); } catch (_) { return ''; } })();
  } finally {
    try { if (guest) guest.close(); } catch (_) {}
    try { if (ws) ws.close(); } catch (_) {}
    try { app.kill(); } catch (_) {}
    try { relay.kill(); } catch (_) {}
    await sleep(400);
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  }
})();
