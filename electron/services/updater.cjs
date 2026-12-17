'use strict';
/**
 * 远程更新服务（M2.5）
 * 单一实现入口：所有状态判断、频率控制、feed 校验、便携版分支都在这里；
 * 真实 electron-updater 由 main.cjs 注入并转发事件，单测注入 fake 即可离线验证。
 */
const DEFAULT_FEED_URL = 'https://updates.example.invalid/cocraft/';
const DAY_MS = 24 * 60 * 60 * 1000;
const CHECK_TIMEOUT_MS = 10000;
const MAX_NOTES = 600;
const LOOPBACK = new Set(['127.0.0.1', 'localhost']);

/* ------------------------------ 版本比较 ------------------------------ */

function normalizeVersion(v) {
  return String(v == null ? '' : v).trim().replace(/^v/i, '').split('+')[0];
}

function parseSemver(v) {
  const core = normalizeVersion(v).split('-')[0];
  const m = core.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?$/);
  if (!m) return null;
  return [Number(m[1] || 0), Number(m[2] || 0), Number(m[3] || 0), Number(m[4] || 0)];
}

/** 数值 semver 比较：a>b 返回 1，a<b 返回 -1，相等或无法解析返回 0（无法解析按“不升级”处理） */
function compareVersions(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 4; i += 1) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

function isPrerelease(v) {
  return /-/.test(normalizeVersion(v));
}

/** 远端版本是否比当前版本更新；默认忽略 -beta 等预发布版本 */
function isNewer(remote, current, opts = {}) {
  if (isPrerelease(remote) && !opts.allowPrerelease) return false;
  return compareVersions(remote, current) > 0;
}

/* ------------------------------ Feed 校验 ------------------------------ */

function isAllowedFeedUrl(raw) {
  try {
    const u = new URL(String(raw == null ? '' : raw).trim());
    if (u.protocol === 'https:') return !!u.hostname;
    if (u.protocol === 'http:') return LOOPBACK.has(u.hostname.toLowerCase());
    return false;
  } catch (_) {
    return false;
  }
}

function normalizeFeedUrl(raw) {
  const s = String(raw == null ? '' : raw).trim();
  // GitHub 仓库链接（或 …/releases）自动映射到「最新 Release 资产」静态地址，
  // 对应 generic provider 的 feed 根：https://github.com/<owner>/<repo>/releases/latest/download/
  const gh = s.match(/^https?:\/\/(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\/releases)?\/?$/i);
  if (gh) {
    const repo = gh[2].replace(/\.git$/i, '');
    return `https://github.com/${gh[1]}/${repo}/releases/latest/download/`;
  }
  const u = new URL(s);
  if (!u.pathname.endsWith('/')) u.pathname += '/';
  return u.href;
}

/* --------------------------- latest.yml 解析 --------------------------- */

function unquote(s) {
  return String(s || '').trim().replace(/^['"]|['"]$/g, '');
}

function parseLatestYml(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    let m = line.match(/^version:\s*(.+?)\s*$/);
    if (m) { out.version = unquote(m[1]); continue; }
    m = line.match(/^path:\s*(.+?)\s*$/);
    if (m) { out.path = unquote(m[1]); continue; }
    m = line.match(/^releaseDate:\s*(.+?)\s*$/);
    if (m) { out.releaseDate = unquote(m[1]); continue; }
  }
  return out;
}

function cleanNotes(notes) {
  if (!notes) return '';
  let t = '';
  if (typeof notes === 'string') t = notes;
  else if (Array.isArray(notes)) t = notes.map((n) => (n && (n.note || n.version)) || '').join('\n');
  else if (typeof notes === 'object' && notes.note) t = String(notes.note);
  t = String(t)
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return t.length > MAX_NOTES ? t.slice(0, MAX_NOTES) + '…' : t;
}

function friendlyError(err, kind) {
  const raw = String((err && err.message) || err || '');
  if (/sha512|checksum|verif|integrity|校验/i.test(raw)) {
    return { error: '更新包校验未通过，已取消本次更新', errorKind: 'download' };
  }
  if (kind === 'download') return { error: '下载中断，请检查网络后重试', errorKind: 'download' };
  return { error: '更新服务器暂时连不上，稍后再试', errorKind: 'check' };
}

/* -------------------------------- 工厂 -------------------------------- */

/**
 * @param {object} deps
 * @param {{getVersion:()=>string, isPackaged:boolean}} deps.app
 * @param {object|null} deps.autoUpdater 真实 electron-updater 或测试 fake
 * @param {object} deps.settings store.data.settings 的活引用
 * @param {Function} [deps.fetchImpl] 仅便携版读取 latest.yml 时使用
 * @param {Function} [deps.persist] 配置落盘
 * @param {Function} [deps.openExternal] 打开便携版下载页
 * @param {object} [deps.env] 默认 process.env
 * @param {Function} [deps.now]
 * @param {string} [deps.defaultFeedUrl]
 */
function createUpdater(deps = {}) {
  const app = deps.app || { getVersion: () => '0.0.0', isPackaged: false };
  const autoUpdater = deps.autoUpdater || null;
  const settings = deps.settings || {};
  const env = deps.env || process.env;
  const persist = typeof deps.persist === 'function' ? deps.persist : () => {};
  const openExternal = typeof deps.openExternal === 'function' ? deps.openExternal : null;
  const fetchImpl = deps.fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);
  const nowFn = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const DEFAULT_FEED = deps.defaultFeedUrl || DEFAULT_FEED_URL;
  const checkTimeoutMs = Number(deps.checkTimeoutMs) > 0 ? Number(deps.checkTimeoutMs) : CHECK_TIMEOUT_MS;
  const portable = !!env.PORTABLE_EXECUTABLE_DIR;
  const listeners = new Set();

  let lastAppliedFeed = null;
  const st = {
    status: 'idle',
    latestVersion: null,
    releaseNotes: '',
    releaseDate: '',
    percent: 0,
    bytesPerSecond: 0,
    error: '',
    errorKind: '',
    message: '',
    downloadUrl: '',
  };

  if (autoUpdater) {
    try {
      autoUpdater.autoDownload = false;
      autoUpdater.autoInstallOnAppQuit = false;
    } catch (_) { /* ignore */ }
    if (!app.isPackaged) {
      try { autoUpdater.forceDevUpdateConfig = true; } catch (_) { /* ignore */ }
    }
  }

  const currentVersion = () => normalizeVersion(app.getVersion());

  function resolveFeed() {
    const envUrl = env.COCRAFT_UPDATE_FEED;
    if (envUrl && isAllowedFeedUrl(envUrl)) return { url: normalizeFeedUrl(envUrl), source: 'env' };
    if (settings.updateFeedUrl && isAllowedFeedUrl(settings.updateFeedUrl)) {
      return { url: normalizeFeedUrl(settings.updateFeedUrl), source: 'settings' };
    }
    return { url: normalizeFeedUrl(DEFAULT_FEED), source: 'builtin' };
  }

  function view() {
    const feed = resolveFeed();
    return {
      status: st.status,
      currentVersion: currentVersion(),
      latestVersion: st.latestVersion || undefined,
      releaseNotes: st.releaseNotes,
      releaseDate: st.releaseDate,
      percent: st.percent,
      bytesPerSecond: st.bytesPerSecond,
      feedUrl: feed.url,
      feedSource: feed.source,
      customFeedUrl: String(settings.updateFeedUrl || ''),
      autoCheckUpdate: settings.autoCheckUpdate !== false,
      portable,
      canInstall: !portable && !!app.isPackaged && st.status === 'downloaded',
      checkedAt: Number(settings.lastUpdateCheckAt || 0) || 0,
      error: st.error,
      errorKind: st.errorKind,
      message: st.message,
      downloadUrl: st.downloadUrl,
      notify: st.status === 'available' && !!st.latestVersion && settings.dismissedUpdateVersion !== st.latestVersion,
    };
  }

  function emit() {
    const v = view();
    for (const fn of [...listeners]) {
      try { fn(v); } catch (_) { /* ignore */ }
    }
  }

  function setError(error, errorKind) {
    st.status = 'error';
    st.error = error;
    st.errorKind = errorKind || 'check';
    st.message = '';
    st.percent = 0;
    st.bytesPerSecond = 0;
    emit();
  }

  function applyFeed(feed) {
    if (!autoUpdater || typeof autoUpdater.setFeedURL !== 'function') return;
    const isBuiltin = feed.url === normalizeFeedUrl(DEFAULT_FEED);
    if (isBuiltin && app.isPackaged) return;
    if (lastAppliedFeed === feed.url) return;
    try {
      autoUpdater.setFeedURL({ provider: 'generic', url: feed.url });
      lastAppliedFeed = feed.url;
    } catch (_) { /* 交给 checkForUpdates 报错 */ }
  }

  async function fetchText(url, timeoutMs) {
    if (!fetchImpl) throw new Error('fetch unavailable');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { signal: ctrl.signal, headers: { 'Cache-Control': 'no-cache' } });
      if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : 'ERR'));
      return await res.text();
    } finally {
      clearTimeout(timer);
    }
  }

  async function portableCheck(feed) {
    st.status = 'checking';
    st.error = '';
    st.errorKind = '';
    st.message = '';
    st.percent = 0;
    st.downloadUrl = '';
    emit();
    try {
      const text = await fetchText(feed.url + 'latest.yml', checkTimeoutMs);
      const info = parseLatestYml(text);
      if (!info.version || !parseSemver(info.version)) throw new Error('latest.yml 缺少有效的 version');
      const latest = normalizeVersion(info.version);
      st.latestVersion = latest;
      st.releaseDate = info.releaseDate || '';
      st.releaseNotes = '';
      if (isNewer(latest, currentVersion())) {
        const rel = info.path || `CoCraft-${latest}-portable.exe`;
        const dl = new URL(rel, feed.url);
        if (dl.origin !== new URL(feed.url).origin) throw new Error('latest.yml 中的下载路径不在更新源同源范围内');
        st.status = 'available';
        st.downloadUrl = dl.href;
        st.message = '当前为便携版，请手动下载新安装包';
      } else {
        st.status = 'not-available';
        st.message = '';
      }
    } catch (e) {
      const f = friendlyError(e, 'check');
      setError(f.error, f.errorKind);
    }
    emit();
  }

  /* ----------------------------- 公开操作 ----------------------------- */

  async function check(opts = {}) {
    const manual = !!opts.manual;
    if (st.status === 'checking' || st.status === 'downloading') return view();
    if (!manual) {
      if (settings.autoCheckUpdate === false) return { ...view(), skipped: true, skipReason: 'disabled' };
      const last = Number(settings.lastUpdateCheckAt || 0);
      if (last && nowFn() >= last && nowFn() - last < DAY_MS) {
        return { ...view(), skipped: true, skipReason: 'throttled' };
      }
    }
    settings.lastUpdateCheckAt = nowFn();
    persist();
    const feed = resolveFeed();

    if (portable) {
      await portableCheck(feed);
      return view();
    }

    st.status = 'checking';
    st.error = '';
    st.errorKind = '';
    st.message = '';
    st.percent = 0;
    st.bytesPerSecond = 0;
    st.downloadUrl = '';
    emit();
    if (!autoUpdater) {
      setError('更新模块不可用，请重新安装应用', 'check');
      return view();
    }
    applyFeed(feed);
    try {
      await autoUpdater.checkForUpdates();
    } catch (e) {
      if (st.status === 'checking') {
        const f = friendlyError(e, 'check');
        setError(f.error, f.errorKind);
      }
    }
    return view();
  }

  async function download() {
    if (portable) throw new Error('当前为便携版，请手动下载新安装包');
    if (st.status === 'downloading' || st.status === 'downloaded') return view();
    const canRetryDownload = st.status === 'error' && st.errorKind === 'download' && !!st.latestVersion;
    if (st.status !== 'available' && !canRetryDownload) {
      throw new Error('当前没有可下载的更新，请先检查更新');
    }
    if (!autoUpdater) {
      setError('更新模块不可用，请重新安装应用', 'download');
      return view();
    }
    st.status = 'downloading';
    st.percent = 0;
    st.bytesPerSecond = 0;
    st.error = '';
    st.errorKind = '';
    st.message = '';
    emit();
    try {
      const r = autoUpdater.downloadUpdate();
      if (r && typeof r.then === 'function') await r;
    } catch (e) {
      if (st.status === 'downloading') {
        const f = friendlyError(e, 'download');
        setError(f.error, f.errorKind);
      }
    }
    return view();
  }

  function install() {
    if (portable) throw new Error('当前为便携版，请手动下载新安装包');
    if (!app.isPackaged) throw new Error('开发模式不执行安装');
    if (st.status !== 'downloaded') throw new Error('更新尚未下载完成，无法安装');
    if (!autoUpdater || typeof autoUpdater.quitAndInstall !== 'function') {
      throw new Error('更新模块不可用，请重新安装应用');
    }
    autoUpdater.quitAndInstall(false, true);
    return view();
  }

  function dismiss() {
    if (st.latestVersion) {
      settings.dismissedUpdateVersion = st.latestVersion;
      persist();
    }
    emit();
    return view();
  }

  function setFeed(url) {
    const raw = url == null ? '' : String(url).trim();
    if (raw === '') {
      settings.updateFeedUrl = '';
    } else {
      if (!isAllowedFeedUrl(raw)) {
        throw new Error('更新源地址需为 https:// 或 GitHub 仓库链接（https://github.com/用户/仓库）；仅本机测试允许 http://127.0.0.1 或 http://localhost');
      }
      settings.updateFeedUrl = normalizeFeedUrl(raw);
    }
    persist();
    lastAppliedFeed = null;
    if (['available', 'not-available', 'error'].includes(st.status)) {
      st.status = 'idle';
      st.latestVersion = null;
      st.error = '';
      st.errorKind = '';
      st.downloadUrl = '';
      st.percent = 0;
      st.message = '';
    }
    emit();
    return view();
  }

  function setAutoCheck(enabled) {
    settings.autoCheckUpdate = !!enabled;
    persist();
    emit();
    return view();
  }

  async function openDownload() {
    if (!portable) throw new Error('仅便携版使用手动下载');
    const url = st.downloadUrl;
    if (!url) throw new Error('当前没有可下载的新版本');
    let ok = false;
    try {
      const u = new URL(url);
      const feed = new URL(resolveFeed().url);
      ok = u.origin === feed.origin && (u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK.has(u.hostname.toLowerCase())));
    } catch (_) {
      ok = false;
    }
    if (!ok) throw new Error('下载地址不在更新源范围内，已拒绝打开');
    if (!openExternal) throw new Error('无法打开下载页');
    await openExternal(url);
    return true;
  }

  /* -------------------- autoUpdater 事件（main 转发） -------------------- */

  function onChecking() {
    if (st.status === 'downloading' || st.status === 'downloaded') return;
    st.status = 'checking';
    st.error = '';
    st.errorKind = '';
    st.message = '';
    emit();
  }

  function onAvailable(info = {}) {
    if (portable) return;
    st.status = 'available';
    st.latestVersion = normalizeVersion(info.version) || st.latestVersion;
    st.releaseNotes = cleanNotes(info.releaseNotes);
    st.releaseDate = info.releaseDate ? String(info.releaseDate) : '';
    st.percent = 0;
    st.bytesPerSecond = 0;
    st.error = '';
    st.errorKind = '';
    st.message = '';
    st.downloadUrl = '';
    emit();
  }

  function onNotAvailable(info = {}) {
    if (portable) return;
    st.status = 'not-available';
    st.error = '';
    st.errorKind = '';
    st.message = '';
    st.percent = 0;
    if (info.version) st.latestVersion = normalizeVersion(info.version);
    emit();
  }

  function onProgress(p = {}) {
    if (portable || st.status === 'downloaded') return;
    st.status = 'downloading';
    st.percent = Math.max(0, Math.min(100, Math.round(Number(p.percent) || 0)));
    st.bytesPerSecond = Number(p.bytesPerSecond) || 0;
    emit();
  }

  function onDownloaded(info = {}) {
    if (portable) return;
    st.status = 'downloaded';
    st.percent = 100;
    st.error = '';
    st.errorKind = '';
    st.message = '';
    if (info.version) st.latestVersion = normalizeVersion(info.version);
    emit();
  }

  function onError(err) {
    const kind = st.status === 'downloading' ? 'download' : 'check';
    const f = friendlyError(err, kind);
    setError(f.error, f.errorKind);
  }

  function onChange(cb) {
    if (typeof cb !== 'function') return () => {};
    listeners.add(cb);
    return () => listeners.delete(cb);
  }

  return {
    getState: view,
    check,
    download,
    install,
    dismiss,
    setFeed,
    setAutoCheck,
    openDownload,
    onChecking,
    onAvailable,
    onNotAvailable,
    onProgress,
    onDownloaded,
    onError,
    onChange,
    resolveFeed,
  };
}

module.exports = {
  createUpdater,
  compareVersions,
  isNewer,
  isAllowedFeedUrl,
  normalizeFeedUrl,
  parseLatestYml,
  cleanNotes,
  DEFAULT_FEED_URL,
  DAY_MS,
};
