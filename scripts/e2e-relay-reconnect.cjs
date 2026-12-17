'use strict';
/**
 * 真实 Electron + 本机中继 + TCP 代理 的端到端验证（v0.5）：
 * 1) 设置页填写 http://127.0.0.1:<proxy> 不点保存 → 切到联机页 → 选中继 → 建房成功（#8 自动保存/规范化/就地输入）
 * 2) 中继模式下强制断开房主全部 WebSocket（经代理）→ 2 秒内自动 relay:hostResume 恢复、无“房主离线”刷屏、房间未解散
 * 3) 恢复后脚本玩家继续行动可正常得到结果；房主 UI 一直在对局页
 */
const { spawn } = require('node:child_process');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const PROJECT = path.join(__dirname, '..');
const WebSocket = require(path.join(PROJECT, 'node_modules', 'ws'));
const { BUILTIN_CHARACTER } = require(path.join(PROJECT, 'electron', 'builtin.cjs'));
const ELECTRON = process.env.COCRAFT_EXE || path.join(PROJECT, 'node_modules', 'electron', 'dist', 'electron.exe');
const IS_PACKAGED_EXE = !!process.env.COCRAFT_EXE;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const getJson = (url) => new Promise((res, rej) => {
  http.get(url, (r) => { let b = ''; r.on('data', (c) => { b += c; }); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej);
});
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function startTcpProxy(targetPort) {
  const pairs = new Set();
  const server = net.createServer((client) => {
    const upstream = net.connect(targetPort, '127.0.0.1');
    const pair = { client, upstream };
    pairs.add(pair);
    client.pipe(upstream);
    upstream.pipe(client);
    const cleanup = () => { pairs.delete(pair); try { client.destroy(); } catch (_) { /* ignore */ } try { upstream.destroy(); } catch (_) { /* ignore */ } };
    client.on('error', cleanup);
    upstream.on('error', cleanup);
    client.on('close', cleanup);
    upstream.on('close', cleanup);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port,
    dropAll: () => { for (const p of [...pairs]) { try { p.client.destroy(); } catch (_) { /* ignore */ } try { p.upstream.destroy(); } catch (_) { /* ignore */ } } pairs.clear(); },
    close: () => new Promise((r) => { for (const p of [...pairs]) { try { p.client.destroy(); } catch (_) { /* ignore */ } try { p.upstream.destroy(); } catch (_) { /* ignore */ } } server.close(() => r()); }),
  })));
}

(async () => {
  const relayPort = await freePort();
  const relay = spawn(process.execPath, [path.join(PROJECT, 'server', 'index.cjs')], { env: { ...process.env, PORT: String(relayPort) }, stdio: ['ignore', 'pipe', 'pipe'] });
  relay.stdout.on('data', () => {});
  relay.stderr.on('data', (d) => process.stderr.write('[relay] ' + d));
  for (let i = 0; i < 60; i += 1) { await sleep(100); try { const r = await fetch(`http://127.0.0.1:${relayPort}/healthz`); if (r.ok) break; } catch (_) { /* wait */ } }
  const proxy = await startTcpProxy(relayPort);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocraft-relay-reconnect-'));
  const debugPort = await freePort();
  const app = spawn(ELECTRON, [...(IS_PACKAGED_EXE ? [] : ['.']), `--remote-debugging-port=${debugPort}`, '--disable-gpu', '--no-sandbox'], {
    cwd: PROJECT,
    env: { ...process.env, COCRAFT_DATA_DIR: dataDir, COCRAFT_ALLOW_MULTI: '1' },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  const result = { ok: false };
  let cdp = null;
  let guest = null;
  const gq = [];
  const gsend = (m) => { if (guest && guest.readyState === 1) guest.send(JSON.stringify(m)); };
  const gwait = async (pred, ms = 10000, label = '') => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const i = gq.findIndex(pred);
      if (i >= 0) return gq.splice(i, 1)[0];
      await sleep(40);
    }
    throw new Error('guest timeout ' + label + '; got ' + gq.map((m) => m.t + (m.code ? ':' + m.code : '') + (m.event ? ':' + m.event.type : '')).join(','));
  };
  try {
    let target = null;
    for (let i = 0; i < 100; i += 1) {
      await sleep(300);
      try { const list = await getJson(`http://127.0.0.1:${debugPort}/json`); target = list.find((t) => t.type === 'page' && t.url && t.url.includes('index.html')); if (target && target.webSocketDebuggerUrl) break; } catch (_) { /* wait */ }
    }
    if (!target) throw new Error('CDP target not found');
    cdp = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((res, rej) => { cdp.once('open', res); cdp.once('error', rej); });
    let id = 0; const pending = new Map();
    cdp.on('message', (d) => { const m = JSON.parse(String(d)); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
    const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); cdp.send(JSON.stringify({ id: i, method, params })); });
    const evaluate = async (expression) => {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.result && r.result.exceptionDetails) throw new Error('eval: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 300));
      return r.result && r.result.result ? r.result.result.value : undefined;
    };
    for (let i = 0; i < 60; i += 1) {
      if (await evaluate(`typeof window.api !== 'undefined' && !!window.__cocraftNav && !!document.querySelector('.brand-name')`).catch(() => false)) break;
      await sleep(250);
    }

    // 1) 设置页输入 http://127.0.0.1:<proxy>（不点保存），等待自动保存
    await evaluate(`window.__cocraftNav('settings')`);
    await sleep(800);
    const typed = await evaluate(`(function(){ const panels=[...document.querySelectorAll('.panel')]; const p=panels.find((x)=>/联机与中继/.test(x.textContent||'')); if(!p) return 'no-panel'; const inp=p.querySelector('input'); if(!inp) return 'no-input'; const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set; setter.call(inp, 'http://127.0.0.1:${proxy.port}'); inp.dispatchEvent(new Event('input',{bubbles:true})); return inp.value; })()`);
    result.settingsTyped = typed;
    await sleep(900); // 500ms 防抖自动保存 + IPC
    result.autoSaved = await evaluate(`window.api.invoke('settings:get').then((s) => s.relayUrl)`);
    if (result.autoSaved !== `ws://127.0.0.1:${proxy.port}/`) throw new Error('设置页联机地址未自动保存/规范化：' + result.autoSaved);

    // 2) 不点保存直接切到联机页 → 选中继 → 不报“未填写”，就地显示地址并建房成功
    await evaluate(`window.__cocraftNav('multi')`);
    await sleep(800);
    const switched = await evaluate(`(function(){ const panel=document.querySelector('.multi-panel'); if(!panel) return 'no-panel'; const s=[...panel.querySelectorAll('select')].find((x)=>[...x.options].some((o)=>o.value==='relay')); if(!s) return 'no-select'; const setter=Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype,'value').set; setter.call(s,'relay'); s.dispatchEvent(new Event('change',{bubbles:true})); return 'ok'; })()`);
    result.switched = switched;
    await sleep(500);
    result.inlineRelay = await evaluate(`(function(){ const box=document.querySelector('.relay-inline'); if(!box) return null; const inp=box.querySelector('input'); return { value: inp ? inp.value : '', hint: box.innerText.replace(/\\s+/g,' ').slice(0,180), builtinBtn: /使用内置中继/.test(box.innerText) }; })()`);
    result.joinPrefilled = await evaluate(`(function(){ const tabs=[...document.querySelectorAll('.multi-tabs button')]; const j=tabs.find((b)=>/加入房间/.test(b.textContent||'')); if(!j) return 'no-tab'; j.click(); return new Promise((r)=>setTimeout(()=>{ const inp=document.querySelector('.multi-form input[placeholder*="7799"]'); r(inp ? inp.value : ''); }, 300)); })()`);
    // 回到创建标签并建房
    await evaluate(`(function(){ const b=[...document.querySelectorAll('.multi-tabs button')].find((x)=>/创建房间/.test(x.textContent||'')); if(b) b.click(); })()`);
    await sleep(300);
    result.createClicked = await evaluate(`(function(){ const b=[...document.querySelectorAll('.multi-panel button')].find((x)=>/创建联机房间/.test(x.textContent||'')); if(!b) return false; b.click(); return true; })()`);
    let roomCode = '';
    for (let i = 0; i < 60; i += 1) {
      await sleep(200);
      roomCode = await evaluate(`(function(){ const el=document.querySelector('.room-code'); return el ? el.textContent.trim() : ''; })()`);
      if (/^\\d{6}$/.test(roomCode)) break;
    }
    result.roomCode = roomCode;
    if (!/^\d{6}$/.test(roomCode)) throw new Error('中继建房失败：' + (await evaluate(`document.body.innerText.slice(0, 300)`)));
    const status1 = await evaluate(`window.api.invoke('room:hostStatus')`);
    result.hostStatus = status1;
    if (!status1 || !status1.hosting || !status1.relay) throw new Error('房主未处于中继模式');

    // 3) 脚本玩家直连中继加入并准备；房主 UI 准备、开始
    guest = new WebSocket(`ws://127.0.0.1:${relayPort}`);
    guest.on('message', (d) => { try { gq.push(JSON.parse(String(d))); } catch (_) { /* ignore */ } });
    await new Promise((res, rej) => { guest.once('open', res); guest.once('error', rej); });
    gsend({ t: 'room:join', code: roomCode, name: '中继玩家', character: Object.assign({}, BUILTIN_CHARACTER, { name: '周澜' }) });
    const joined = await gwait((m) => m.t === 'room:joined', 8000, 'joined');
    result.guestJoined = { playerId: joined.you.playerId, members: joined.state.members.length };
    gsend({ t: 'room:ready', ready: true });
    await sleep(400);
    result.hostReadyClicked = await evaluate(`(function(){ const row=[...document.querySelectorAll('.member-row')].find((r)=>/你/.test(r.textContent||'')); if(!row) return false; const b=[...row.querySelectorAll('button')].find((x)=>/^准备$/.test((x.textContent||'').trim())); if(b){ b.click(); return true; } return false; })()`);
    await gwait((m) => m.t === 'room:state' && m.state.members.length === 2 && m.state.members.every((x) => x.ready), 8000, 'all ready');
    await sleep(350);
    result.startClicked = await evaluate(`(function(){ const b=[...document.querySelectorAll('button')].find((x)=>/开始游戏/.test(x.textContent||'') && !x.disabled); if(b){ b.click(); return true; } return false; })()`);
    await gwait((m) => m.t === 'room:state' && m.state.phase === 'playing' && m.state.log.length > 0, 10000, 'started');
    gsend({ t: 'room:act', text: '用【侦查】查看码头的木桩' });
    const st1 = await gwait((m) => m.t === 'room:state' && m.state.turn === 1, 15000, 'turn 1');
    result.beforeDrop = { turn: st1.state.turn, hasCheck: st1.state.log.some((e) => e.type === 'check'), hostOnPlay: await evaluate(`!!document.querySelector('.play-body')`), hostPlayerEntries: await evaluate(`document.querySelectorAll('.entry-player').length`) };

    // 4) 强制断开房主的全部 WS（host agent + host 渲染层经代理），测恢复时间
    gq.length = 0;
    const t0 = Date.now();
    proxy.dropAll();
    // 中继在重新收到 host:state 后会广播 room:state 给宾客（含房主恢复后的全量状态）
    let resumedMs = -1;
    try {
      await gwait((m) => m.t === 'room:state', 3000, 'state after resume');
      resumedMs = Date.now() - t0;
    } catch (_) { resumedMs = -1; }
    result.resumedMs = resumedMs;
    await sleep(1800); // 若未重连，2.5s 后会广播“房主暂时离线”；确保没有
    const sysAfterDrop = gq.filter((m) => m.t === 'room:event' && m.event && m.event.type === 'system').map((m) => m.event.text);
    const closedAfterDrop = gq.some((m) => m.t === 'room:closed');
    result.offlineNoise = sysAfterDrop;
    result.roomClosedAfterDrop = closedAfterDrop;
    result.hostStillHosting = await evaluate(`window.api.invoke('room:hostStatus')`);
    // 5) 恢复后脚本玩家继续行动 → 正常得到结果
    gsend({ t: 'room:act', text: '我看看四周的动静' });
    let st2 = null;
    try { st2 = await gwait((m) => m.t === 'room:state' && m.state.turn >= 2, 8000, 'turn 2 after resume'); } catch (e) {
      const errEv = await gwait((m) => m.t === 'room:error', 500, 'err'); // 不应发生
      throw new Error('恢复后行动失败: ' + (errEv.message || '') + ' / ' + e.message);
    }
    result.afterDrop = { turn: st2.state.turn, hostOnPlay: await evaluate(`!!document.querySelector('.play-body')`) };
    result.ok = result.autoSaved === `ws://127.0.0.1:${proxy.port}/`
      && result.hostStatus && result.hostStatus.hosting && result.hostStatus.relay
      && result.beforeDrop.turn === 1 && result.beforeDrop.hostOnPlay
      && result.resumedMs >= 0 && result.resumedMs < 2000
      && result.offlineNoise.length === 0 && !result.roomClosedAfterDrop
      && result.hostStillHosting && result.hostStillHosting.hosting
      && result.afterDrop.turn >= 2 && result.afterDrop.hostOnPlay;
    await evaluate(`window.api.invoke('room:hostStop')`).catch(() => {});
  } catch (e) {
    result.error = String((e && e.message) || e);
  } finally {
    try { if (guest) guest.close(); } catch (_) { /* ignore */ }
    try { if (cdp) cdp.close(); } catch (_) { /* ignore */ }
    try { app.kill(); } catch (_) { /* ignore */ }
    try { await proxy.close(); } catch (_) { /* ignore */ }
    try { relay.kill(); } catch (_) { /* ignore */ }
    await sleep(400);
    console.log(JSON.stringify(result, null, 2));
    process.exit(result.ok ? 0 : 1);
  }
})();
