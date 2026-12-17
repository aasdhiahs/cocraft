'use strict';
/**
 * 联机共享协议（纯 CJS，不依赖 electron）：
 * 消息类型、字段校验、错误码、房间码、角色卡归一化、服务端视图投影（防剧透 / 分线隔离）。
 * 同时被 Electron 主进程、server/ 中继与 node:test 使用。
 */
const crypto = require('node:crypto');

const LIMITS = {
  chat: 500,
  act: 2000,
  name: 12,
  character: 64 * 1024,
  msgBytes: 16 * 1024,
  maxPlayers: 8,
  replay: 300,
  graceMs: 60 * 1000,
  offlineDropMs: 30 * 60 * 1000,
  agentGraceNoticeMs: 2500,
};

const ERR = {
  ROOM_NOT_FOUND: '房间不存在或已解散',
  ROOM_FULL: '房间人数已满（最多 8 人）',
  ROOM_CLOSED: '房间已关闭',
  ROOM_STARTED: '游戏已经开始',
  BAD_CODE: '房间码不正确',
  BAD_MESSAGE: '消息格式不正确',
  TOO_LARGE: '消息内容过长',
  NOT_HOST: '只有房主可以执行此操作',
  NOT_READY: '还有玩家未准备或缺少角色卡',
  NEED_CHARACTER: '请先选择角色卡',
  RATE_LIMITED: '尝试次数过多，请稍后再试',
  HOST_UNREACHABLE: '房主暂时离线，请稍候',
  ALREADY_STARTED: '游戏已经开始',
  BAD_STATE: '当前状态不允许该操作',
};

function errText(code) {
  return ERR[code] || '操作失败';
}

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const numOr = (v, d) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : d);

/** 清除控制字符（保留换行）、裁剪长度 */
function sanitizeText(input, max) {
  const s = String(input == null ? '' : input)
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
  return max ? s.slice(0, max) : s;
}

/** 昵称：单行、去控制字符、最多 12 字 */
function sanitizeName(input) {
  const s = sanitizeText(String(input == null ? '' : input).replace(/[\r\n\t]+/g, ' '), 60)
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(s).slice(0, LIMITS.name).join('') || '调查员';
}

function isRoomCode(code) {
  return /^\d{6}$/.test(String(code == null ? '' : code));
}

function genRoomCode(randInt) {
  const r = typeof randInt === 'function' ? randInt : crypto.randomInt;
  return String(r(100000, 1000000));
}

function genToken(bytes = 24) {
  return crypto.randomBytes(bytes).toString('hex');
}

function genId(prefix, bytes = 4) {
  return `${prefix}_${crypto.randomBytes(bytes).toString('hex')}`;
}

function byteSize(obj) {
  try {
    return Buffer.byteLength(typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8');
  } catch (_) {
    return Infinity;
  }
}

function clone(o) {
  return o == null ? o : JSON.parse(JSON.stringify(o));
}

/* ------------------------- 角色卡归一化（服务端） ------------------------- */

function normalizeRoomCharacter(src) {
  if (!src || typeof src !== 'object' || Array.isArray(src)) return null;
  const attrs = {};
  for (const k of ['STR', 'DEX', 'INT', 'CON', 'APP', 'POW', 'SIZ', 'EDU']) attrs[k] = clamp(numOr(src[k], 50), 5, 99);
  const hpMax = Math.max(1, Math.floor((attrs.CON + attrs.SIZ) / 10));
  const mpMax = Math.max(1, Math.floor(attrs.POW / 5));
  const ch = {
    id: String(src.id || '').slice(0, 48),
    name: sanitizeText(src.name, 30).replace(/\n/g, ' ') || '无名调查员',
    age: clamp(numOr(src.age, 28), 10, 120),
    gender: sanitizeText(src.gender, 10).replace(/\n/g, ' '),
    occupation: sanitizeText(src.occupation || '调查员', 30).replace(/\n/g, ' ') || '调查员',
    birthplace: sanitizeText(src.birthplace, 30).replace(/\n/g, ' '),
    ...attrs,
    luck: clamp(numOr(src.luck, 50), 0, 99),
    mythos: clamp(numOr(src.mythos, 0), 0, 99),
    hpMax,
    mpMax,
    hp: clamp(numOr(src.hp, hpMax), 0, hpMax),
    mp: clamp(numOr(src.mp, mpMax), 0, mpMax),
    san: clamp(numOr(src.san, attrs.POW), 0, 99),
    sanMax: 99,
    statuses: (Array.isArray(src.statuses) ? src.statuses : []).slice(0, 12).map((s) => sanitizeText(s, 24).replace(/\n/g, ' ')).filter(Boolean),
    skills: (Array.isArray(src.skills) ? src.skills : [])
      .filter((s) => s && String(s.name || '').trim() !== '')
      .slice(0, 80)
      .map((s) => ({ name: sanitizeText(s.name, 30).replace(/\n/g, ' '), value: clamp(numOr(s.value, 0), 0, 999) })),
    weapons: (Array.isArray(src.weapons) ? src.weapons : []).slice(0, 12).map((w) => ({
      name: sanitizeText((w && w.name) || '', 30).replace(/\n/g, ' '),
      damage: sanitizeText((w && w.damage) || '', 20).replace(/\n/g, ' '),
      note: sanitizeText((w && w.note) || '', 60).replace(/\n/g, ' '),
    })),
    items: (Array.isArray(src.items) ? src.items : []).slice(0, 30).map((x) => sanitizeText(x, 40).replace(/\n/g, ' ')).filter(Boolean),
    background: sanitizeText(src.background, 2000),
    notes: sanitizeText(src.notes, 2000),
  };
  if (byteSize(ch) > LIMITS.character) return null;
  return ch;
}

/* --------------------------- 服务端视图投影（防剧透） --------------------------- */

const SECRET_KEY_RE = /^(synopsis|secrets?|endings|world|rawtext|rawtextall|truth|hosttoken|resumetoken|apikeyenc)$/i;

function deepStrip(value, depth = 0) {
  if (depth > 12) return undefined;
  if (Array.isArray(value)) {
    const arr = [];
    for (const item of value) {
      const v = deepStrip(item, depth + 1);
      if (v !== undefined) arr.push(v);
    }
    return arr;
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_KEY_RE.test(k)) continue;
      const pv = deepStrip(v, depth + 1);
      if (pv !== undefined) out[k] = pv;
    }
    return out;
  }
  return value;
}

const TOKEN_KEY_RE = /^(hosttoken|resumetoken|apikeyenc)$/i;

function stripTokens(value, depth = 0) {
  if (depth > 12) return undefined;
  if (Array.isArray(value)) {
    const arr = [];
    for (const item of value) {
      const v = stripTokens(item, depth + 1);
      if (v !== undefined) arr.push(v);
    }
    return arr;
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (TOKEN_KEY_RE.test(k)) continue;
      const pv = stripTokens(v, depth + 1);
      if (pv !== undefined) out[k] = pv;
    }
    return out;
  }
  return value;
}

/** 房主视图：只去掉 token 等敏感字段（仅用于管理端内部；联机广播前仍按查看者裁剪） */
function hostView(full) {
  if (!full) return null;
  return stripTokens(full);
}

/** 宾客/单线公开幕间进度（不含任何玩家 ticks / 结果） */
function guestInterludePublic(il) {
  if (!il || typeof il !== 'object') return null;
  const pending = Array.isArray(il.pending) ? il.pending.map(String) : [];
  const settled = Array.isArray(il.settled) ? il.settled.map(String) : [];
  const bp = il.byPlayer && typeof il.byPlayer === 'object' ? il.byPlayer : {};
  const ids = Array.from(new Set([...pending, ...settled, ...Object.keys(bp)]));
  return {
    id: il.id || '',
    sceneIndex: numOr(il.sceneIndex, 0),
    sceneName: String(il.sceneName || ''),
    nextSceneIndex: il.nextSceneIndex == null ? null : numOr(il.nextSceneIndex, 0),
    nextSceneName: String(il.nextSceneName || ''),
    final: !!il.final,
    status: il.status || 'pending',
    pending,
    settled,
    total: ids.length,
  };
}

/** 单线完整视图投影：白名单 + 物理删除秘密 / 未发现线索 / 结局 / 大字段 */
function guestView(full) {
  if (!full) return null;
  const visible = new Set(Array.isArray(full.cluesFound) ? full.cluesFound : []);
  const src = deepStrip(full);
  const out = {};
  for (const key of ['phase', 'mode', 'sceneIndex', 'sceneName', 'scenesTotal', 'turn', 'cluesFound', 'cluesTotal', 'sceneCluesTotal', 'handouts', 'log', 'suggestions', 'finished', 'tokenUsage', 'thinking', 'actorName', 'startedAt', 'nextSceneIndex']) {
    if (src[key] !== undefined) out[key] = src[key];
  }
  // 幕间的各人 ticks/result 由 buildSnapshot 单独注入 interlude.my
  if (src.interlude) out.interlude = guestInterludePublic(src.interlude);
  if (src.scenario && typeof src.scenario === 'object') {
    const sc = src.scenario;
    out.scenario = {
      id: sc.id,
      title: sc.title,
      meta: sc.meta ? { ...sc.meta } : {},
      intro: sc.intro || '',
      scenes: Array.isArray(sc.scenes) ? sc.scenes.map((s) => ({ name: (s && s.name) || '' })) : [],
      npcs: Array.isArray(sc.npcs) ? sc.npcs.map((n) => ({ id: n.id, name: n.name, role: n.role || 'NPC', description: n.description || '' })) : [],
    };
  }
  // 只保留已发现线索的完整文本；未发现的丢弃
  out.clues = (Array.isArray(src.clues) ? src.clues : [])
    .filter((c) => c && visible.has(c.id))
    .map((c) => ({ id: c.id, name: c.name || '', skill: c.skill || '', text: c.text || '', sceneName: c.sceneName || '' }));
  return out;
}

/** 发送给本人的完整角色展示字段（含属性/技能/物品；仅本人可见） */
function fullCharacterView(ch) {
  if (!ch) return null;
  return {
    id: ch.id || '',
    name: ch.name || '调查员',
    occupation: ch.occupation || '调查员',
    age: numOr(ch.age, 28),
    gender: ch.gender || '',
    birthplace: ch.birthplace || '',
    STR: numOr(ch.STR, 50),
    DEX: numOr(ch.DEX, 50),
    INT: numOr(ch.INT, 50),
    CON: numOr(ch.CON, 50),
    APP: numOr(ch.APP, 50),
    POW: numOr(ch.POW, 50),
    SIZ: numOr(ch.SIZ, 50),
    EDU: numOr(ch.EDU, 50),
    luck: numOr(ch.luck, 50),
    mythos: numOr(ch.mythos, 0),
    hp: numOr(ch.hp, 0),
    hpMax: numOr(ch.hpMax, 1),
    san: numOr(ch.san, 0),
    sanMax: numOr(ch.sanMax, 99),
    mp: numOr(ch.mp, 0),
    mpMax: numOr(ch.mpMax, 1),
    statuses: Array.isArray(ch.statuses) ? ch.statuses.slice(0, 12) : [],
    skills: Array.isArray(ch.skills) ? ch.skills : [],
    weapons: Array.isArray(ch.weapons) ? ch.weapons.slice(0, 12) : [],
    items: Array.isArray(ch.items) ? ch.items.slice(0, 30) : [],
    background: ch.background || '',
    notes: ch.notes || '',
  };
}

/**
 * 成员摘要：
 * - 本人：完整角色卡展示字段（属性、技能、物品、背景…）
 * - 他人 / 房主：只保留公开摘要（姓名/职业/HP/SAN/MP 条与状态），绝不下发技能表、属性和物品
 */
function memberSummary(room, m, viewerPlayerId) {
  const live = room.gameState && room.gameState.characters && room.gameState.characters[m.playerId];
  const ch = live || m.character || null;
  let character = null;
  if (ch) {
    if (m.playerId === viewerPlayerId) {
      character = fullCharacterView(ch);
    } else {
      character = {
        name: ch.name || '调查员',
        occupation: ch.occupation || '调查员',
        hp: numOr(ch.hp, 0),
        hpMax: numOr(ch.hpMax, 1),
        san: numOr(ch.san, 0),
        mp: numOr(ch.mp, 0),
        mpMax: numOr(ch.mpMax, 1),
        statuses: Array.isArray(ch.statuses) ? ch.statuses.slice(0, 12) : [],
      };
    }
  }
  return {
    playerId: m.playerId,
    name: m.name,
    isHost: !!m.isHost,
    ready: !!m.ready,
    online: m.online !== false,
    isGM: !!m.isGM,
    character,
  };
}

function emptyLineSnapshot() {
  return {
    sceneIndex: 0, sceneName: '', scenesTotal: 0, turn: 0, cluesFound: [], clues: [], cluesTotal: 0, sceneCluesTotal: 0,
    handouts: [], log: [], suggestions: [], finished: false, interlude: null, tokenUsage: null, thinking: null, actorName: '',
  };
}

/**
 * 房间快照（按查看者投影）：
 * - 每位玩家只看到自己的 Line（log/线索/场景/选项/检定/幕间/结束态），他人的线不出现在快照中；
 * - 人类守密人模式的房主（GM）看到当前「视角对象」的线 + 各线轻量摘要 gm.lines；
 * - 兼容旧 gameState（没有 lines 映射时按单线处理）。
 */
function buildSnapshot(room, viewerPlayerId) {
  const viewer = room.members.find((m) => m.playerId === viewerPlayerId) || null;
  const isGM = !!(viewer && viewer.isGM && viewer.isHost);
  const full = room.gameState || {};
  const lines = full.lines && typeof full.lines === 'object' ? full.lines : null;
  let selectedId = '';
  let raw = null;
  if (lines) {
    if (isGM) {
      const want = room.gmView && room.gmView[viewerPlayerId];
      if (want && lines[want]) selectedId = want;
      else if (lines[viewerPlayerId]) selectedId = viewerPlayerId;
      else selectedId = Object.keys(lines)[0] || '';
      raw = selectedId ? lines[selectedId] : null;
    } else {
      selectedId = viewerPlayerId;
      raw = lines[viewerPlayerId] || null;
    }
  } else {
    raw = full;
  }
  const base = raw ? (guestView(raw) || {}) : emptyLineSnapshot();
  const srcLine = raw || {};

  // 幕间：公开进度 + 仅本人的 ticks / 结果（GM 不拿他人结果；AI 房主同样只拿自己的）
  let interlude = null;
  const il = srcLine.interlude;
  if (il && (il.status === 'pending' || il.status === 'done')) {
    interlude = guestInterludePublic(il);
    if (!isGM) {
      const mine = il.byPlayer && il.byPlayer[viewerPlayerId] ? il.byPlayer[viewerPlayerId] : null;
      interlude.my = mine
        ? {
            ticks: Array.isArray(mine.skills) ? mine.skills.map((x) => ({ name: x.name, value: numOr(x.value, 0) })) : [],
            result: mine.result ? clone(mine.result) : null,
          }
        : { ticks: [], result: null };
    }
  }
  // 只有 pending 幕间压制选项；done 只保留结果弹层，选项必须正常下发（修复结算后无选项）
  const suggestions = il && il.status === 'pending' ? [] : (Array.isArray(srcLine.suggestions) ? srcLine.suggestions.slice(0, 4) : []);

  const sc = room.scenario || {};
  const scenario = {
    id: String(sc.id || (base.scenario && base.scenario.id) || ''),
    title: String(sc.title || (base.scenario && base.scenario.title) || '跑团房间'),
    meta: sc.meta && typeof sc.meta === 'object' ? clone(sc.meta) : {},
    intro: String(sc.intro || ''),
    scenes: (sc.scenes || []).map((s) => ({ name: (s && s.name) || '' })),
    npcs: (sc.npcs || []).map((n) => ({ id: n.id, name: n.name, role: n.role || 'NPC', description: n.description || '' })),
  };

  const hostMember = room.members.find((m) => m.isHost);
  const out = {
    roomCode: room.code,
    hostName: hostMember ? hostMember.name : '',
    phase: room.phase,
    mode: room.mode,
    options: room.options || {},
    relay: !!room.relay,
    scenario,
    members: room.members.map((m) => memberSummary(room, m, viewerPlayerId)),
    you: viewerPlayerId,
    turn: numOr(base.turn, 0),
    sceneIndex: numOr(base.sceneIndex, 0),
    sceneName: base.sceneName || '',
    scenesTotal: numOr(base.scenesTotal, scenario.scenes.length),
    cluesFound: Array.isArray(base.cluesFound) ? base.cluesFound : [],
    clues: Array.isArray(base.clues) ? base.clues : [],
    handouts: Array.isArray(base.handouts) ? base.handouts : [],
    log: Array.isArray(base.log) ? base.log : [],
    suggestions,
    interlude,
    finished: !!base.finished,
    tokenUsage: base.tokenUsage || null,
    thinking: base.thinking || null,
    seq: room.seq,
  };
  if (isGM) {
    out.gm = {
      selectedPlayerId: selectedId,
      lines: Object.keys(lines || {}).map((pid) => {
        const ln = lines[pid] || {};
        const mem = room.members.find((m) => m.playerId === pid);
        return {
          playerId: pid,
          name: (mem && mem.name) || ln.name || '调查员',
          characterName: (ln.character && ln.character.name) || '',
          sceneIndex: numOr(ln.sceneIndex, 0),
          sceneName: ln.sceneName || ((sc.scenes || [])[numOr(ln.sceneIndex, 0)] || {}).name || '',
          finished: !!ln.finished,
          pendingInterlude: !!(ln.interlude && ln.interlude.status === 'pending'),
          online: !mem || mem.online !== false,
        };
      }),
    };
  }
  return out;
}

module.exports = {
  LIMITS,
  ERR,
  errText,
  sanitizeText,
  sanitizeName,
  isRoomCode,
  genRoomCode,
  genToken,
  genId,
  byteSize,
  clone,
  normalizeRoomCharacter,
  deepStrip,
  hostView,
  guestView,
  guestInterludePublic,
  fullCharacterView,
  memberSummary,
  buildSnapshot,
};
