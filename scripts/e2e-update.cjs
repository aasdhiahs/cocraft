'use strict';
/**
 * 真实 electron-updater 端到端验证（本地测试源）：
 * 启动已打包的 0.3.0（win-unpacked），经 CDP 驱动渲染层调用 update:* IPC，
 * 验证 检查更新 → 发现 0.3.1 → 真实下载 → sha512 校验通过 → downloaded。
 */
const { spawn } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const EXE = process.argv[2];
const FEED = process.argv[3] || 'http://127.0.0.1:9000';
const DEBUG_PORT = Number(process.argv[4] || 9333);
const OUT_DIR = process.argv[5] || path.join(os.tmpdir(), 'cocraft-update-e2e');
const MODE = process.argv[6] || 'normal';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(url) {
  return new Promise((res, rej) => {
    http.get(url, (r) => {
      let b = '';
      r.on('data', (c) => { b += c; });
      r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}

async function launch() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocraft-e2e-data-'));
  const child = spawn(EXE, [`--remote-debugging-port=${DEBUG_PORT}`, '--disable-gpu', '--no-sandbox'], {
    env: { ...process.env, COCRAFT_DATA_DIR: dataDir, COCRAFT_UPDATE_FEED: FEED },
    stdio: 'ignore',
  });
  let target = null;
  for (let i = 0; i < 60; i += 1) {
    await sleep(500);
    try {
      const list = await getJson(`http://127.0.0.1:${DEBUG_PORT}/json`);
      target = list.find((t) => t.type === 'page' && t.url && t.url.includes('index.html'));
      if (target && target.webSocketDebuggerUrl) break;
    } catch (_) { /* not up yet */ }
  }
  if (!target) {
    try { child.kill(); } catch (_) { /* ignore */ }
    throw new Error('CDP target not found');
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}) => new Promise((res) => {
    const i = ++id;
    pending.set(i, res);
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.result && r.result.exceptionDetails) {
      throw new Error('eval error: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 400));
    }
    return r.result && r.result.result ? r.result.result.value : undefined;
  };
  const shot = async (name) => {
    const r = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(OUT_DIR, name), Buffer.from(r.result.data, 'base64'));
  };
  // 等渲染层就绪
  for (let i = 0; i < 40; i += 1) {
    const ok = await evaluate(`typeof window.api !== 'undefined' && !!window.__cocraftNav && !!document.querySelector('.brand-name')`).catch(() => false);
    if (ok) break;
    await sleep(250);
  }
  return { child, evaluate, shot, ws, dataDir };
}

async function waitStatus(evaluate, wanted, timeoutMs) {
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    last = await evaluate(`window.api.invoke('update:getState')`);
    if (last && wanted.includes(last.status)) return last;
    await sleep(200);
  }
  return last;
}

(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const app = await launch();
  const result = { mode: MODE, feed: FEED, states: [], ok: false };
  try {
    await app.evaluate(`window.__cocraftNav('settings')`);
    await sleep(700);
    await app.evaluate(`(function(){ const el = document.querySelector('.update-panel'); if (el) el.scrollIntoView({ block: 'start' }); return true; })()`);
    await sleep(400);
    const initial = await app.evaluate(`window.api.invoke('update:getState')`);
    result.initial = { status: initial.status, currentVersion: initial.currentVersion, feedUrl: initial.feedUrl, feedSource: initial.feedSource, portable: initial.portable };
    await app.shot('01-update-idle.png');

    // 手动检查更新
    await app.evaluate(`window.api.invoke('update:check').catch(function(e){ return { error: String(e) }; })`);
    const checked = await waitStatus(app.evaluate, ['available', 'not-available', 'error'], 20000);
    result.checked = { status: checked.status, latestVersion: checked.latestVersion, releaseNotes: checked.releaseNotes, error: checked.error, feedSource: checked.feedSource, portable: checked.portable, canInstall: checked.canInstall, downloadUrl: checked.downloadUrl, message: checked.message };
    result.states.push(checked.status);
    await app.shot('02-update-available.png');
    if (MODE === 'portable') {
      result.ok = checked.status === 'available' && checked.portable === true && checked.canInstall === false
        && /^http:\/\/127\.0\.0\.1:9000\/CoCraft-Setup-0\.3\.1\.exe$/.test(checked.downloadUrl || '');
      return;
    }
    if (checked.status !== 'available' || checked.latestVersion !== '0.3.1') throw new Error('expected available 0.3.1, got ' + JSON.stringify(result.checked));

    // 真实下载（不 await，轮询状态记录进度）
    await app.evaluate(`window.api.invoke('update:download').catch(function(e){ return { error: String(e) }; })`);
    const percents = [];
    const end = Date.now() + 180000;
    let downloaded = null;
    let shotMid = false;
    while (Date.now() < end) {
      const st = await app.evaluate(`window.api.invoke('update:getState')`);
      if (st.status === 'downloading') {
        if (!percents.includes(st.percent)) percents.push(st.percent);
        if (!shotMid) { await app.shot('03-update-downloading.png'); shotMid = true; }
      }
      if (st.status === 'downloaded' || st.status === 'error') { downloaded = st; break; }
      await sleep(120);
    }
    result.progressPercents = percents;
    result.downloaded = downloaded ? { status: downloaded.status, percent: downloaded.percent, latestVersion: downloaded.latestVersion, canInstall: downloaded.canInstall, error: downloaded.error, errorKind: downloaded.errorKind } : null;
    result.states.push(downloaded ? downloaded.status : 'timeout');
    await sleep(300);
    await app.shot('04-update-after-download.png');

    if (MODE === 'normal') {
      result.ok = !!downloaded && downloaded.status === 'downloaded' && downloaded.percent === 100 && downloaded.canInstall === true;
    } else if (MODE === 'tampered') {
      result.ok = !!downloaded && downloaded.status === 'error' && downloaded.errorKind === 'download' && /校验未通过/.test(downloaded.error || '') && !downloaded.canInstall;
    }
  } catch (e) {
    result.error = String((e && e.message) || e);
  } finally {
    try { app.ws.close(); } catch (_) { /* ignore */ }
    try { app.child.kill(); } catch (_) { /* ignore */ }
    await sleep(600);
    fs.writeFileSync(path.join(OUT_DIR, `result-${MODE}.json`), JSON.stringify(result, null, 2), 'utf8');
    console.log(JSON.stringify(result, null, 2));
  }
})();
