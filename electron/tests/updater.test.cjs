'use strict';
/**
 * 远程更新模块单测（不联网、不装包）：
 * 注入 fake autoUpdater / fake fetch，覆盖版本比较、状态机、安装门禁、
 * 静默检查频率与忽略版本、feed 校验与优先级、便携版分支。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createUpdater, compareVersions, isNewer, isAllowedFeedUrl, normalizeFeedUrl, DEFAULT_FEED_URL } = require('../services/updater.cjs');

function makeFake() {
  return {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    forceDevUpdateConfig: false,
    feedUrls: [],
    checkCalls: 0,
    downloadCalls: 0,
    installCalls: [],
    async checkForUpdates() { this.checkCalls += 1; },
    async downloadUpdate() { this.downloadCalls += 1; },
    quitAndInstall(...args) { this.installCalls.push(args); },
    setFeedURL(opts) { this.feedUrls.push(opts); },
  };
}

function makeSettings(extra = {}) {
  return {
    updateFeedUrl: '',
    autoCheckUpdate: true,
    lastUpdateCheckAt: 0,
    dismissedUpdateVersion: '',
    ...extra,
  };
}

function makeUpdater(over = {}) {
  const autoUpdater = over.autoUpdater === undefined ? makeFake() : over.autoUpdater;
  const settings = over.settings || makeSettings();
  const app = over.app || { getVersion: () => '0.2.0', isPackaged: true };
  const env = over.env || {};
  const persistCalls = { n: 0 };
  const u = createUpdater({
    app,
    autoUpdater,
    settings,
    env,
    fetchImpl: over.fetchImpl,
    persist: over.persist || (() => { persistCalls.n += 1; }),
    openExternal: over.openExternal,
    now: over.now,
    checkTimeoutMs: over.checkTimeoutMs,
    defaultFeedUrl: DEFAULT_FEED_URL,
  });
  return { u, autoUpdater, settings, persistCalls };
}

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    return handler(url, opts, calls.length);
  };
  fn.calls = calls;
  return fn;
}

/* ------------------------------ 1. 版本比较 ------------------------------ */

test('版本比较：数值 semver、不降级、v 前缀容错、忽略预发布', () => {
  assert.equal(compareVersions('0.2.0', '0.3.0'), -1);
  assert.equal(compareVersions('0.2.0', '0.10.0'), -1);
  assert.equal(compareVersions('0.10.0', '0.2.0'), 1);
  assert.equal(compareVersions('v1.2.3', '1.2.3'), 0);
  assert.equal(compareVersions('1.2.10', '1.2.9'), 1);
  assert.equal(isNewer('0.3.0', '0.2.0'), true);
  assert.equal(isNewer('v0.10.0', '0.9.9'), true);
  assert.equal(isNewer('0.2.0', '0.2.0'), false);
  assert.equal(isNewer('0.1.9', '0.2.0'), false);
  assert.equal(isNewer('0.3.0-beta', '0.2.0'), false);
  assert.equal(isNewer('not-a-version', '0.2.0'), false);
});

test('版本比较：远端相等或更低时 check 得到 not-available（不允许降级）', async () => {
  for (const remote of ['0.2.0', '0.1.9']) {
    const { u, autoUpdater } = makeUpdater();
    autoUpdater.checkForUpdates = async function () {
      this.checkCalls += 1;
      u.onChecking();
      u.onNotAvailable({ version: remote });
    };
    const r = await u.check({ manual: true });
    assert.equal(r.status, 'not-available');
    assert.equal(r.notify, false);
    assert.equal(r.canInstall, false);
  }
});

/* --------------------------- 2. 状态机与失败分支 --------------------------- */

test('状态机：idle → checking → available → downloading(0→100) → downloaded → install', async () => {
  const { u, autoUpdater } = makeUpdater();
  const seen = [];
  u.onChange((s) => seen.push(s.status));
  assert.equal(u.getState().status, 'idle');

  autoUpdater.checkForUpdates = async function () {
    this.checkCalls += 1;
    u.onChecking();
    u.onAvailable({
      version: 'v0.3.0',
      releaseNotes: '<p>修复若干问题<br/>新增更新面板</p>',
      releaseDate: '2026-12-17T00:00:00.000Z',
    });
  };
  let st = await u.check({ manual: true });
  assert.equal(st.status, 'available');
  assert.equal(st.latestVersion, '0.3.0');
  assert.equal(st.releaseNotes, '修复若干问题 新增更新面板');
  assert.equal(st.notify, true);
  assert.equal(st.canInstall, false);

  let installRejected = false;
  try { u.install(); } catch (_) { installRejected = true; }
  assert.equal(installRejected, true, '未下载完成时不得安装');

  autoUpdater.downloadUpdate = async function () {
    this.downloadCalls += 1;
    u.onProgress({ percent: 0, bytesPerSecond: 0 });
    u.onProgress({ percent: 42, bytesPerSecond: 512 * 1024 });
    u.onProgress({ percent: 100, bytesPerSecond: 512 * 1024 });
    u.onDownloaded({ version: '0.3.0' });
  };
  st = await u.download();
  assert.equal(st.status, 'downloaded');
  assert.equal(st.percent, 100);
  assert.equal(st.canInstall, true);
  assert.equal(st.notify, false);

  // 状态顺序：checking 先于 available，downloading 只在 available 之后，最后 downloaded
  assert.equal(seen[0], 'checking');
  assert.ok(seen.indexOf('available') > 0);
  assert.ok(seen.lastIndexOf('downloading') > seen.indexOf('available'));
  assert.equal(seen[seen.length - 1], 'downloaded');

  u.install();
  assert.equal(autoUpdater.installCalls.length, 1);
  assert.deepEqual(autoUpdater.installCalls[0], [false, true]);
});

test('状态机：检查失败 → error(check)，带中文提示且不能安装', async () => {
  const { u, autoUpdater } = makeUpdater();
  autoUpdater.checkForUpdates = async function () {
    this.checkCalls += 1;
    u.onChecking();
    throw new Error('net::ERR_CONNECTION_REFUSED');
  };
  const st = await u.check({ manual: true });
  assert.equal(st.status, 'error');
  assert.equal(st.errorKind, 'check');
  assert.equal(st.error, '更新服务器暂时连不上，稍后再试');
  assert.equal(st.canInstall, false);
  assert.throws(() => u.install(), /更新尚未下载完成/);
});

test('状态机：下载中断 → error(download)，不进入 downloaded，可重试下载', async () => {
  const { u, autoUpdater } = makeUpdater();
  autoUpdater.checkForUpdates = async function () {
    this.checkCalls += 1;
    u.onChecking();
    u.onAvailable({ version: '0.3.1' });
  };
  await u.check({ manual: true });

  autoUpdater.downloadUpdate = async function () {
    this.downloadCalls += 1;
    u.onProgress({ percent: 30, bytesPerSecond: 1024 });
    throw new Error('socket hang up');
  };
  let st = await u.download();
  assert.equal(st.status, 'error');
  assert.equal(st.errorKind, 'download');
  assert.equal(st.error, '下载中断，请检查网络后重试');
  assert.equal(st.percent, 0);
  assert.equal(st.canInstall, false);
  assert.throws(() => u.install(), /更新尚未下载完成/);

  // 从下载失败状态重试（再次 download 不应要求先重新 check）
  autoUpdater.downloadUpdate = async function () {
    this.downloadCalls += 1;
    u.onProgress({ percent: 100 });
    u.onDownloaded({ version: '0.3.1' });
  };
  st = await u.download();
  assert.equal(st.status, 'downloaded');
  assert.equal(autoUpdater.downloadCalls, 2);
});

test('状态机：sha512 校验失败 → error，绝不进入 downloaded', async () => {
  const { u, autoUpdater } = makeUpdater();
  autoUpdater.checkForUpdates = async function () {
    this.checkCalls += 1;
    u.onChecking();
    u.onAvailable({ version: '0.3.1' });
  };
  await u.check({ manual: true });

  autoUpdater.downloadUpdate = async function () {
    this.downloadCalls += 1;
    u.onProgress({ percent: 80 });
    u.onError(new Error('sha512 checksum mismatch'));
  };
  const st = await u.download();
  assert.equal(st.status, 'error');
  assert.equal(st.error, '更新包校验未通过，已取消本次更新');
  assert.equal(st.canInstall, false);
  assert.throws(() => u.install(), /更新尚未下载完成/);
});

/* --------------------------- 3. 自动下载开关与安装门禁 --------------------------- */

test('autoDownload=false、autoInstallOnAppQuit=false；未到 downloaded 调 install 被拒绝', async () => {
  const { u, autoUpdater } = makeUpdater();
  assert.equal(autoUpdater.autoDownload, false);
  assert.equal(autoUpdater.autoInstallOnAppQuit, false);
  await assert.rejects(() => u.download(), /没有可下载的更新/);
  assert.throws(() => u.install(), /更新尚未下载完成/);
  assert.equal(autoUpdater.downloadCalls, 0);
  assert.equal(autoUpdater.installCalls.length, 0);
});

test('开发模式（app.isPackaged=false）：forceDevUpdateConfig=true，可下载但不得安装', async () => {
  const devApp = { getVersion: () => '0.3.0', isPackaged: false };
  const { u, autoUpdater } = makeUpdater({ app: devApp });
  assert.equal(autoUpdater.forceDevUpdateConfig, true);
  autoUpdater.checkForUpdates = async function () {
    this.checkCalls += 1;
    u.onChecking();
    u.onAvailable({ version: '0.3.1' });
  };
  await u.check({ manual: true });
  autoUpdater.downloadUpdate = async function () {
    this.downloadCalls += 1;
    u.onProgress({ percent: 100 });
    u.onDownloaded({ version: '0.3.1' });
  };
  const st = await u.download();
  assert.equal(st.status, 'downloaded');
  assert.equal(st.canInstall, false, '开发模式 canInstall 必须为 false');
  assert.throws(() => u.install(), /开发模式不执行安装/);
  assert.equal(autoUpdater.installCalls.length, 0);
  // 开发模式会显式 setFeedURL 指向解析出的更新源
  assert.equal(autoUpdater.feedUrls.length, 1);
  assert.deepEqual(autoUpdater.feedUrls[0], { provider: 'generic', url: DEFAULT_FEED_URL });
});

/* ------------------------ 4. 静默检查频率与忽略版本 ------------------------ */

test('静默检查：24 小时内自动检查被跳过，手动检查不受限；可关闭自动检查', async () => {
  let now = 1700000000000;
  const settings = makeSettings();
  const { u, autoUpdater } = makeUpdater({ settings, now: () => now });
  autoUpdater.checkForUpdates = async function () {
    this.checkCalls += 1;
    u.onChecking();
    u.onNotAvailable({ version: '0.2.0' });
  };

  let r = await u.check({ manual: false });
  assert.equal(r.skipped, undefined);
  assert.equal(autoUpdater.checkCalls, 1);
  assert.equal(settings.lastUpdateCheckAt, now);

  now += 60 * 60 * 1000; // 1 小时后
  r = await u.check({ manual: false });
  assert.equal(r.skipped, true);
  assert.equal(r.skipReason, 'throttled');
  assert.equal(autoUpdater.checkCalls, 1);
  assert.equal(r.status, 'not-available');

  r = await u.check({ manual: true });
  assert.equal(r.skipped, undefined);
  assert.equal(autoUpdater.checkCalls, 2);

  now += 24 * 60 * 60 * 1000 + 1;
  settings.autoCheckUpdate = false;
  r = await u.check({ manual: false });
  assert.equal(r.skipped, true);
  assert.equal(r.skipReason, 'disabled');
  assert.equal(autoUpdater.checkCalls, 2);

  settings.autoCheckUpdate = true;
  r = await u.check({ manual: false });
  assert.equal(r.skipped, undefined);
  assert.equal(autoUpdater.checkCalls, 3);
});

test('忽略版本：dismiss 后同一版本不再提醒，出现更高版本重新提醒', async () => {
  const { u, autoUpdater, settings } = makeUpdater();
  autoUpdater.checkForUpdates = async function () {
    this.checkCalls += 1;
    u.onAvailable({ version: '0.3.0' });
  };
  let r = await u.check({ manual: true });
  assert.equal(r.notify, true);

  r = u.dismiss();
  assert.equal(settings.dismissedUpdateVersion, '0.3.0');
  assert.equal(r.notify, false);
  assert.equal(r.status, 'available');

  autoUpdater.checkForUpdates = async function () {
    this.checkCalls += 1;
    u.onAvailable({ version: '0.3.0' });
  };
  r = await u.check({ manual: true });
  assert.equal(r.notify, false, '同一版本不再提醒');

  autoUpdater.checkForUpdates = async function () {
    this.checkCalls += 1;
    u.onAvailable({ version: '0.4.0' });
  };
  r = await u.check({ manual: true });
  assert.equal(r.latestVersion, '0.4.0');
  assert.equal(r.notify, true, '更高版本重新提醒');
});

/* ------------------------- 5. Feed 校验、优先级与持久化 ------------------------- */

test('Feed 校验：只允许 https，回环地址允许 http', () => {
  assert.equal(isAllowedFeedUrl('https://updates.example.com/cocraft/'), true);
  assert.equal(isAllowedFeedUrl('https://updates.example.com'), true);
  assert.equal(isAllowedFeedUrl('http://example.com/updates'), false);
  assert.equal(isAllowedFeedUrl('ftp://example.com/updates'), false);
  assert.equal(isAllowedFeedUrl('javascript:alert(1)'), false);
  assert.equal(isAllowedFeedUrl('file:///C:/updates'), false);
  assert.equal(isAllowedFeedUrl(''), false);
  assert.equal(isAllowedFeedUrl('http://127.0.0.1:9000'), true);
  assert.equal(isAllowedFeedUrl('http://localhost:9000/updates'), true);
  assert.equal(isAllowedFeedUrl('http://[::1]:9000'), false);
});

test('Feed 优先级：COCRAFT_UPDATE_FEED > updateFeedUrl > 内置，setFeed 校验并持久化', async () => {
  const env = { COCRAFT_UPDATE_FEED: 'https://env.example.com/cocraft' };
  const settings = makeSettings({ updateFeedUrl: 'https://custom.example.com/feed/' });
  const { u, persistCalls } = makeUpdater({ settings, env });

  let st = u.getState();
  assert.equal(st.feedSource, 'env');
  assert.equal(st.feedUrl, 'https://env.example.com/cocraft/');

  delete env.COCRAFT_UPDATE_FEED;
  st = u.getState();
  assert.equal(st.feedSource, 'settings');
  assert.equal(st.feedUrl, 'https://custom.example.com/feed/');

  assert.throws(() => u.setFeed('http://example.com/updates'), /https/);
  assert.throws(() => u.setFeed('ftp://example.com/updates'), /https/);
  assert.throws(() => u.setFeed('javascript:alert(1)'), /https/);
  assert.equal(settings.updateFeedUrl, 'https://custom.example.com/feed/', '校验失败不得改写配置');

  st = u.setFeed('http://127.0.0.1:9000');
  assert.equal(st.feedUrl, 'http://127.0.0.1:9000/');
  assert.equal(settings.updateFeedUrl, 'http://127.0.0.1:9000/');
  assert.ok(persistCalls.n > 0);

  st = u.setFeed('');
  assert.equal(settings.updateFeedUrl, '');
  assert.equal(st.feedSource, 'builtin');
  assert.equal(st.feedUrl, DEFAULT_FEED_URL);

  st = u.setAutoCheck(false);
  assert.equal(settings.autoCheckUpdate, false);
  assert.equal(st.autoCheckUpdate, false);
});

test('自定义 updateFeedUrl 在检查时通过 setFeedURL 生效；内置地址在打包态不重复设置', async () => {
  const settings = makeSettings({ updateFeedUrl: 'https://custom.example.com/feed/' });
  const { u, autoUpdater } = makeUpdater({ settings });
  autoUpdater.checkForUpdates = async function () {
    this.checkCalls += 1;
    u.onChecking();
    u.onNotAvailable({ version: '0.2.0' });
  };
  await u.check({ manual: true });
  assert.equal(autoUpdater.feedUrls.length, 1);
  assert.deepEqual(autoUpdater.feedUrls[0], { provider: 'generic', url: 'https://custom.example.com/feed/' });

  // 切回内置地址（打包态）后不再调用 setFeedURL
  u.setFeed('');
  await u.check({ manual: true });
  assert.equal(autoUpdater.feedUrls.length, 1);
  assert.equal(u.getState().feedSource, 'builtin');
});

/* ------------------------------- 6. 便携版分支 ------------------------------- */

const LATEST_YML = [
  'version: 0.3.1',
  'files:',
  '  - url: CoCraft-Setup-0.3.1.exe',
  '    sha512: abcdef',
  '    size: 123456',
  'path: CoCraft-Setup-0.3.1.exe',
  'sha512: abcdef',
  "releaseDate: '2026-12-17T00:00:00.000Z'",
  '',
].join('\n');

test('便携版：读取 latest.yml 比较版本并给出同源下载地址，不调用 autoUpdater', async () => {
  const fetchImpl = fakeFetch(() => ({ ok: true, status: 200, text: async () => LATEST_YML }));
  const env = { PORTABLE_EXECUTABLE_DIR: 'C:/Temp/Portable' };
  const settings = makeSettings({ updateFeedUrl: 'http://127.0.0.1:9000/' });
  const opened = [];
  const { u, autoUpdater } = makeUpdater({ env, settings, fetchImpl, openExternal: async (url) => { opened.push(url); } });
  autoUpdater.checkForUpdates = async function () { this.checkCalls += 1; };

  const st = await u.check({ manual: true });
  assert.equal(st.portable, true);
  assert.equal(st.status, 'available');
  assert.equal(st.latestVersion, '0.3.1');
  assert.equal(st.downloadUrl, 'http://127.0.0.1:9000/CoCraft-Setup-0.3.1.exe');
  assert.equal(st.canInstall, false);
  assert.equal(st.message, '当前为便携版，请手动下载新安装包');
  assert.equal(autoUpdater.checkCalls, 0);
  assert.equal(autoUpdater.downloadCalls, 0);
  assert.equal(autoUpdater.feedUrls.length, 0);
  assert.equal(fetchImpl.calls[0].url, 'http://127.0.0.1:9000/latest.yml');

  assert.throws(() => u.install(), /便携版/);
  await assert.rejects(() => u.download(), /便携版/);

  const ok = await u.openDownload();
  assert.equal(ok, true);
  assert.deepEqual(opened, ['http://127.0.0.1:9000/CoCraft-Setup-0.3.1.exe']);
});

test('便携版：远端不高于当前版本 → not-available', async () => {
  const yml = LATEST_YML.replace('0.3.1', '0.2.0');
  const fetchImpl = fakeFetch(() => ({ ok: true, status: 200, text: async () => yml }));
  const { u } = makeUpdater({
    env: { PORTABLE_EXECUTABLE_DIR: 'C:/Temp/Portable' },
    settings: makeSettings({ updateFeedUrl: 'http://127.0.0.1:9000/' }),
    fetchImpl,
  });
  const st = await u.check({ manual: true });
  assert.equal(st.status, 'not-available');
  assert.equal(st.downloadUrl, '');
});

test('便携版：非 2xx 与超时都进入 error', async () => {
  const notFound = fakeFetch(() => ({ ok: false, status: 404, text: async () => 'Not Found' }));
  const a = makeUpdater({
    env: { PORTABLE_EXECUTABLE_DIR: 'C:/Temp/Portable' },
    settings: makeSettings({ updateFeedUrl: 'http://127.0.0.1:9000/' }),
    fetchImpl: notFound,
  });
  let st = await a.u.check({ manual: true });
  assert.equal(st.status, 'error');
  assert.equal(st.error, '更新服务器暂时连不上，稍后再试');
  assert.equal(st.errorKind, 'check');

  const hanging = fakeFetch((_url, opts) => new Promise((_resolve, reject) => {
    opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
  }));
  const b = makeUpdater({
    env: { PORTABLE_EXECUTABLE_DIR: 'C:/Temp/Portable' },
    settings: makeSettings({ updateFeedUrl: 'http://127.0.0.1:9000/' }),
    fetchImpl: hanging,
    checkTimeoutMs: 30,
  });
  st = await b.u.check({ manual: true });
  assert.equal(st.status, 'error');
  assert.equal(st.errorKind, 'check');
});

test('便携版：latest.yml 中的跨源下载路径被拒绝；openDownload 拒绝跨源地址', async () => {
  const evil = LATEST_YML.replace('path: CoCraft-Setup-0.3.1.exe', 'path: https://evil.example.com/CoCraft-Setup-0.3.1.exe');
  const fetchImpl = fakeFetch(() => ({ ok: true, status: 200, text: async () => evil }));
  const env = { PORTABLE_EXECUTABLE_DIR: 'C:/Temp/Portable' };
  const settings = makeSettings({ updateFeedUrl: 'http://127.0.0.1:9000/' });
  const a = makeUpdater({ env, settings, fetchImpl, openExternal: async () => {} });
  let st = await a.u.check({ manual: true });
  assert.equal(st.status, 'error');
  assert.equal(st.downloadUrl, '');

  // 正常拿到同源地址后，feed 被环境变量切到另一域名 → 打开下载页被拒
  const goodFetch = fakeFetch(() => ({ ok: true, status: 200, text: async () => LATEST_YML }));
  const env2 = { PORTABLE_EXECUTABLE_DIR: 'C:/Temp/Portable' };
  const opened = [];
  const b = makeUpdater({
    env: env2,
    settings: makeSettings({ updateFeedUrl: 'http://127.0.0.1:9000/' }),
    fetchImpl: goodFetch,
    openExternal: async (url) => { opened.push(url); },
  });
  st = await b.u.check({ manual: true });
  assert.equal(st.status, 'available');
  env2.COCRAFT_UPDATE_FEED = 'https://other.example.com/cocraft/';
  await assert.rejects(() => b.u.openDownload(), /不在更新源范围内/);
  assert.equal(opened.length, 0);
});

test('非便携版：openDownload 被拒绝（仅便携版手动下载）', async () => {
  const { u } = makeUpdater({ openExternal: async () => {} });
  await assert.rejects(() => u.openDownload(), /仅便携版/);
});


/* --------------------------- 7. GitHub 仓库作为更新源 --------------------------- */

test('GitHub 仓库链接：自动映射为 releases/latest/download/ 静态更新源', () => {
  const want = 'https://github.com/alice/cocraft/releases/latest/download/';
  for (const raw of [
    'https://github.com/alice/cocraft',
    'https://github.com/alice/cocraft/',
    'https://github.com/alice/cocraft.git',
    'https://github.com/alice/cocraft/releases',
    'https://github.com/alice/cocraft/releases/',
    'https://github.com/alice/cocraft/releases/latest/download',
    'https://github.com/alice/cocraft/releases/latest/download/',
    'https://www.github.com/alice/cocraft',
  ]) {
    assert.equal(normalizeFeedUrl(raw), want, raw);
    assert.equal(isAllowedFeedUrl(raw), true, raw);
  }
  // 非仓库链接的普通 https 静态源保持原样（补尾斜杠）
  assert.equal(normalizeFeedUrl('https://updates.example.com/cocraft'), 'https://updates.example.com/cocraft/');
  assert.equal(normalizeFeedUrl('https://github.com/alice/cocraft/tree/main'), 'https://github.com/alice/cocraft/tree/main/');

  const settings = makeSettings();
  const { u, persistCalls } = makeUpdater({ settings });
  const st = u.setFeed('https://github.com/alice/cocraft');
  assert.equal(st.feedUrl, want);
  assert.equal(st.feedSource, 'settings');
  assert.equal(settings.updateFeedUrl, want, '保存时应规范化');
  assert.ok(persistCalls.n > 0);
  // 环境变量同样支持 GitHub 仓库链接
  const env = { COCRAFT_UPDATE_FEED: 'https://github.com/bob/cocraft2' };
  const b = makeUpdater({ settings: makeSettings(), env });
  assert.equal(b.u.getState().feedUrl, 'https://github.com/bob/cocraft2/releases/latest/download/');
  assert.equal(b.u.getState().feedSource, 'env');
});

test('GitHub 仓库作为更新源：自定义 updateFeedUrl 检查时指向 releases/latest/download/；便携版请求该地址下的 latest.yml', async () => {
  const settings = makeSettings({ updateFeedUrl: 'https://github.com/alice/cocraft' });
  const a = makeUpdater({ settings });
  a.autoUpdater.checkForUpdates = async function () { this.checkCalls += 1; a.u.onChecking(); a.u.onNotAvailable({ version: '0.2.0' }); };
  await a.u.check({ manual: true });
  assert.equal(a.autoUpdater.feedUrls.length, 1);
  assert.deepEqual(a.autoUpdater.feedUrls[0], { provider: 'generic', url: 'https://github.com/alice/cocraft/releases/latest/download/' });

  const fetchImpl = fakeFetch(() => ({ ok: true, status: 200, text: async () => LATEST_YML }));
  const env = { PORTABLE_EXECUTABLE_DIR: 'C:/Temp/Portable' };
  const b = makeUpdater({ env, settings: makeSettings({ updateFeedUrl: 'https://github.com/alice/cocraft' }), fetchImpl });
  const st = await b.u.check({ manual: true });
  assert.equal(fetchImpl.calls[0].url, 'https://github.com/alice/cocraft/releases/latest/download/latest.yml');
  assert.equal(st.status, 'available');
  assert.equal(st.downloadUrl, 'https://github.com/alice/cocraft/releases/latest/download/CoCraft-Setup-0.3.1.exe');
});
