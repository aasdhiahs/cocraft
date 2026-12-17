'use strict';
const { app, BrowserWindow, ipcMain, dialog, shell, safeStorage, Menu, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { WebSocketServer, WebSocket } = require('ws');

const { Store } = require('./store.cjs');
const games = require('./services/games.cjs');
const scenarioGen = require('./services/scenario-gen.cjs');
const modulesSvc = require('./services/modules.cjs');
const llm = require('./services/llm.cjs');
const coc = require('./engine/coc.cjs');
const { createUpdater } = require('./services/updater.cjs');
const { RoomHub } = require('../shared/room-hub.cjs');
const { RoomGame } = require('./services/room-game.cjs');
const roomProto = require('../shared/protocol.cjs');
const relayUrlUtil = require('../shared/relay-url.cjs');
const { BUILTIN_RELAY_URL } = require('../shared/builtin-relay.cjs');
const cleanOld = require('../scripts/clean-old.cjs');

const ROOT = path.join(__dirname, '..');
const IS_SMOKE = process.argv.includes('--smoke');
const ALLOW_MULTI = process.argv.includes('--multi') || process.env.COCRAFT_ALLOW_MULTI === '1';
const argValue = (name) => {
  const hit = process.argv.find((a) => a.startsWith(name + '='));
  return hit ? hit.slice(name.length + 1) : '';
};
const DATA_DIR_ARG = argValue('--data-dir');

// 本应用不需要 GPU 加速；在远程桌面 / 虚拟机 / 无显卡环境里关闭硬件加速更稳定
app.disableHardwareAcceleration();
if (IS_SMOKE) {
  app.setPath('userData', path.join(os.tmpdir(), 'cocraft-smoke-profile'));
  app.commandLine.appendSwitch('disable-gpu');
  app.commandLine.appendSwitch('no-sandbox');
}
if (process.env.COCRAFT_NO_SANDBOX) app.commandLine.appendSwitch('no-sandbox');

let store = null;
let mainWindow = null;
let updater = null;
let roomHost = null;
let refreshingModules = false;

/* ------------------------------- 工具函数 ------------------------------- */

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const numOr = (v, d) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : d);
const uid = (p) => `${p}_${crypto.randomBytes(4).toString('hex')}`;

function dataDirPath() {
  if (DATA_DIR_ARG) return path.resolve(DATA_DIR_ARG);
  if (process.env.COCRAFT_DATA_DIR) return process.env.COCRAFT_DATA_DIR;
  if (IS_SMOKE) return path.join(os.tmpdir(), 'cocraft-smoke');
  return path.join(app.getPath('userData'), 'data');
}

/** API Key 加密：优先 Electron safeStorage（Windows DPAPI）；不可用时退化为本地编码存储 */
function encryptKey(key) {
  if (!key) return '';
  try {
    if (safeStorage.isEncryptionAvailable()) return 'enc:' + safeStorage.encryptString(key).toString('base64');
  } catch (e) {
    console.warn('[key] safeStorage 加密失败，退化存储:', e.message);
  }
  return 'b64:' + Buffer.from(key, 'utf8').toString('base64');
}

function decryptKey(enc) {
  if (!enc) return '';
  try {
    if (enc.startsWith('enc:') && safeStorage.isEncryptionAvailable()) {
      return safeStorage.decryptString(Buffer.from(enc.slice(4), 'base64'));
    }
    if (enc.startsWith('b64:')) return Buffer.from(enc.slice(4), 'base64').toString('utf8');
  } catch (e) {
    console.warn('[key] 解密失败:', e.message);
  }
  return '';
}

function publicSettings() {
  const s = store.data.settings;
  const key = decryptKey(s.apiKeyEnc);
  return {
    baseUrl: s.baseUrl,
    model: s.model,
    temperature: s.temperature,
    narrativeScale: s.narrativeScale,
    strictness: s.strictness,
    useAI: !!s.useAI,
    hasKey: !!key,
    apiKeyMasked: key ? key.slice(0, 3) + '••••••' + key.slice(-4) : '',
    keyStorage: s.apiKeyEnc ? (s.apiKeyEnc.startsWith('enc:') ? 'safeStorage' : 'local') : 'none',
    relayUrl: s.relayUrl || '',
    nickname: s.nickname || '调查员',
    builtinRelayUrl: BUILTIN_RELAY_URL,
  };
}

function normalizeCharacter(c) {
  const src = c && typeof c === 'object' ? c : {};
  const ch = {
    id: 'char_' + crypto.randomBytes(4).toString('hex'),
    builtin: false,
    name: String(src.name || '无名调查员').slice(0, 30).trim() || '无名调查员',
    age: clamp(numOr(src.age, 28), 10, 120),
    gender: String(src.gender || '').slice(0, 10),
    occupation: String(src.occupation || '调查员').slice(0, 30),
    birthplace: String(src.birthplace || '').slice(0, 30),
    STR: clamp(numOr(src.STR, 50), 5, 99),
    DEX: clamp(numOr(src.DEX, 50), 5, 99),
    INT: clamp(numOr(src.INT, 50), 5, 99),
    CON: clamp(numOr(src.CON, 50), 5, 99),
    APP: clamp(numOr(src.APP, 50), 5, 99),
    POW: clamp(numOr(src.POW, 50), 5, 99),
    SIZ: clamp(numOr(src.SIZ, 50), 5, 99),
    EDU: clamp(numOr(src.EDU, 50), 5, 99),
    luck: clamp(numOr(src.luck, 50), 0, 99),
    mythos: clamp(numOr(src.mythos, 0), 0, 99),
    statuses: [],
    skills: (Array.isArray(src.skills) ? src.skills : [])
      .filter((s) => s && String(s.name || '').trim() !== '')
      .slice(0, 80)
      .map((s) => ({ name: String(s.name).trim().slice(0, 30), value: clamp(numOr(s.value, 0), 0, 999) })),
    weapons: (Array.isArray(src.weapons) ? src.weapons : []).slice(0, 12).map((w) => ({
      name: String((w && w.name) || '').slice(0, 30), damage: String((w && w.damage) || '').slice(0, 20), note: String((w && w.note) || '').slice(0, 60),
    })),
    items: (Array.isArray(src.items) ? src.items : []).map((x) => String(x).slice(0, 40)).slice(0, 30),
    background: String(src.background || '').slice(0, 2000),
    notes: String(src.notes || '').slice(0, 2000),
  };
  const d = coc.derive(ch);
  ch.hpMax = d.hpMax;
  ch.mpMax = d.mpMax;
  ch.hp = clamp(numOr(src.hp, d.hpMax), 0, d.hpMax);
  ch.mp = clamp(numOr(src.mp, d.mpMax), 0, d.mpMax);
  ch.san = clamp(numOr(src.san, ch.POW), 0, 99);
  ch.sanMax = 99;
  if (!ch.skills.length) ch.skills = coc.defaultSkills(ch);
  return ch;
}

function isAllowedExternal(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'https:') return false;
    const h = u.hostname.toLowerCase();
    // 克苏鲁公社原帖 + 其模组常用的网盘下载页（微云 / 百度网盘 / 蓝奏云 / 123 云盘）
    if (h === 'cthulhuclub.com' || h.endsWith('.cthulhuclub.com')) return true;
    if (h === 'weiyun.com' || h.endsWith('.weiyun.com')) return true;
    if (h === 'pan.baidu.com') return true;
    if (/^lanzou[a-z]*\.com$/.test(h)) return true;
    if (h === '123pan.com' || h.endsWith('.123pan.com')) return true;
    return false;
  } catch (_) {
    return false;
  }
}

function readTextFile(filePath) {
  const stat = fs.statSync(filePath);
  if (stat.size > 5 * 1024 * 1024) throw new Error('文件超过 5MB，请拆分后再导入');
  return fs.readFileSync(filePath, 'utf8');
}

/* --------------------------------- IPC --------------------------------- */

function registerIpc() {
  /* ---- app ---- */
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    dataDir: store.dataDir,
    isPackaged: app.isPackaged,
    electron: process.versions.electron,
    platform: process.platform,
  }));

  ipcMain.handle('app:openDataDir', async () => {
    await shell.openPath(store.dataDir);
    return true;
  });

  ipcMain.handle('app:openExternal', async (_e, url) => {
    if (!isAllowedExternal(url)) throw new Error('仅允许打开克苏鲁公社原帖或常见网盘下载页的 https 链接');
    await shell.openExternal(String(url));
    return true;
  });

  ipcMain.handle('app:backup', async () => {
    const stamp = new Date().toISOString().slice(0, 10);
    const r = await dialog.showSaveDialog(mainWindow, {
      title: '导出备份',
      defaultPath: `cocraft-backup-${stamp}.json`,
      filters: [{ name: 'CoCraft 备份', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    fs.copyFileSync(store.file, r.filePath);
    return { ok: true, path: r.filePath };
  });

  /* ---- settings ---- */
  ipcMain.handle('settings:get', () => publicSettings());

  ipcMain.handle('settings:save', (_e, payload = {}) => {
    const s = store.data.settings;
    if (typeof payload.baseUrl === 'string') s.baseUrl = payload.baseUrl.trim().slice(0, 300);
    if (typeof payload.model === 'string') s.model = payload.model.trim().slice(0, 120) || 'gpt-4o-mini';
    if (payload.temperature != null) s.temperature = clamp(Number(payload.temperature) || 0, 0, 2);
    if (['保守', '标准', '血腥'].includes(payload.narrativeScale)) s.narrativeScale = payload.narrativeScale;
    if (['按规则书', '宽松', '剧情优先'].includes(payload.strictness)) s.strictness = payload.strictness;
    if (typeof payload.useAI === 'boolean') s.useAI = payload.useAI;
    if (typeof payload.apiKey === 'string' && payload.apiKey.trim()) s.apiKeyEnc = encryptKey(payload.apiKey.trim());
    if (payload.clearKey) s.apiKeyEnc = '';
    if (typeof payload.relayUrl === 'string') {
      const raw = payload.relayUrl.trim().slice(0, 300);
      const norm = relayUrlUtil.normalizeRelayUrl(raw);
      s.relayUrl = raw ? (norm.ok ? norm.url : raw) : '';
    }
    if (typeof payload.nickname === 'string') s.nickname = payload.nickname.trim().slice(0, 24) || '调查员';
    store.save();
    return publicSettings();
  });

  ipcMain.handle('settings:test', async (_e, payload = {}) => {
    const settings = { ...store.data.settings, ...(payload.baseUrl ? { baseUrl: payload.baseUrl } : {}), ...(payload.model ? { model: payload.model } : {}) };
    const apiKey = payload.apiKey && String(payload.apiKey).trim() ? String(payload.apiKey).trim() : decryptKey(store.data.settings.apiKeyEnc);
    if (!apiKey) return { ok: false, error: '请先填写 API Key' };
    try {
      const r = await llm.testConnection({ settings, apiKey });
      return { ok: true, ...r };
    } catch (e) {
      return { ok: false, error: e.message || String(e) };
    }
  });

  /* ---- modules ---- */
  ipcMain.handle('modules:list', () => store.data.modules || []);

  ipcMain.handle('modules:refresh', async () => {
    if (refreshingModules) throw new Error('正在刷新中，请稍候');
    refreshingModules = true;
    try {
      const fresh = await modulesSvc.refreshModules(store.data.modules, (p) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('modules:progress', p);
      });
      if (Array.isArray(fresh) && fresh.length) {
        store.data.modules = fresh;
        store.save();
      }
      return { ok: true, count: fresh.length };
    } finally {
      refreshingModules = false;
    }
  });

  /* 一键爬取全部模组的详情页正文（简介 / 作者的话 / 背景）与下载页链接，写入本地剧本 */
  ipcMain.handle('modules:crawlAll', async () => {
    if (refreshingModules) throw new Error('正在抓取中，请稍候');
    refreshingModules = true;
    try {
      const mods = store.data.modules || [];
      const progress = (p) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('modules:progress', p);
      };
      const results = await modulesSvc.crawlContents(mods, progress);
      let created = 0;
      let updated = 0;
      for (const r of results) {
        if (!r.content || r.content.length < 10) continue;
        const mod = mods.find((m) => m.slug === r.slug);
        if (!mod) continue;
        if (r.downloadUrl) mod.downloadUrl = r.downloadUrl;
        const fresh = scenarioGen.scenarioFromCrawl(mod, r.content, r.downloadUrl || mod.downloadUrl || '');
        const idx = store.data.scenarios.findIndex((s) => s.source && s.source.type === 'crawl' && s.source.moduleSlug === r.slug);
        if (idx >= 0) {
          const old = store.data.scenarios[idx];
          const untouched = (old.scenes || []).length === 1 && old.scenes[0].id === 's1' && (old.scenes[0].clues || []).length === 0 && !old.synopsis;
          if (untouched) {
            fresh.id = old.id;
            fresh.createdAt = old.createdAt || Date.now();
            store.data.scenarios[idx] = fresh;
            updated += 1;
          } else if (old.source) {
            old.source.downloadUrl = fresh.source.downloadUrl;
            old.source.sourceUrl = fresh.source.sourceUrl;
            updated += 1;
          }
        } else {
          store.data.scenarios.push(fresh);
          created += 1;
        }
      }
      store.save();
      progress({ done: results.length, total: results.length, title: '完成' });
      return { ok: true, count: created + updated, created, updated };
    } finally {
      refreshingModules = false;
    }
  });

  ipcMain.handle('modules:importText', async (_e, { slug } = {}) => {
    const mod = (store.data.modules || []).find((m) => m.slug === slug);
    if (!mod) throw new Error('未找到该模组');
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: `导入《${mod.title}》的正文（你应有权使用该文本）`,
      properties: ['openFile'],
      filters: [{ name: '剧本正文（md / txt / json）', extensions: ['md', 'markdown', 'txt', 'json'] }],
    });
    if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
    const text = readTextFile(picked.filePaths[0]);
    const sc = scenarioGen.scenarioFromText(text, {
      title: mod.title,
      rule: mod.rule || 'CoC 7th',
      players: mod.players || '1 人',
      duration: mod.duration || '未指定',
      difficulty: mod.difficulty || '普通',
      era: mod.era || '未指定',
      region: mod.region || '未指定',
      author: mod.author || '',
      sourceUrl: mod.url || '',
      moduleSlug: mod.slug,
    });
    sc.source = { type: 'import', moduleSlug: mod.slug, moduleTitle: mod.title, sourceUrl: mod.url };
    store.data.scenarios.unshift(sc);
    store.save();
    return { ok: true, scenario: sc };
  });

  /* ---- scenarios ---- */
  ipcMain.handle('scenarios:list', () => store.data.scenarios || []);

  ipcMain.handle('scenarios:save', (_e, raw) => {
    const existing = store.data.scenarios.find((s) => s.id === (raw && raw.id));
    if (existing && existing.builtin) throw new Error('内置示例剧本不可直接修改，请先“复制为副本”');
    const sc = scenarioGen.normalizeScenario(raw, { forceNewId: !existing });
    if (existing) sc.createdAt = existing.createdAt || Date.now();
    if (existing) {
      const i = store.data.scenarios.findIndex((s) => s.id === existing.id);
      store.data.scenarios[i] = sc;
    } else {
      store.data.scenarios.unshift(sc);
    }
    store.save();
    return sc;
  });

  ipcMain.handle('scenarios:delete', (_e, id) => {
    const i = store.data.scenarios.findIndex((s) => s.id === id);
    if (i < 0) return false;
    if (store.data.scenarios[i].builtin) throw new Error('内置示例剧本不可删除');
    store.data.scenarios.splice(i, 1);
    store.save();
    return true;
  });

  ipcMain.handle('scenarios:duplicate', (_e, id) => {
    const src = store.data.scenarios.find((s) => s.id === id);
    if (!src) throw new Error('剧本不存在');
    const copy = JSON.parse(JSON.stringify(src));
    copy.id = uid('scn');
    copy.builtin = false;
    copy.title = src.title + '（副本）';
    copy.createdAt = Date.now();
    copy.updatedAt = Date.now();
    copy.source = { type: src.source && src.source.type === 'builtin' ? 'custom' : (src.source && src.source.type) || 'custom', moduleSlug: src.source && src.source.moduleSlug };
    store.data.scenarios.unshift(copy);
    store.save();
    return copy;
  });

  ipcMain.handle('scenarios:generate', async (_e, { idea } = {}) => {
    const settings = store.data.settings;
    const apiKey = decryptKey(settings.apiKeyEnc);
    const r = await scenarioGen.generateScenario({ idea, settings, apiKey, hasKey: !!apiKey });
    store.data.scenarios.unshift(r.scenario);
    store.save();
    return r;
  });

  ipcMain.handle('scenarios:importFile', async () => {
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '导入剧本文件（.md / .txt / .json）',
      properties: ['openFile'],
      filters: [{ name: '剧本文件', extensions: ['md', 'markdown', 'txt', 'json'] }],
    });
    if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
    const fp = picked.filePaths[0];
    const text = readTextFile(fp);
    const base = path.basename(fp).replace(/\.[^.]+$/, '');
    const sc = scenarioGen.scenarioFromText(text, { title: base });
    store.data.scenarios.unshift(sc);
    store.save();
    return { ok: true, scenario: sc };
  });

  ipcMain.handle('scenarios:export', async (_e, id) => {
    const sc = store.data.scenarios.find((s) => s.id === id);
    if (!sc) throw new Error('剧本不存在');
    const r = await dialog.showSaveDialog(mainWindow, {
      title: '导出剧本（.cocmod.json，可分享给其他玩家）',
      defaultPath: `${sc.title.replace(/[\\/:*?"<>|]/g, '_')}.cocmod.json`,
      filters: [{ name: 'CoCraft 剧本', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(r.filePath, JSON.stringify(sc, null, 2), 'utf8');
    return { ok: true, path: r.filePath };
  });

  /* ---- characters ---- */
  ipcMain.handle('characters:list', () => store.data.characters || []);

  ipcMain.handle('characters:save', (_e, raw) => {
    const existing = store.data.characters.find((c) => c.id === (raw && raw.id));
    if (existing && existing.builtin) throw new Error('内置示例角色卡不可直接修改，请先“复制为副本”');
    const ch = normalizeCharacter(raw);
    if (existing) {
      ch.id = existing.id;
      ch.createdAt = existing.createdAt || Date.now();
      const i = store.data.characters.findIndex((c) => c.id === existing.id);
      store.data.characters[i] = ch;
    } else {
      ch.createdAt = Date.now();
      store.data.characters.push(ch);
    }
    store.save();
    return ch;
  });

  ipcMain.handle('characters:delete', (_e, id) => {
    const i = store.data.characters.findIndex((c) => c.id === id);
    if (i < 0) return false;
    if (store.data.characters[i].builtin) throw new Error('内置示例角色卡不可删除');
    store.data.characters.splice(i, 1);
    store.save();
    return true;
  });

  ipcMain.handle('characters:duplicate', (_e, id) => {
    const src = store.data.characters.find((c) => c.id === id);
    if (!src) throw new Error('角色卡不存在');
    const copy = JSON.parse(JSON.stringify(src));
    copy.id = uid('char');
    copy.builtin = false;
    copy.name = (src.name + '（副本）').slice(0, 30);
    delete copy.createdAt;
    const ch = normalizeCharacter(copy);
    ch.createdAt = Date.now();
    store.data.characters.push(ch);
    store.save();
    return ch;
  });

  ipcMain.handle('characters:importFile', async () => {
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: '导入角色卡（.json）',
      properties: ['openFile'],
      filters: [{ name: '角色卡 JSON', extensions: ['json'] }],
    });
    if (picked.canceled || !picked.filePaths.length) return { ok: false, canceled: true };
    let data;
    try {
      data = JSON.parse(readTextFile(picked.filePaths[0]));
    } catch (e) {
      throw new Error('JSON 解析失败：' + e.message);
    }
    const src = data && data.character ? data.character : data;
    if (!src || typeof src !== 'object' || !src.name) throw new Error('这不像一份 CoCraft 角色卡（缺少 name 字段）');
    const ch = normalizeCharacter(src);
    ch.createdAt = Date.now();
    store.data.characters.push(ch);
    store.save();
    return { ok: true, character: ch };
  });

  ipcMain.handle('characters:export', async (_e, id) => {
    const c = store.data.characters.find((x) => x.id === id);
    if (!c) throw new Error('角色卡不存在');
    const r = await dialog.showSaveDialog(mainWindow, {
      title: '导出角色卡（.coc.json）',
      defaultPath: `${(c.name || '调查员').replace(/[\\/:*?"<>|]/g, '_')}.coc.json`,
      filters: [{ name: 'CoCraft 角色卡', extensions: ['json'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(r.filePath, JSON.stringify(c, null, 2), 'utf8');
    return { ok: true, path: r.filePath };
  });

  ipcMain.handle('characters:roll', () => {
    const attrs = coc.rollCharacteristics();
    return { attrs, derived: coc.derive(attrs) };
  });

  /* ---- games ---- */
  ipcMain.handle('games:list', () => games.listGames(store));
  ipcMain.handle('games:get', (_e, id) => games.findGame(store, id));
  ipcMain.handle('games:create', (_e, payload = {}) => games.createGame(store, { scenarioId: payload.scenarioId, characterId: payload.characterId }));

  ipcMain.handle('games:act', async (_e, { gameId, text } = {}) => {
    const settings = store.data.settings;
    const apiKey = decryptKey(settings.apiKeyEnc);
    return games.act(store, { gameId, text, apiKey, hasKey: !!apiKey });
  });

  ipcMain.handle('games:rewind', (_e, gameId) => games.rewind(store, gameId));
  ipcMain.handle('games:interlude', (_e, payload = {}) => games.settleInterlude(store, { gameId: payload.gameId, mode: payload.mode, saveToSheet: payload.saveToSheet }));
  ipcMain.handle('games:delete', (_e, gameId) => games.deleteGame(store, gameId));

  ipcMain.handle('games:exportLog', async (_e, gameId) => {
    const session = games.findGame(store, gameId);
    const r = await dialog.showSaveDialog(mainWindow, {
      title: '导出跑团记录（Markdown）',
      defaultPath: `${(session.title || '跑团记录').replace(/[\\/:*?"<>|]/g, '_')}-记录.md`,
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(r.filePath, games.exportMarkdown(session), 'utf8');
    return { ok: true, path: r.filePath };
  });

  /* ---- update ---- */
  const requireUpdater = () => {
    if (!updater) throw new Error('更新模块尚未就绪');
    return updater;
  };
  ipcMain.handle('update:getState', () => (updater ? updater.getState() : null));
  ipcMain.handle('update:check', () => requireUpdater().check({ manual: true }));
  ipcMain.handle('update:download', () => requireUpdater().download());
  ipcMain.handle('update:install', () => requireUpdater().install());
  ipcMain.handle('update:dismiss', () => requireUpdater().dismiss());
  ipcMain.handle('update:setFeed', (_e, url) => requireUpdater().setFeed(url));
  ipcMain.handle('update:setAutoCheck', (_e, enabled) => requireUpdater().setAutoCheck(enabled));
  ipcMain.handle('update:openDownload', () => requireUpdater().openDownload());

  /* ---- room ---- */
  ipcMain.handle('app:getLocalAddresses', () => listLocalAddresses());

  ipcMain.handle('room:hostStart', async (_e, payload = {}) => {
    if (roomHost) stopRoomHost();
    const options = payload && payload.options ? payload.options : {};
    return options.useRelay ? startRelayRoom(options) : startDirectRoom(options);
  });
  ipcMain.handle('room:hostStop', () => stopRoomHost());
  ipcMain.handle('room:hostStatus', () => roomHostStatus());
  ipcMain.handle('room:getMarkdown', () => (roomHost && roomHost.game ? roomHost.game.exportMarkdown() : ''));

  ipcMain.handle('room:exportMarkdown', async (_e, payload = {}) => {
    const title = String(payload.title || '跑团记录').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
    const r = await dialog.showSaveDialog(mainWindow, {
      title: '导出联机跑团记录（Markdown）',
      defaultPath: `${title}-记录.md`,
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(r.filePath, String(payload.markdown || ''), 'utf8');
    return { ok: true, path: r.filePath };
  });

  ipcMain.handle('settings:testRelay', async (_e, url) => {
    const rawInput = String(url == null ? '' : url).trim() || String(store.data.settings.relayUrl || '').trim();
    const norm = relayUrlUtil.normalizeRelayUrl(rawInput);
    if (!norm.ok) return { ok: false, error: norm.error };
    const healthUrl = relayUrlUtil.relayHealthUrl(norm.url);
    if (!healthUrl) return { ok: false, error: '中继服务器地址格式不正确' };
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 6000);
      const res = await fetch(healthUrl, { signal: ctrl.signal });
      clearTimeout(t);
      if (!res.ok) return { ok: false, error: '中继返回 HTTP ' + res.status };
      const data = await res.json().catch(() => ({}));
      return { ok: true, url: norm.url, message: '中继可用' + (Number.isFinite(Number(data.rooms)) ? ` · 当前房间 ${data.rooms}` : '') };
    } catch (e) {
      return { ok: false, error: '连不上中继服务器：' + ((e && e.message) || '网络错误') };
    }
  });

  /* ---- rules meta ---- */
  ipcMain.handle('rules:meta', () => ({
    skills: coc.SKILL_LIST,
    bases: coc.SKILL_BASES,
    characteristics: coc.CHARACTERISTICS,
  }));
}

/* -------------------------------- 更新服务 -------------------------------- */

function initUpdater() {
  let autoUpdater = null;
  try {
    // 惰性加载：更新模块的异常不应影响主流程启动
    ({ autoUpdater } = require('electron-updater'));
  } catch (e) {
    console.warn('[updater] electron-updater 不可用:', e.message);
  }
  updater = createUpdater({
    app: { getVersion: () => app.getVersion(), isPackaged: app.isPackaged },
    autoUpdater,
    settings: store.data.settings,
    env: process.env,
    persist: () => {
      try { store.save(); } catch (e) { console.warn('[updater] 保存更新配置失败:', e.message); }
    },
    openExternal: (url) => shell.openExternal(url),
  });
  if (autoUpdater) {
    autoUpdater.on('checking-for-update', () => updater.onChecking());
    autoUpdater.on('update-available', (info) => updater.onAvailable(info || {}));
    autoUpdater.on('update-not-available', (info) => updater.onNotAvailable(info || {}));
    autoUpdater.on('download-progress', (p) => updater.onProgress(p || {}));
    autoUpdater.on('update-downloaded', (info) => updater.onDownloaded(info || {}));
    autoUpdater.on('error', (err) => updater.onError(err));
  }
  updater.onChange((state) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.webContents.send('update:state', state); } catch (_) { /* ignore */ }
    }
  });
}

/* ------------------------------ 联机房间（房主端） ------------------------------ */

function listLocalAddresses() {
  const out = [];
  try {
    const ifs = os.networkInterfaces();
    for (const name of Object.keys(ifs)) {
      for (const ni of ifs[name] || []) {
        if (ni && (ni.family === 'IPv4' || ni.family === 4) && !ni.internal) out.push(ni.address);
      }
    }
  } catch (_) { /* ignore */ }
  return out;
}

function buildRoomScenario(scenarioId) {
  const sc = store.data.scenarios.find((s) => s.id === scenarioId) || store.data.scenarios.find((s) => s.builtin) || store.data.scenarios[0];
  if (!sc) throw new Error('没有可用的剧本');
  return JSON.parse(JSON.stringify(sc));
}

function archiveRoom(room, reason) {
  try {
    const rh = roomHost;
    const markdown = rh && rh.game && rh.roomCode === room.code ? rh.game.exportMarkdown() : '';
    if (!markdown) return;
    const mem = (room.members || (rh && rh.members) || []).filter((m) => m && !m.isGM);
    const now = Date.now();
    store.data.roomArchives = Array.isArray(store.data.roomArchives) ? store.data.roomArchives : [];
    store.data.roomArchives.unshift({
      id: uid('archive'),
      code: room.code,
      title: (rh && rh.game && rh.game.scenario && rh.game.scenario.title) || '跑团记录',
      startedAt: (rh && rh.game && rh.game.startedAt) || now,
      endedAt: now,
      playerCount: mem.length,
      reason: reason || '',
      markdown,
    });
    if (store.data.roomArchives.length > 20) store.data.roomArchives.length = 20;
    store.save();
  } catch (e) {
    console.warn('[room] 归档失败:', e.message);
  }
}

/** 处理房主端收到的游戏意图（直连来自本地 hub；中继来自中继转发）。v0.5：按玩家线定向广播 */
async function handleRoomIntent(roomCode, clientId, playerId, msg, opts = {}) {
  const rh = roomHost;
  if (!rh || rh.roomCode !== roomCode || !rh.game || !msg) return;
  const game = rh.game;
  const hub = rh.hub;
  const relay = !!rh.relay;
  const alt = opts && opts.alt ? opts.alt : null;
  const pub = (evt, toPlayerId) => hub.publishEvent(roomCode, evt, toPlayerId ? { toPlayerId } : undefined);
  const sync = () => hub.setGameState(roomCode, game.fullState());
  const sendErr = (message, code = 'BAD_STATE', toPid) => {
    const text = String(message || '操作失败').slice(0, 200);
    const targetPid = toPid || playerId;
    if (relay) {
      relaySend(rh, { t: 'host:error', roomCode, playerId: targetPid, code, message: text });
    } else if (clientId) {
      hub.send(clientId, { t: 'room:error', code, message: text });
    } else if (targetPid) {
      const m = hub.getMembers ? hub.getMembers(roomCode).find((x) => x.playerId === targetPid) : null;
      if (m && m.clientId) hub.send(m.clientId, { t: 'room:error', code, message: text });
    }
  };
  try {
    if (msg.t === 'room:start') {
      const members = hub.getMembers(roomCode);
      const r = game.start(members);
      const by = r.byPlayer || {};
      for (const pid of Object.keys(by)) {
        for (const e of by[pid].entries || []) pub(e, pid);
        pub({ type: 'suggestions', suggestions: by[pid].suggestions || [] }, pid);
      }
      sync();
      return;
    }
    if (msg.t === 'room:act') {
      const members = hub.getMembers(roomCode);
      const who = (members.find((m) => m.playerId === playerId) || {}).name || '';
      pub({ type: 'gm_thinking', thinking: true, name: who }, playerId);
      let r;
      try {
        r = await game.handleAction(playerId, msg.text);
      } finally {
        pub({ type: 'gm_thinking', thinking: false }, playerId);
      }
      // 拒绝/异常路径可能没有新 log，但返回的 entries 一定含可见系统提示；统一发给该玩家
      for (const e of (r && r.entries) || []) pub(e, playerId);
      pub({ type: 'suggestions', suggestions: (r && r.suggestions) || [] }, playerId);
      if (r && r.finished) pub({ type: 'finished' }, playerId);
      sync();
      return;
    }
    if (msg.t === 'room:interlude') {
      const r = game.handleInterlude(playerId, msg.mode, {});
      for (const e of r.entries || []) pub(e, playerId);
      pub({ type: 'suggestions', suggestions: r.suggestions || [] }, playerId);
      sync();
      return;
    }
    if (msg.t === 'room:dice') {
      const members = hub.getMembers(roomCode);
      const who = (members.find((m) => m.playerId === playerId) || {}).name || '调查员';
      const r = game.handleDice(playerId, msg.expr, msg.reason, who);
      for (const e of r.entries || []) pub(e, playerId);
      pub({ type: 'suggestions', suggestions: r.suggestions || [] }, playerId);
      if (r.finished) pub({ type: 'finished' }, playerId);
      sync();
      return;
    }
    if (msg.t === 'room:gmAction') {
      const r = game.handleGmAction(playerId, msg);
      const targets = r.targets || { [r.linePlayerId || (msg.linePlayerId || '')]: { entries: r.entries || [], suggestions: r.suggestions || [], finished: !!r.finished } };
      for (const pid of Object.keys(targets)) {
        if (!pid) continue;
        const t = targets[pid];
        for (const e of t.entries || []) pub(e, pid);
        pub({ type: 'suggestions', suggestions: t.suggestions || [] }, pid);
        if (t.finished) pub({ type: 'finished' }, pid);
      }
      sync();
      return;
    }
  } catch (e) {
    console.warn('[room] intent failed:', msg && msg.t, e && e.message);
    sendErr((e && e.message) || '操作失败');
  }
}

/* ------------------------------ 直连（房主内嵌 ws） ------------------------------ */

async function startDirectRoom(options = {}) {
  const scenario = buildRoomScenario(options.scenarioId);
  const mode = options.mode === 'human' ? 'human' : 'ai';
  const hostToken = roomProto.genToken(24);
  const sockets = new Map(); // clientId -> ws
  let hub = null;
  let game = null;
  const rh = { relay: false, roomCode: '', hostToken, port: 0, wss: null, hub: null, game: null, sockets, scenario, mode, startedAt: Date.now() };

  hub = new RoomHub({
    send: (clientId, m) => {
      const ws = sockets.get(clientId);
      if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(m)); } catch (_) { /* ignore */ } }
    },
    onGameIntent: (roomCode, clientId, playerId, m) => { Promise.resolve(handleRoomIntent(roomCode, clientId, playerId, m)).catch(() => {}); },
    onRoomClosed: (room, reason) => { archiveRoom(room, reason); },
  });
  const room = hub.createRoom({ hostToken, mode, scenario, options: { mode, scenarioId: scenario.id }, relay: false });
  const apiKey = decryptKey(store.data.settings.apiKeyEnc);
  game = new RoomGame({ scenario, mode, settings: store.data.settings, apiKey, hasKey: !!apiKey });
  rh.roomCode = room.code;
  rh.hub = hub;
  rh.game = game;

  let lastErr = null;
  let wss = null;
  let port = 0;
  for (let i = 0; i < 20; i += 1) {
    const tryPort = 7799 + i;
    try {
      // eslint-disable-next-line no-await-in-loop
      wss = await new Promise((resolve, reject) => {
        const s = new WebSocketServer({ port: tryPort, host: '0.0.0.0', maxPayload: roomProto.LIMITS.msgBytes });
        s.once('listening', () => resolve(s));
        s.once('error', (e) => { try { s.close(); } catch (_) { /* ignore */ } reject(e); });
      });
      port = tryPort;
      break;
    } catch (e) {
      lastErr = e;
    }
  }
  if (!wss) {
    hub.closeRoom(room.code, 'START_FAILED');
    throw new Error('无法启动联机服务（端口 7799–7818 均被占用）' + (lastErr ? '：' + lastErr.message : ''));
  }
  wss.on('connection', (ws, req) => {
    const clientId = roomProto.genId('c', 5);
    sockets.set(clientId, ws);
    const ip = (req && req.socket && req.socket.remoteAddress) || 'local';
    ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(String(data)); } catch (_) {
        hub.send(clientId, { t: 'room:error', code: 'BAD_MESSAGE', message: roomProto.errText('BAD_MESSAGE') });
        return;
      }
      try { hub.handleClient(clientId, msg, { ip }); } catch (e) { console.warn('[room] handle error:', e && e.message); }
    });
    ws.on('close', () => { sockets.delete(clientId); try { hub.disconnect(clientId); } catch (_) { /* ignore */ } });
    ws.on('error', () => { /* ignore */ });
  });

  rh.port = port;
  rh.wss = wss;
  roomHost = rh;
  const ips = listLocalAddresses();
  return {
    ok: true,
    relay: false,
    roomCode: room.code,
    hostToken,
    port,
    localUrl: `ws://127.0.0.1:${port}`,
    addresses: (ips.length ? ips : ['127.0.0.1']).map((ip) => `${ip}:${port}`),
    members: [],
  };
}

/* ------------------------------ 中继（房主端带心跳/自动重连） ------------------------------ */

const RELAY_HEARTBEAT_MS = 12000;
const RELAY_PONG_TIMEOUT_MS = 36000;

function relaySend(rh, payload) {
  const ws = rh && rh.relayWs;
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(payload)); return true; } catch (_) { /* ignore */ }
  }
  return false;
}

function stopRelayHeartbeat(rh) {
  if (rh && rh.heartbeatTimer) { clearInterval(rh.heartbeatTimer); rh.heartbeatTimer = null; }
}

function startRelayHeartbeat(rh) {
  stopRelayHeartbeat(rh);
  rh.lastHostPong = Date.now();
  rh.heartbeatTimer = setInterval(() => {
    if (!rh || rh.stopped || roomHost !== rh) return;
    const ws = rh.relayWs;
    if (!ws || ws.readyState !== 1) return;
    if (Date.now() - (rh.lastHostPong || 0) > RELAY_PONG_TIMEOUT_MS) {
      // 连续多个周期无 pong：判定半开死连接，主动终止触发重连
      console.warn('[room][relay] 心跳超时，主动断开并重连');
      try { ws.terminate(); } catch (_) { /* ignore */ }
      return;
    }
    relaySend(rh, { t: 'host:ping', roomCode: rh.roomCode, t0: Date.now() });
  }, RELAY_HEARTBEAT_MS);
  if (rh.heartbeatTimer && typeof rh.heartbeatTimer.unref === 'function') rh.heartbeatTimer.unref();
}

function cleanupRelayRefs(rh) {
  if (!rh) return;
  stopRelayHeartbeat(rh);
  if (rh.reconnectTimer) { clearTimeout(rh.reconnectTimer); rh.reconnectTimer = null; }
  if (rh._resumeReject) {
    const rej = rh._resumeReject;
    rh._resumeReject = null; rh._resumeResolve = null;
    try { rej(new Error('已停止')); } catch (_) { /* ignore */ }
  }
}

function openRelaySocket(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    let ws;
    try { ws = new WebSocket(url, { handshakeTimeout: timeoutMs, maxPayload: roomProto.LIMITS.msgBytes }); }
    catch (e) { reject(new Error('中继服务器地址无效：' + ((e && e.message) || ''))); return; }
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) { try { ws.terminate(); } catch (_) { /* ignore */ } reject(err); } else resolve(ws);
    };
    const timer = setTimeout(() => finish(new Error('连接中继服务器超时')), timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    ws.once('open', () => finish(null));
    ws.once('error', (e) => finish(new Error('连不上中继服务器：' + ((e && e.message) || '网络错误'))));
    ws.once('close', () => finish(new Error('中继服务器关闭了连接')));
  });
}

function wireRelaySocket(rh, ws) {
  rh.relayWs = ws;
  rh.lastHostPong = Date.now();
  ws.on('message', (data) => {
    let m;
    try { m = JSON.parse(String(data)); } catch (_) { return; }
    if (!m || !m.t) return;
    rh.lastHostPong = Date.now();
    if (m.t === 'host:pong') return;
    if (m.t === 'relay:hostResumed') {
      if (typeof rh._resumeResolve === 'function') {
        const res = rh._resumeResolve;
        rh._resumeResolve = null; rh._resumeReject = null;
        res(m);
      }
      return;
    }
    if (m.t === 'room:error') {
      if (typeof rh._resumeReject === 'function') {
        const rej = rh._resumeReject;
        rh._resumeResolve = null; rh._resumeReject = null;
        rej(new Error(m.message || m.code || '恢复房间失败'));
      }
      return;
    }
    if (m.t === 'host:intent') {
      if (Array.isArray(m.members)) rh.members = m.members;
      Promise.resolve(handleRoomIntent(rh.roomCode, null, m.playerId, m.msg, { relay: true })).catch(() => {});
    } else if (m.t === 'host:presence') {
      if (Array.isArray(m.members)) rh.members = m.members;
    } else if (m.t === 'room:closed') {
      if (roomHost === rh) {
        archiveRoom({ code: rh.roomCode, members: rh.members }, m.reason || 'CLOSED');
        cleanRelayStop(rh);
        roomHost = null;
        try { ws.close(); } catch (_) { /* ignore */ }
      }
    }
  });
  ws.on('close', () => {
    if (rh.relayWs !== ws) return;
    rh.relayWs = null;
    stopRelayHeartbeat(rh);
    if (typeof rh._resumeReject === 'function') {
      const rej = rh._resumeReject;
      rh._resumeResolve = null; rh._resumeReject = null;
      try { rej(new Error('连接中断')); } catch (_) { /* ignore */ }
    }
    if (rh.stopped || roomHost !== rh) return;
    // 非用户主动停止：不归档、不清空 roomHost，进入自动重连（宽限 60s 内恢复房间）
    scheduleRelayReconnect(rh);
  });
  ws.on('error', () => { /* close 会接管重连 */ });
}

function cleanRelayStop(rh) {
  if (!rh) return;
  rh.stopped = true;
  stopRelayHeartbeat(rh);
  if (rh.reconnectTimer) { clearTimeout(rh.reconnectTimer); rh.reconnectTimer = null; }
  rh.reconnecting = false;
  if (typeof rh._resumeReject === 'function') {
    const rej = rh._resumeReject;
    rh._resumeResolve = null; rh._resumeReject = null;
    try { rej(new Error('已停止')); } catch (_) { /* ignore */ }
  }
}

function scheduleRelayReconnect(rh) {
  if (!rh || rh.stopped || rh.reconnecting || roomHost !== rh) return;
  rh.reconnecting = true;
  const delays = [500, 1000, 2000, 4000, 8000, 12000];
  let attempt = 0;
  const tryOnce = async () => {
    if (!rh || rh.stopped || roomHost !== rh) { if (rh) rh.reconnecting = false; return; }
    if (!rh.url) { rh.reconnecting = false; return; }
    let ws = null;
    try {
      ws = await openRelaySocket(rh.url, 8000);
      if (!rh || rh.stopped || roomHost !== rh) { try { ws.close(); } catch (_) { /* ignore */ } return; }
      const resumed = new Promise((resolve, reject) => {
        rh._resumeResolve = resolve;
        rh._resumeReject = reject;
        const t = setTimeout(() => {
          if (rh._resumeReject === reject) {
            rh._resumeResolve = null; rh._resumeReject = null;
            reject(new Error('恢复房间超时'));
          }
        }, 8000);
        if (t && typeof t.unref === 'function') t.unref();
      });
      wireRelaySocket(rh, ws);
      try { ws.send(JSON.stringify({ t: 'relay:hostResume', roomCode: rh.roomCode, hostToken: rh.hostToken })); }
      catch (e) { throw new Error('恢复房间发送失败'); }
      await resumed;
      if (!rh || rh.stopped || roomHost !== rh) return;
      rh.reconnecting = false;
      rh.reconnectAttempts = 0;
      startRelayHeartbeat(rh);
      // 恢复成功后立即重发全量权威状态（各线），并继续处理后续 host:intent
      relaySend(rh, { t: 'host:state', roomCode: rh.roomCode, state: rh.game.fullState() });
      console.log('[room][relay] 已重新连接中继并恢复房间', rh.roomCode);
    } catch (e) {
      const msg = String((e && e.message) || '');
      // 恢复失败：关闭本次尝试的连接，避免旧 socket 事件干扰
      if (rh && ws && rh.relayWs === ws) {
        const bad = rh.relayWs;
        rh.relayWs = null;
        try { bad.close(); } catch (_) { /* ignore */ }
      }
      if (!rh || rh.stopped || roomHost !== rh) return;
      // 房间已被中继解散/不存在：停止重连并归档
      if (/不存在|已解散|ROOM_NOT_FOUND|ROOM_CLOSED|关闭/.test(msg)) {
        archiveRoom({ code: rh.roomCode, members: rh.members }, 'RELAY_LOST');
        cleanRelayStop(rh);
        rh.reconnecting = false;
        roomHost = null;
        return;
      }
      const d = delays[Math.min(attempt, delays.length - 1)];
      attempt += 1;
      rh.reconnectTimer = setTimeout(tryOnce, d);
      if (rh.reconnectTimer && typeof rh.reconnectTimer.unref === 'function') rh.reconnectTimer.unref();
    }
  };
  tryOnce();
}

async function startRelayRoom(options = {}) {
  const relayRaw = String((options && options.relayUrl) || store.data.settings.relayUrl || '').trim();
  if (!relayRaw) throw new Error('请先填写中继服务器地址');
  const norm = relayUrlUtil.normalizeRelayUrl(relayRaw);
  if (!norm.ok) throw new Error(norm.error);
  const url = norm.url;
  const ws = await openRelaySocket(url, 8000);
  const scenario = buildRoomScenario(options.scenarioId);
  const mode = options.mode === 'human' ? 'human' : 'ai';
  const hostToken = roomProto.genToken(24);
  let created;
  try {
    created = await new Promise((resolve, reject) => {
      let done = false;
      const finish = (err, val) => {
        if (done) return;
        done = true;
        clearTimeout(t);
        ws.off('message', onMsg);
        ws.off('close', onClose);
        if (err) reject(err); else resolve(val);
      };
      const onMsg = (data) => {
        let m;
        try { m = JSON.parse(String(data)); } catch (_) { return; }
        if (m.t === 'relay:hostCreated') finish(null, m);
        else if (m.t === 'room:error') finish(new Error(m.message || '创建房间失败'));
      };
      const onClose = () => finish(new Error('中继服务器在创建房间时断开连接'));
      const t = setTimeout(() => finish(new Error('中继服务器没有响应，创建房间超时')), 8000);
      if (t && typeof t.unref === 'function') t.unref();
      ws.on('message', onMsg);
      ws.on('close', onClose);
      try { ws.send(JSON.stringify({ t: 'relay:hostCreate', hostToken, mode, scenario, options: { mode, scenarioId: scenario.id } })); }
      catch (_) { finish(new Error('发送创建房间请求失败')); }
    });
  } catch (e) {
    try { ws.terminate(); } catch (_) { /* ignore */ }
    throw e;
  }
  // 旧版中继不认识定向事件 to（会广播给所有人，破坏分线私密性）：必须要求 v0.5+ 能力后再开局
  if (!created.capabilities || !created.capabilities.directedEvents) {
    try { ws.close(); } catch (_) { /* ignore */ }
    throw new Error('当前中继服务器版本过旧（不支持分线定向事件）；请更新服务器 / relay-deploy 到 v0.5 后再试');
  }
  const roomCode = created.roomCode;
  const apiKey = decryptKey(store.data.settings.apiKeyEnc);
  const game = new RoomGame({ scenario, mode, settings: store.data.settings, apiKey, hasKey: !!apiKey });
  const rh = {
    relay: true, relayWs: null, roomCode, hostToken, game, hub: null, members: [],
    startedAt: Date.now(), scenario, mode,
    url, relayUrl: norm.url, stopped: false, reconnecting: false, reconnectAttempts: 0,
    heartbeatTimer: null, reconnectTimer: null, lastHostPong: Date.now(),
    _resumeResolve: null, _resumeReject: null,
  };
  rh.hub = {
    publishEvent: (code, evt, optsPub = {}) => {
      relaySend(rh, Object.assign({ t: 'host:event', roomCode: code, event: evt }, optsPub && optsPub.toPlayerId ? { to: optsPub.toPlayerId } : {}));
      return null;
    },
    setGameState: (code, state) => { relaySend(rh, { t: 'host:state', roomCode: code, state }); },
    getMembers: () => rh.members,
    send: () => {},
  };
  roomHost = rh;
  wireRelaySocket(rh, ws);
  startRelayHeartbeat(rh);
  return {
    ok: true,
    relay: true,
    relayUrl: norm.url,
    roomCode,
    hostToken,
    port: 0,
    localUrl: norm.url,
    addresses: [norm.url],
    invite: norm.url,
  };
}

function stopRoomHost() {
  const rh = roomHost;
  if (!rh) return { ok: true };
  try {
    if (rh.relay) {
      rh.stopped = true;
      stopRelayHeartbeat(rh);
      if (rh.reconnectTimer) { clearTimeout(rh.reconnectTimer); rh.reconnectTimer = null; }
      rh.reconnecting = false;
      if (typeof rh._resumeReject === 'function') {
        const rej = rh._resumeReject;
        rh._resumeResolve = null; rh._resumeReject = null;
        try { rej(new Error('已停止')); } catch (_) { /* ignore */ }
      }
      archiveRoom({ code: rh.roomCode, members: rh.members }, 'HOST_CLOSED');
      const ws = rh.relayWs;
      rh.relayWs = null;
      roomHost = null;
      if (ws) {
        try { ws.send(JSON.stringify({ t: 'host:close', roomCode: rh.roomCode })); } catch (_) { /* ignore */ }
        try { ws.close(); } catch (_) { /* ignore */ }
      }
    } else {
      // 先关闭房间（触发归档，此时 roomHost 仍指向 rh），再清理引用
      if (rh.hub) rh.hub.closeRoom(rh.roomCode, 'HOST_CLOSED');
      roomHost = null;
    }
  } catch (e) {
    console.warn('[room] stop failed:', e.message);
    roomHost = null;
  }
  try {
    if (rh.wss) { try { rh.wss.close(); } catch (_) { /* ignore */ } }
    if (rh.sockets) {
      for (const ws of rh.sockets.values()) { try { ws.terminate(); } catch (_) { /* ignore */ } }
      rh.sockets.clear();
    }
  } catch (_) { /* ignore */ }
  return { ok: true };
}

function roomHostStatus() {
  const rh = roomHost;
  if (!rh) return { hosting: false };
  const relayDisplay = rh.relay ? (rh.relayUrl || relayUrlUtil.relayWsUrl(store.data.settings.relayUrl)) : '';
  return {
    hosting: true,
    relay: !!rh.relay,
    roomCode: rh.roomCode,
    port: rh.port || 0,
    relayUrl: relayDisplay,
    localUrl: rh.relay ? relayDisplay : `ws://127.0.0.1:${rh.port}`,
    addresses: rh.relay ? [relayDisplay] : (listLocalAddresses().length ? listLocalAddresses() : ['127.0.0.1']).map((ip) => `${ip}:${rh.port}`),
    reconnecting: !!rh.reconnecting,
  };
}

/* -------------------------------- 窗口 -------------------------------- */

function createWindow() {
  const iconPath = path.join(ROOT, 'build', 'icon.ico');
  const ui = (store.data.ui = store.data.ui || {});
  const bounds = ui.bounds && ui.bounds.width >= 1100 ? ui.bounds : { width: 1400, height: 900 };
  mainWindow = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    minWidth: 1100,
    minHeight: 700,
    backgroundColor: '#0b0f12',
    title: 'CoCraft',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
    },
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    // 启动静默检查：首屏后延迟 5 秒，不阻塞启动；失败静默；冒烟模式下不触发
    if (!IS_SMOKE) {
      const timer = setTimeout(() => {
        if (!updater) return;
        updater.check({ manual: false }).catch(() => { /* 静默失败 */ });
      }, 5000);
      if (timer && typeof timer.unref === 'function') timer.unref();
    }
  });

  mainWindow.on('close', () => {
    if (IS_SMOKE || !mainWindow || mainWindow.isDestroyed()) return;
    try {
      const b = mainWindow.getBounds();
      store.data.ui = { bounds: { x: b.x, y: b.y, width: b.width, height: b.height } };
      store.save();
    } catch (_) { /* ignore */ }
  });

  // 开发/测试辅助：F12 开合 DevTools
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') {
      mainWindow.webContents.toggleDevTools();
      event.preventDefault();
    }
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    mainWindow.loadURL(devUrl);
  } else {
    mainWindow.loadFile(path.join(ROOT, 'dist', 'index.html'));
  }

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedExternal(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('will-navigate', (e, url) => {
    const cur = mainWindow.webContents.getURL();
    if (devUrl && url.startsWith(devUrl)) return;
    if (url !== cur) {
      e.preventDefault();
      if (isAllowedExternal(url)) shell.openExternal(url);
    }
  });

  if (IS_SMOKE) {
    mainWindow.webContents.on('console-message', (_e, level, message, line, sourceId) => {
      console.log(`[renderer:${level}] ${message} (${sourceId}:${line})`);
    });
  }
}

/* --------------------------- 启动时清理旧版本残留 --------------------------- */

function cleanupAppResidueOnStartup() {
  if (!app.isPackaged || IS_SMOKE) return;
  try {
    const cacheDir = path.join(app.getPath('appData'), 'cocraft-updater');
    const status = updater && typeof updater.getState === 'function' ? (updater.getState() || {}).status : '';
    // 正在检查/有可下载更新/下载中/已下载待安装时不动缓存，避免误删更新包
    const active = ['checking', 'available', 'downloading', 'downloaded'].includes(status);
    const log = (m) => console.log(m);
    const r1 = cleanOld.cleanUpdaterCache({ cacheDir, currentVersion: app.getVersion(), active, log });
    const r2 = cleanOld.cleanTempArtifacts({ tmpDir: os.tmpdir(), log });
    if (r1.skippedActive) console.log('[clean] 更新进行中，跳过更新缓存清理');
    const failed = [...(r1.failed || []), ...(r2.failed || [])];
    if (failed.length) console.warn('[clean] 部分残留未能清理（不影响启动）：' + JSON.stringify(failed.slice(0, 4)));
  } catch (e) {
    // 清理失败静默，不影响启动
    console.warn('[clean] 启动清理失败（已忽略）：' + ((e && e.message) || e));
  }
}

/* ------------------------------ 冒烟自检 ------------------------------ */

async function runSmoke(win) {
  // 开发态写到项目 smoke/；打包后 asar 内不可写，改写到系统临时目录
  const outDir = app.isPackaged ? path.join(os.tmpdir(), 'cocraft-smoke-out') : path.join(ROOT, 'smoke');
  fs.mkdirSync(outDir, { recursive: true });
  console.log('[smoke] outDir =', outDir);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const js = (code) => win.webContents.executeJavaScript(code, true);
  const shot = async (name) => {
    try {
      // 触发一次合成器重绘，避免后台窗口截到上一帧；rAF 在后台可能被节流，必须加超时兜底防止冒烟卡死
      await Promise.race([
        win.webContents.executeJavaScript("(function(){ const el = document.body; const old = el.style.filter; el.style.filter = 'brightness(0.998)'; return new Promise((resolve) => { let done = false; const finish = () => { if (done) return; done = true; el.style.filter = old; resolve(true); }; setTimeout(() => { try { requestAnimationFrame(() => requestAnimationFrame(finish)); } catch (_) { finish(); } setTimeout(finish, 150); }, 180); }); })()", true),
        new Promise((r) => setTimeout(r, 700)),
      ]);
    } catch (_) { /* ignore */ }
    await new Promise((r) => setTimeout(r, 120));
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(outDir, name + '.png'), img.toPNG());
  };
  const nav = (page, param = '') => js(`window.__cocraftNav && window.__cocraftNav(${JSON.stringify(page)}, ${JSON.stringify(param)})`);
  const results = { steps: [] };
  const step = async (name, fn) => {
    try {
      const r = await fn();
      results.steps.push({ name, ok: true, info: r === undefined ? '' : r });
    } catch (e) {
      results.steps.push({ name, ok: false, error: e && e.message });
      console.error('[smoke] step failed:', name, e);
    }
  };

  await wait(1800);
  await step('home', async () => { await shot('01-home'); return await js(`document.querySelector('.brand-name') ? document.querySelector('.brand-name').innerText : 'missing';`); });
  await step('library', async () => { await nav('library'); await wait(1000); await shot('02-library'); return await js(`document.querySelectorAll('.mod-card').length`); });
  await step('characters', async () => { await nav('characters'); await wait(700); await shot('03-characters'); return await js(`document.querySelectorAll('.char-card').length`); });
  await step('workshop', async () => { await nav('workshop'); await wait(700); await shot('04-workshop'); return await js(`document.querySelectorAll('.ws-item').length`); });
  await step('settings', async () => { await nav('settings'); await wait(600); await shot('05-settings'); return 'ok'; });
  await step('settings-update', async () => {
    // 只验证状态机与 IPC 边界，不触发真实下载/安装（冒烟不联网）
    await nav('settings');
    await wait(500);
    const state = await js(`window.api.invoke('update:getState')`);
    await js(`(function(){ const el = document.querySelector('.update-panel'); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'start' }); window.scrollTo(0, document.body.scrollHeight); return true; })()`);
    await wait(500);
    await shot('12-update-panel');
    let badFeedRejected = false;
    try {
      await js(`window.api.invoke('update:setFeed', 'http://example.com/updates').then(() => false, () => true)`).then((v) => { badFeedRejected = v === true; });
    } catch (_) { badFeedRejected = true; }
    let installRejected = false;
    try {
      await js(`window.api.invoke('update:install').then(() => false, () => true)`).then((v) => { installRejected = v === true; });
    } catch (_) { installRejected = true; }
    return {
      currentVersion: state && state.currentVersion,
      status: state && state.status,
      portable: state && state.portable,
      canInstall: state && state.canInstall,
      badFeedRejected,
      installRejected,
    };
  });

  let gameId = '';
  await step('create-game', async () => {
    const g = games.createGame(store, { scenarioId: store.data.scenarios[0].id, characterId: store.data.characters[0].id });
    gameId = g.id;
    return { gameId, logLen: g.log.length };
  });
  await step('play-start', async () => {
    await nav('play', gameId);
    await wait(1000);
    await shot('06-play-start');
    const firstEntry = await js(`(function(){ const el=document.querySelector('.entry-gm .gm-text'); return el ? el.innerText : ''; })()`);
    const sceneName = store.data.scenarios.find((x) => x.id === store.data.games.find((g) => g.id === gameId).scenarioId).scenes[0].name;
    if (!firstEntry || !firstEntry.includes(sceneName)) throw new Error('开局第一条不是第一幕正文：' + firstEntry.slice(0, 60));
    const intro = store.data.scenarios.find((x) => x.id === store.data.games.find((g) => g.id === gameId).scenarioId).intro;
    if (intro && firstEntry.trim() === intro.trim()) throw new Error('开局第一条仍是简介 intro');
    const attrCount = await js(`document.querySelectorAll('.pc-attr').length`);
    const hasStr = await js(`document.body.innerText.includes('力量')`);
    if (attrCount < 8 || !hasStr) throw new Error('角色面板缺少属性：' + attrCount);
    return { entries: await js(`document.querySelectorAll('.entry').length`), attrCount, hasStr, firstEntry: firstEntry.slice(0, 48) };
  });
  await step('act-ipc', async () => {
    const res = await js(`window.api.invoke('games:act', { gameId: ${JSON.stringify(gameId)}, text: '用【侦查】查看码头的木桩' })`);
    await js(`window.__cocraftRefreshPlay && window.__cocraftRefreshPlay()`);
    await wait(900);
    await shot('07-play-after-check');
    return { turn: res.turn, clues: res.cluesFound.length, lastTwo: res.log.slice(-2).map((e) => e.type + ':' + String(e.text).slice(0, 42)) };
  });
  await step('advance', async () => {
    await js(`window.api.invoke('games:act', { gameId: ${JSON.stringify(gameId)}, text: '坚持离开，前往下一幕' })`);
    await js(`window.__cocraftRefreshPlay && window.__cocraftRefreshPlay()`);
    await wait(900);
    await shot('08-play-scene2');
    const g = games.findGame(store, gameId);
    return { sceneIndex: g.sceneIndex, logLen: g.log.length };
  });
  await step('rewind', async () => {
    const r = games.rewind(store, gameId);
    await js('window.__cocraftRefreshPlay && window.__cocraftRefreshPlay()');
    await wait(450);
    return { ok: r.ok, sceneIndex: r.session.sceneIndex, turn: r.session.turn, logLen: r.session.log.length, interlude: r.session.interlude };
  });
  await step('relaunch-play', async () => {
    await nav('play', gameId);
    await wait(900);
    await shot('09-play-after-rewind');
    return 'ok';
  });
  await step('options-click', async () => {
    const count = await js(`document.querySelectorAll('.option-btn').length`);
    if (count < 2) throw new Error('选项不足 2 条：' + count);
    const filled = await js(`(function(){ const e=document.querySelector('.option-edit'); if(!e) return ''; e.click(); return new Promise((r)=>setTimeout(()=>{ const ta=document.querySelector('.composer-input'); r(ta ? ta.value : ''); }, 260)); })()`);
    const turnBefore = await js(`window.api.invoke('games:get', ${JSON.stringify(gameId)}).then((s) => s.turn)`);
    const entriesBefore = await js(`document.querySelectorAll('.entry').length`);
    // 同一 tick 连点两次：单飞锁应只提交一次行动
    const clicked = await js(`(function(){ const b=document.querySelector('.option-btn'); if(!b||b.disabled) return false; b.click(); b.click(); return true; })()`);
    let turn = turnBefore;
    let entriesAfter = entriesBefore;
    for (let i = 0; i < 50; i += 1) {
      await wait(160);
      turn = await js(`window.api.invoke('games:get', ${JSON.stringify(gameId)}).then((s) => s.turn)`);
      entriesAfter = await js(`document.querySelectorAll('.entry').length`);
      if (turn > turnBefore && entriesAfter > entriesBefore) break;
    }
    await wait(300);
    await shot('20-option-click');
    if (!(entriesAfter > entriesBefore)) throw new Error('点击选项后 3 秒内没有新增可见消息');
    if (turn !== turnBefore + 1) throw new Error('连点选项应只产生一次行动：turn ' + turnBefore + ' → ' + turn);
    return { count, filled, doubleClicked: clicked, turnBefore, turn, entriesBefore, entriesAfter, optionsAfter: await js(`document.querySelectorAll('.option-btn').length`) };
  });
  await step('interlude-ui-open', async () => {
    await js(`window.api.invoke('games:act', { gameId: ${JSON.stringify(gameId)}, text: '坚持离开，前往下一幕' })`);
    await js(`window.__cocraftRefreshPlay && window.__cocraftRefreshPlay()`);
    let hasModal = false;
    for (let i = 0; i < 50; i += 1) {
      await wait(160);
      hasModal = await js(`!!document.querySelector('.interlude-card')`);
      if (hasModal) break;
    }
    await wait(350);
    await shot('18-interlude-modal');
    // 待结算期间提交行动应得到明确的系统提示（经同一 IPC；UI 同时禁用输入与选项）
    const blockedMsg = await js(`window.api.invoke('games:act', { gameId: ${JSON.stringify(gameId)}, text: '趁幕间继续调查' }).then(() => '', (e) => String((e && e.message) || e))`);
    if (!/请先完成幕间成长结算/.test(blockedMsg)) throw new Error('pending 幕间提交行动没有明确提示：' + blockedMsg);
    const inputDisabled = await js(`!!document.querySelector('.composer-input') && !!document.querySelector('.composer-input').disabled`);
    return { hasModal, blockedMsg, inputDisabled, optionsHidden: await js(`!document.querySelector('.option-btn')`), title: await js(`(document.querySelector('.interlude-title') || {}).textContent || ''`) };
  });
  await step('interlude-ui-settle', async () => {
    const clicked = await js(`(function(){ const b=document.querySelector('.interlude-card .btn.primary'); if(!b||b.disabled) return false; b.click(); return true; })()`);
    let resultShown = false;
    for (let i = 0; i < 60; i += 1) {
      await wait(160);
      resultShown = await js(`(function(){ const card=document.querySelector('.interlude-card'); if(!card) return false; return !!card.querySelector('.interlude-row') && /继续|查看结局/.test((card.querySelector('.btn.primary')||{}).textContent||''); })()`);
      if (resultShown) break;
    }
    await wait(350);
    await shot('19-interlude-result');
    const mid = await js(`window.api.invoke('games:get', ${JSON.stringify(gameId)})`);
    const continued = await js(`(function(){ const b=document.querySelector('.interlude-card .btn.primary'); if(!b||b.disabled) return false; b.click(); return true; })()`);
    let optionsAfter = 0;
    let modalGone = false;
    for (let i = 0; i < 30; i += 1) {
      await wait(150);
      optionsAfter = await js(`document.querySelectorAll('.option-btn').length`);
      modalGone = await js(`!document.querySelector('.interlude-card')`);
      if (modalGone && optionsAfter >= 2) break;
    }
    if (optionsAfter < 2 || !modalGone) throw new Error('关闭幕间结算后没有立即出现 2–4 条新选项：' + optionsAfter);
    // 实际点击一条新选项，确认能推进下一轮
    const turnBeforeClick = mid.turn;
    const clickedNext = await js(`(function(){ const b=document.querySelector('.option-btn'); if(!b||b.disabled) return false; b.click(); return true; })()`);
    let turnAfter = turnBeforeClick;
    for (let i = 0; i < 50; i += 1) {
      await wait(160);
      turnAfter = await js(`window.api.invoke('games:get', ${JSON.stringify(gameId)}).then((s) => s.turn)`);
      if (turnAfter > turnBeforeClick) break;
    }
    if (!clickedNext || !(turnAfter > turnBeforeClick)) throw new Error('结算后点击新选项没有推进下一轮');
    await wait(300);
    return {
      clicked, resultShown, continued,
      interludeCleared: mid.interlude === null,
      hasGrowth: Array.isArray(mid.log) && mid.log.some((e) => e.type === 'growth'),
      sceneIndex: mid.sceneIndex,
      suggestions: (mid.suggestions || []).length,
      modalGone, optionsAfter, clickedNext, turnBeforeClick, turnAfter,
    };
  });
  await step('library-filter', async () => {
    await nav('library');
    await wait(800);
    const n = await js(`(function(){ const el=document.querySelector('.filter-search'); if(!el) return -1; const setter=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set; setter.call(el,'灯塔'); el.dispatchEvent(new Event('input',{bubbles:true})); return new Promise(r=>setTimeout(()=>r(document.querySelectorAll('.mod-card').length),500)); })()`);
    await shot('10-library-search');
    return n;
  });
  if (process.env.COCRAFT_SMOKE_CRAWL) {
    await step('crawl-all', async () => {
      await nav('library');
      await wait(800);
      const r = await js(`window.api.invoke('modules:crawlAll')`);
      await wait(800);
      await shot('11-library-after-crawl');
      return r;
    });
  }

  if (process.env.COCRAFT_SMOKE_ROOM) {
    const guest = { ws: null, queue: [] };
    const gSend = (m) => { if (guest.ws && guest.ws.readyState === 1) guest.ws.send(JSON.stringify(m)); };
    const gWait = (pred, ms = 8000, label = '') => new Promise((resolve, reject) => {
      const t = setTimeout(() => { clearInterval(iv); reject(new Error('guest wait timeout: ' + label)); }, ms);
      const tryGet = () => {
        const i = guest.queue.findIndex(pred);
        if (i < 0) return null;
        const m = guest.queue[i];
        guest.queue.splice(i, 1);
        return m;
      };
      const hit = tryGet();
      if (hit) { clearTimeout(t); resolve(hit); return; }
      const iv = setInterval(() => {
        const m = tryGet();
        if (m) { clearInterval(iv); clearTimeout(t); resolve(m); }
      }, 40);
    });
    const gConnect = () => new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${roomHost.port}`);
      guest.ws = ws;
      ws.on('message', (data) => { try { guest.queue.push(JSON.parse(String(data))); } catch (_) { /* ignore */ } });
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    let guestJoin = null;
    const clickText = (re, scope) => js(`(function(){ const root = ${scope ? `document.querySelector(${JSON.stringify(scope)})` : 'document'}; if (!root) return false; const b = [...root.querySelectorAll('button')].find((x) => ${re}.test(x.textContent || '') && !x.disabled); if (b) { b.click(); return true; } return false; })()`);

    await step('room-page', async () => {
      await nav('multi');
      await wait(900);
      await shot('13-multi-page');
      return await js(`!!document.querySelector('.multi-panel') && [...document.querySelectorAll('.multi-panel button')].some((b) => /创建联机房间/.test(b.textContent || ''))`);
    });
    await step('room-create', async () => {
      const clicked = await clickText('/创建联机房间/');
      if (!clicked) throw new Error('create button not found');
      for (let i = 0; i < 40; i += 1) { if (roomHost && roomHost.roomCode) break; await wait(150); }
      if (!roomHost) throw new Error('room host not started');
      await js(`(function(){ const el = document.querySelector('.room-code'); return el ? el.textContent : ''; })()`);
      await wait(900);
      await shot('14-room-lobby');
      const domCode = await js(`(function(){ const el = document.querySelector('.room-code'); return el ? el.textContent.trim() : ''; })()`);
      return { roomCode: roomHost.roomCode, port: roomHost.port, domCode, isHostJoined: !!(roomHost.hub && roomHost.hub.getRoom(roomHost.roomCode) && roomHost.hub.getRoom(roomHost.roomCode).members.some((m) => m.isHost)) };
    });
    await step('room-guest-join', async () => {
      await gConnect();
      const code = roomHost.roomCode;
      gSend({ t: 'room:join', code, name: '脚本玩家', character: store.data.characters[0] });
      const joined = await gWait((m) => m.t === 'room:joined', 8000, 'guest joined');
      guestJoin = joined.you;
      gSend({ t: 'room:ready', ready: true });
      await wait(300);
      for (let i = 0; i < 30; i += 1) {
        const ok = await js(`document.body.innerText.includes('脚本玩家')`);
        if (ok) break;
        await wait(150);
      }
      return { playerId: joined.you.playerId, members: joined.state.members.length, domSeen: await js(`document.body.innerText.includes('脚本玩家')`) };
    });
    await step('room-host-ready', async () => {
      const clicked = await js(`(function(){ const rows = [...document.querySelectorAll('.member-row')]; const row = rows.find((r) => /你/.test(r.textContent || '')); if (!row) return false; const b = [...row.querySelectorAll('button')].find((x) => /^准备$/.test((x.textContent || '').trim())); if (b) { b.click(); return true; } return false; })()`);
      await gWait((m) => m.t === 'room:state' && m.state.members.length === 2 && m.state.members.every((x) => x.ready), 6000, 'all ready');
      await wait(300);
      return { clicked, allReady: true };
    });
    await step('room-start', async () => {
      const clicked = await clickText('/开始游戏/');
      const started = await gWait((m) => m.t === 'room:state' && m.state.phase === 'playing' && m.state.log.length > 0, 10000, 'started');
      await wait(900);
      return { clicked, phase: started.state.phase, logLen: started.state.log.length };
    });
    await step('room-guest-act', async () => {
      gSend({ t: 'room:act', text: '用【侦查】查看码头的木桩' });
      const st = await gWait((m) => m.t === 'room:state' && m.state.turn === 1, 15000, 'turn 1');
      await wait(800);
      await shot('15-room-play');
      const room = roomHost.hub.getRoom(roomHost.roomCode);
      const hostPid = room.members.find((m) => m.isHost).playerId;
      const guestPid = guestJoin.playerId;
      const lines = room.gameState && room.gameState.lines;
      if (!lines || lines[guestPid].turn !== 1 || lines[hostPid].turn !== 0) throw new Error('分线失败：宾客行动不应推进房主线回合');
      if (lines[hostPid].log.length !== 1) throw new Error('房主线日志不应出现宾客的行动/检定');
      const hostPlayers = await js(`document.querySelectorAll('.entry-player').length`);
      if (hostPlayers !== 0) throw new Error('房主页面出现了宾客的行动气泡');
      const evTypes = guest.queue.filter((m) => m.t === 'room:event').length;
      return { turn: st.state.turn, logLen: st.state.log.length, clues: st.state.cluesFound.length, hasCheck: st.state.log.some((e) => e.type === 'check'), moreEvents: evTypes, hostPlayers, hostTurn: lines[hostPid].turn };
    });
    await step('room-interlude', async () => {
      const room = roomHost.hub.getRoom(roomHost.roomCode);
      const hostPid = room.members.find((m) => m.isHost).playerId;
      const guestPid = guestJoin.playerId;
      // 房主通过 UI 提交行动（走到下一幕）→ 只有房主自己的线进入幕间待结算
      const typed = await js(`(function(){ const ta=document.querySelector('.composer-input'); if(!ta) return false; const setter=Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set; setter.call(ta,'坚持离开，前往下一幕'); ta.dispatchEvent(new Event('input',{bubbles:true})); return true; })()`);
      await wait(150);
      const sent = await js(`(function(){ const b=document.querySelector('.composer .send-btn'); if(!b||b.disabled) return false; b.click(); return true; })()`);
      if (!typed || !sent) throw new Error('房主 UI 发送行动失败');
      let hostModal = false;
      for (let i = 0; i < 60; i += 1) {
        await wait(150);
        hostModal = await js(`!!document.querySelector('.interlude-card')`);
        if (hostModal && roomHost.game.lineOf(hostPid).interlude && roomHost.game.lineOf(hostPid).interlude.status === 'pending') break;
      }
      if (!hostModal) throw new Error('房主线换幕后未出现幕间结算弹层');
      const guestLineBefore = JSON.parse(JSON.stringify(roomHost.game.lineOf(guestPid)));
      if (guestLineBefore.sceneIndex !== 0 || guestLineBefore.interlude !== null) throw new Error('房主换幕不应影响宾客的线');
      await wait(300);
      await shot('21-room-interlude');
      // 房主待结算期间，宾客仍可在自己的线正常行动（互不阻塞）
      gSend({ t: 'room:act', text: '我看看四周的动静' });
      const gSt = await gWait((m) => m.t === 'room:state' && m.state.turn === 2, 15000, 'guest turn 2 independent');
      if (gSt.state.sceneIndex !== 0 || gSt.state.interlude) throw new Error('宾客的线被房主幕间影响');
      const hostStillPending = await js(`!!document.querySelector('.interlude-card')`);
      // 房主结算自己的幕间 → 结果 → 继续 → 立即出现 2–4 条选项并可点击推进
      const hostClicked = await js(`(function(){ const b=document.querySelector('.interlude-card .btn.primary'); if(!b||b.disabled) return false; b.click(); return true; })()`);
      let resultShown = false;
      for (let i = 0; i < 60; i += 1) {
        await wait(150);
        resultShown = await js(`(function(){ const card=document.querySelector('.interlude-card'); if(!card) return false; return !!card.querySelector('.interlude-row') && /继续|查看结局/.test((card.querySelector('.btn.primary')||{}).textContent||''); })()`);
        if (resultShown) break;
      }
      if (!resultShown) throw new Error('房主幕间结算结果未显示');
      const doneStatus = roomHost.game.lineOf(hostPid).interlude && roomHost.game.lineOf(hostPid).interlude.status;
      const cont = await js(`(function(){ const b=document.querySelector('.interlude-card .btn.primary'); if(!b||b.disabled) return false; b.click(); return true; })()`);
      let optionsAfter = 0;
      for (let i = 0; i < 40; i += 1) {
        await wait(150);
        optionsAfter = await js(`document.querySelectorAll('.option-btn').length`);
        if (optionsAfter >= 2 && await js(`!document.querySelector('.interlude-card')`)) break;
      }
      if (optionsAfter < 2) throw new Error('联机幕间结算后没有立即恢复选项：' + optionsAfter);
      await shot('22-room-after-interlude');
      const hostTurnBefore = roomHost.game.lineOf(hostPid).turn;
      const clickedNext = await js(`(function(){ const b=document.querySelector('.option-btn'); if(!b||b.disabled) return false; b.click(); return true; })()`);
      for (let i = 0; i < 50; i += 1) {
        await wait(160);
        if (roomHost.game.lineOf(hostPid).turn > hostTurnBefore) break;
      }
      const hostTurnAfter = roomHost.game.lineOf(hostPid).turn;
      if (!clickedNext || !(hostTurnAfter > hostTurnBefore)) throw new Error('联机幕间后点击新选项没有推进下一轮');
      const guestAfter = JSON.parse(JSON.stringify(roomHost.game.lineOf(guestPid)));
      if (guestAfter.sceneIndex !== 0) throw new Error('房主的后续行动不应推进宾客的线');
      return {
        hostModal, guestUnaffected: true, guestTurn: gSt.state.turn, hostStillPending,
        hostClicked, resultShown, doneStatus, cont, optionsAfter, clickedNext,
        hostTurnBefore, hostTurnAfter, hasGrowth: roomHost.game.lineOf(hostPid).log.some((e) => e.type === 'growth'),
      };
    });
    await step('room-reconnect', async () => {
      const beforeSeq = roomHost.hub.getRoom(roomHost.roomCode).seq;
      const pid = guestJoin.playerId;
      const rt = guestJoin.resumeToken;
      guest.ws.close();
      await wait(600);
      await shot('16-room-offline');
      await gConnect();
      gSend({ t: 'room:join', code: roomHost.roomCode, name: '脚本玩家', playerId: pid, resumeToken: rt, lastSeq: beforeSeq });
      const joined = await gWait((m) => m.t === 'room:joined', 8000, 'rejoined');
      await wait(700);
      await shot('17-room-reconnected');
      if (joined.you.playerId !== pid) throw new Error('重连未回到原座位');
      if (joined.state.turn !== 2 || joined.state.sceneIndex !== 0) throw new Error('重连后未恢复自己的线状态');
      return { replayed: joined.events.length, sameSeat: joined.you.playerId === pid, online: joined.state.members.find((m) => m.playerId === pid).online, members: joined.state.members.length, guestTurn: joined.state.turn, guestScene: joined.state.sceneIndex };
    });
    await step('room-close', async () => {
      stopRoomHost();
      await wait(400);
      try { if (guest.ws) guest.ws.close(); } catch (_) { /* ignore */ }
      return { hosting: !!roomHost };
    });
  }

  results.ok = results.steps.every((s) => s.ok);
  fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(results, null, 2));
  console.log('[smoke] result:', JSON.stringify(results, null, 2));
}

/* --------------------------------- 启动 --------------------------------- */

async function start() {
  Menu.setApplicationMenu(null);
  app.setAppUserModelId('com.cocraft.desktop');

  const dir = dataDirPath();
  if (IS_SMOKE) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  }
  store = new Store(dir);
  store.load();

  // 站点封面有防盗链：为发往 cthulhuclub.com 的图片请求补上 Referer（仅图片，不带任何用户数据）
  try {
    session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['https://www.cthulhuclub.com/*'] }, (details, cb) => {
      details.requestHeaders['Referer'] = 'https://www.cthulhuclub.com/';
      cb({ requestHeaders: details.requestHeaders });
    });
  } catch (e) {
    console.warn('[webRequest] 注册失败:', e.message);
  }

  initUpdater();
  registerIpc();
  createWindow();
  if (!IS_SMOKE && app.isPackaged) {
    // 启动 3 秒后异步清理（不阻塞首屏；只清 updater 缓存与本应用前缀临时目录，不碰 data 用户数据）
    const ct = setTimeout(() => { try { cleanupAppResidueOnStartup(); } catch (_) { /* ignore */ } }, 3000);
    if (ct && typeof ct.unref === 'function') ct.unref();
  }

  if (IS_SMOKE) {
    mainWindow.webContents.once('did-finish-load', () => {
      runSmoke(mainWindow).then(() => app.quit()).catch((e) => { console.error('[smoke] fatal', e); app.quit(); });
    });
  }
}

if (!IS_SMOKE && !ALLOW_MULTI && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
  app.on('before-quit', () => {
    if (roomHost) { try { stopRoomHost(); } catch (_) { /* ignore */ } }
  });
  app.whenReady().then(start);
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}
