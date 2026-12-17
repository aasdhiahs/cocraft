'use strict';
/**
 * 联机共享协议（纯 CJS，不依赖 electron）：
 * 消息类型、字段校验、错误码、房间码、角色卡归一化、服务端视图投影（防剧透）。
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

/** 房主视图：只去掉 token 等敏感字段，保留完整真相/秘密（仅限房主自己的客户端） */
function hostView(full) {
  if (!full) return null;
  return stripTokens(full);
}

/** 宾客视图：白名单 + 物理删除秘密 / 未发现线索 / 结局 / 大字段 */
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

function guestView(full) {
  if (!full) return null;
  const visible = new Set(Array.isArray(full.cluesFound) ? full.cluesFound : []);
  const src = deepStrip(full);
  const out = {};
  for (const key of ['phase', 'mode', 'sceneIndex', 'sceneName', 'scenesTotal', 'turn', 'cluesFound', 'cluesTotal', 'sceneCluesTotal', 'handouts', 'log', 'suggestions', 'finished', 'tokenUsage', 'thinking', 'actorName', 'startedAt']) {
    if (src[key] !== undefined) out[key] = src[key];
  }
  // 幕间只下发公开进度；各人 ticks / result 由 buildSnapshot 单独注入 interlude.my
  if (src.interlude) out.interlude = guestInterludePublic(src.interlude);
  if (src.scenario && typeof src.scenario === 'object') {
    const sc = src.scenario;
    out.scenario = {
      id: sc.id,
      title: sc.title,
      meta: sc.meta ? { ...sc.meta } : {},
      scenes: Array.isArray(sc.scenes) ? sc.scenes.map((s) => ({ name: (s && s.name) || '' })) : [],
      npcs: Array.isArray(sc.npcs) ? sc.npcs.map((n) => ({ id: n.id, name: n.name, role: n.role || 'NPC', description: n.description || '' })) : [],
    };
  }
  // 只保留已发现线索的完整文本；未发现的丢弃（避免任何文本泄露）
  out.clues = (Array.isArray(src.clues) ? src.clues : [])
    .filter((c) => c && visible.has(c.id))
    .map((c) => ({ id: c.id, name: c.name || '', skill: c.skill || '', text: c.text || '', sceneName: c.sceneName || '' }));
  return out;
}

/** 成员角色摘要：skills 仅本人或 GM/房主可见 */
function memberSummary(room, m, viewerPlayerId, viewerIsHost) {
  const live = room.gameState && room.gameState.characters && room.gameState.characters[m.playerId];
  const ch = live || m.character || null;
  let character = null;
  if (ch) {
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
    if (m.playerId === viewerPlayerId || viewerIsHost) {
      if (Array.isArray(ch.skills)) character.skills = ch.skills;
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

function buildSnapshot(room, viewerPlayerId) {
  const viewer = room.members.find((m) => m.playerId === viewerPlayerId) || null;
  const isHost = !!(viewer && viewer.isHost);
  const full = room.gameState || {};
  const rawIl = room.gameState && room.gameState.interlude && (room.gameState.interlude.status === 'pending' || room.gameState.interlude.status === 'done') ? room.gameState.interlude : null;
  const g = isHost ? (hostView(full) || {}) : (guestView(full) || {});
  const baseScenario = room.scenario || {};
  const scenario = g.scenario || {
    id: baseScenario.id,
    title: baseScenario.title,
    meta: baseScenario.meta || {},
    scenes: (baseScenario.scenes || []).map((s) => ({ name: s.name || '' })),
    npcs: (baseScenario.npcs || []).map((n) => ({ id: n.id, name: n.name, role: n.role || 'NPC', description: n.description || '' })),
  };
  const hostMember = room.members.find((m) => m.isHost);
  let interlude = null;
  if (rawIl) {
    if (isHost) {
      interlude = hostView(rawIl);
    } else {
      interlude = guestInterludePublic(rawIl);
      const mine = rawIl.byPlayer && rawIl.byPlayer[viewerPlayerId] ? rawIl.byPlayer[viewerPlayerId] : null;
      interlude.my = mine
        ? {
            ticks: Array.isArray(mine.skills) ? mine.skills.map((x) => ({ name: x.name, value: numOr(x.value, 0) })) : [],
            result: mine.result ? clone(mine.result) : null,
          }
        : { ticks: [], result: null };
    }
  }
  return {
    roomCode: room.code,
    hostName: hostMember ? hostMember.name : '',
    phase: room.phase,
    mode: room.mode,
    options: room.options || {},
    relay: !!room.relay,
    scenario,
    members: room.members.map((m) => memberSummary(room, m, viewerPlayerId, isHost)),
    you: viewerPlayerId,
    turn: numOr(g.turn, 0),
    sceneIndex: numOr(g.sceneIndex, 0),
    sceneName: g.sceneName || '',
    scenesTotal: numOr(g.scenesTotal, (scenario.scenes || []).length),
    cluesFound: Array.isArray(g.cluesFound) ? g.cluesFound : [],
    clues: Array.isArray(g.clues) ? g.clues : [],
    handouts: Array.isArray(g.handouts) ? g.handouts : [],
    log: Array.isArray(g.log) ? g.log : [],
    suggestions: rawIl ? [] : (Array.isArray(g.suggestions) ? g.suggestions : []),
    interlude,
    finished: !!g.finished,
    tokenUsage: g.tokenUsage || null,
    thinking: g.thinking || null,
    seq: room.seq,
  };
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
  memberSummary,
  buildSnapshot,
};
