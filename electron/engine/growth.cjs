'use strict';
/**
 * 幕间成长（M3）：纯规则模块，无 electron / 网络依赖。
 * - collectTicks：从日志中采集「本幕技能检定成功」的技能标记（同一角色同一技能只记一次）
 * - restRecovery：幕间休整恢复 HP(+1d3) / SAN(+1d3 上限 99-神话) / MP 回满；HP<=0 不自动恢复
 * - applySkillImprovements：CoC 成长检定（复用 coc.improvementCheck：d100>技能值或>95 → +1d10，上限 99）
 * - createInterlude / settleInterlude：待结算数据的创建与结算（完整前后值只进 summary / 本人结果；
 *   growth 日志条目与 meta 只含公开增量，不写技能绝对值，避免向其他玩家泄露角色卡数值）
 * 所有随机数走 dice/coc，可注入 rng 供测试。
 */
const crypto = require('node:crypto');
const dice = require('./dice.cjs');
const coc = require('./coc.cjs');

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clone = (o) => (o == null ? o : JSON.parse(JSON.stringify(o)));

function uid(prefix) {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

function soloPid(session) {
  return session && session.playerId ? String(session.playerId) : 'solo';
}

/** 列出本次会话的参战角色（单人：虚拟一人；联机：participants 中有角色的成员） */
function participantsOf(session) {
  if (Array.isArray(session.participants) && session.participants.length) {
    return session.participants
      .filter((p) => p && p.character)
      .map((p) => ({ playerId: String(p.playerId), name: String(p.name || p.character.name || '调查员'), character: p.character }));
  }
  if (session.character) {
    return [{ playerId: soloPid(session), name: String(session.character.name || '调查员'), character: session.character }];
  }
  return [];
}

function matchTickActor(session, people, meta) {
  if (!meta) return null;
  if (meta.actorPlayerId) {
    const hit = people.find((p) => p.playerId === String(meta.actorPlayerId));
    if (hit) return hit;
  }
  const actorName = meta.actorName != null ? String(meta.actorName).trim() : '';
  if (actorName) {
    const byName = people.find((p) => p.name === actorName)
      || people.find((p) => p.character && p.character.name === actorName);
    if (byName) return byName;
    const partial = people.find((p) => (p.name && p.name.includes(actorName)) || (p.character && String(p.character.name || '').includes(actorName)));
    if (partial) return partial;
  }
  if (people.length === 1) return people[0];
  return null;
}

/**
 * 采集幕间成长标记。
 * @param {object} session 会话（含 log / character / participants）
 * @param {number} fromLogIndex 从该索引开始统计（上次结算后）
 * @param {Array} [logOverride] 指定要扫描的日志（RoomGame 的 this.log 与 session.log 不是同一数组）
 * @returns {Array<{playerId,name,characterName,skills:Array<{name,value}>}>}
 */
function collectTicks(session, fromLogIndex = 0, logOverride) {
  const log = Array.isArray(logOverride) ? logOverride : (Array.isArray(session.log) ? session.log : []);
  const people = participantsOf(session);
  const map = new Map();
  for (const p of people) {
    map.set(p.playerId, {
      playerId: p.playerId,
      name: p.name,
      characterName: p.character.name || p.name,
      skillSet: new Set(),
    });
  }
  const start = Math.max(0, Number(fromLogIndex) || 0);
  for (const e of log.slice(start)) {
    if (!e || e.type !== 'check' || !e.meta) continue;
    const meta = e.meta;
    if (meta.kind !== 'skill' || meta.passed !== true) continue;
    const skill = String(meta.skill || '').trim();
    if (!skill) continue;
    const hit = matchTickActor(session, people, meta);
    if (!hit) continue;
    const rec = map.get(hit.playerId);
    if (rec) rec.skillSet.add(skill);
  }
  return Array.from(map.values()).map((rec) => {
    const p = people.find((x) => x.playerId === rec.playerId);
    const skills = Array.from(rec.skillSet).map((name) => ({
      name,
      value: coc.skillValueOf(p.character, name).value,
    }));
    return { playerId: rec.playerId, name: rec.name, characterName: rec.characterName, skills };
  });
}

/** 幕间休整（房规）：HP +1d3；SAN +1d3；MP 回满。HP<=0 不自动恢复 */
function restRecovery(character, rng) {
  const ch = character;
  const hpMax = Math.max(1, Math.round(num(ch.hpMax, coc.derive(ch).hpMax)));
  const mpMax = Math.max(1, Math.round(num(ch.mpMax, coc.derive(ch).mpMax)));
  const hpBefore = clamp(Math.round(num(ch.hp, 0)), 0, hpMax);
  let hpAfter = hpBefore;
  let blocked = false;
  if (hpBefore <= 0) {
    blocked = true;
  } else {
    const gain = dice.roll('1d3', rng).total;
    hpAfter = Math.min(hpMax, hpBefore + gain);
  }
  ch.hp = hpAfter;

  const sanBefore = clamp(Math.round(num(ch.san, 0)), 0, 99);
  const sanCap = Math.max(0, Math.min(99, 99 - Math.max(0, Math.round(num(ch.mythos, 0)))));
  const sanRoll = dice.roll('1d3', rng).total;
  let sanAfter = Math.min(sanCap, sanBefore + sanRoll);
  if (sanAfter < sanBefore) sanAfter = sanBefore;
  ch.san = sanAfter;

  const mpBefore = Math.round(num(ch.mp, 0));
  ch.mp = mpMax;

  return {
    hp: { before: hpBefore, gain: hpAfter - hpBefore, after: hpAfter, blocked },
    san: { before: sanBefore, gain: sanAfter - sanBefore, after: sanAfter },
    mp: { before: mpBefore, gain: mpMax - mpBefore, after: mpMax },
  };
}

/** 对勾选的技能逐个做成长检定，并把结果写回角色技能表（缺失则补入条目） */
function applySkillImprovements(character, skillNames, rng) {
  const ch = character;
  if (!Array.isArray(ch.skills)) ch.skills = [];
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(skillNames) ? skillNames : []) {
    const name = String(raw || '').trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const current = coc.skillValueOf(ch, name).value;
    const r = coc.improvementCheck(current, undefined, rng);
    const hit = ch.skills.find((s) => s && String(s.name || '').trim() === name);
    const to = clamp(Math.round(r.to), 0, 99);
    if (hit) hit.value = to;
    else ch.skills.push({ name, value: to });
    const gained = to > current;
    out.push({ name, from: current, roll: r.roll, improved: !!r.improved && gained, gain: to - current, to });
  }
  return out;
}

/** 创建待结算幕间，并挂到 session.interlude（由调用方决定何时广播/写日志） */
function createInterlude(session, scenario, opts = {}) {
  const scenes = (scenario && scenario.scenes) || [];
  const completed = clamp(Math.round(num(opts.completedSceneIndex, Math.max(0, (session.sceneIndex || 0)))), 0, Math.max(0, scenes.length - 1));
  const scene = scenes[completed] || {};
  const nextIndex = opts.nextSceneIndex == null ? null : Math.round(num(opts.nextSceneIndex, completed + 1));
  const next = nextIndex != null ? scenes[nextIndex] : null;
  const logFrom = Math.max(0, Math.round(num(opts.logFrom, 0)));
  const ticks = collectTicks(session, logFrom, opts.logEntries);
  const byPlayer = {};
  for (const t of ticks) {
    byPlayer[t.playerId] = {
      name: t.name,
      characterName: t.characterName,
      skills: t.skills,
      result: null,
    };
  }
  const interlude = {
    id: uid('il'),
    sceneIndex: completed,
    sceneName: scene.name || `第 ${completed + 1} 幕`,
    nextSceneIndex: nextIndex,
    nextSceneName: next ? (next.name || '') : '',
    final: !!opts.final,
    status: 'pending',
    createdAt: Date.now(),
    logMark: logFrom,
    pending: Object.keys(byPlayer),
    settled: [],
    byPlayer,
  };
  session.interlude = interlude;
  return interlude;
}

function publicSkillLine(skills) {
  if (!skills || !skills.length) return '本幕没有成功使用过的技能';
  return skills.map((s) => `${s.name}${s.improved ? `成长 +${s.gain}` : '未成长'}`).join('、');
}

function recoveryPublicLine(rec) {
  if (!rec) return '';
  const hp = rec.hp.blocked ? 'HP 未恢复（重伤）' : `HP +${rec.hp.gain}`;
  return `休整：${hp}、SAN +${rec.san.gain}、MP 回满`;
}

/**
 * 结算幕间（单机一次性结算 pending 内全部角色；联机用 actorPlayerId 只结算该玩家）。
 * 只修改角色与会话 interlude 的 result/pending/settled，不写日志、不广播；返回 entries/summary。
 */
function settleInterlude(session, opts = {}) {
  const il = session && session.interlude;
  if (!il || il.status !== 'pending') throw new Error('当前没有待结算的幕间');
  const mode = opts.mode === 'skip' ? 'skip' : 'roll';
  const rng = opts.rng;
  const people = participantsOf(session);
  let targets;
  if (opts.actorPlayerId != null) {
    const pid = String(opts.actorPlayerId);
    if (!il.byPlayer || !il.byPlayer[pid]) throw new Error('你不是本局调查员');
    if (!il.pending.includes(pid)) throw new Error('你已经结算过本次幕间');
    targets = [pid];
  } else {
    targets = Array.isArray(il.pending) ? il.pending.slice() : [];
  }
  if (!targets.length) throw new Error('本次幕间没有待结算的调查员');

  const fullResults = [];
  for (const pid of targets) {
    const entry = il.byPlayer[pid];
    const person = people.find((p) => p.playerId === pid);
    if (!entry || !person) throw new Error('找不到该调查员的角色数据');
    const ch = person.character;
    const skills = mode === 'roll' ? applySkillImprovements(ch, entry.skills.map((s) => s.name), rng) : [];
    const recovery = restRecovery(ch, rng);
    const result = {
      playerId: pid,
      name: entry.name,
      characterName: entry.characterName,
      skipped: mode === 'skip',
      skills,
      recovery,
    };
    entry.result = result;
    il.pending = il.pending.filter((x) => x !== pid);
    if (!il.settled.includes(pid)) il.settled.push(pid);
    fullResults.push(result);
  }

  const lines = [];
  lines.push(`【幕间成长】${il.final ? `终幕《${il.sceneName}》落幕` : `第 ${il.sceneIndex + 1} 幕《${il.sceneName}》落幕`}`);
  const publicPlayers = [];
  for (const r of fullResults) {
    const label = r.name && r.characterName && r.name !== r.characterName ? `${r.characterName}（${r.name}）` : (r.characterName || r.name);
    const skillSeg = r.skipped ? '跳过成长检定' : publicSkillLine(r.skills);
    lines.push(`${label}：${skillSeg}；${recoveryPublicLine(r.recovery)}`);
    publicPlayers.push({
      playerId: r.playerId,
      name: r.name,
      characterName: r.characterName,
      skipped: r.skipped,
      skills: (r.skills || []).map((s) => ({ name: s.name, improved: s.improved, gain: s.gain })),
      hpGain: r.recovery.hp.gain,
      hpBlocked: r.recovery.hp.blocked,
      sanGain: r.recovery.san.gain,
      mpRestored: true,
    });
  }
  const text = lines.join('\n');
  const meta = {
    interludeId: il.id,
    sceneIndex: il.sceneIndex,
    sceneName: il.sceneName,
    final: !!il.final,
    mode,
    players: publicPlayers,
  };
  const entry = { id: 'e_' + crypto.randomBytes(4).toString('hex'), t: Date.now(), type: 'growth', text, meta };
  const summary = {
    interludeId: il.id,
    sceneIndex: il.sceneIndex,
    sceneName: il.sceneName,
    final: !!il.final,
    mode,
    players: clone(fullResults),
    pending: il.pending.slice(),
    settled: il.settled.slice(),
  };
  return { entries: [entry], summary, results: fullResults, done: il.pending.length === 0 };
}

/** 给结果弹层用：把完整结果转成纯文本列表（单机/联机通用，方便调试与导出） */
function describeResult(result) {
  if (!result) return [];
  const out = [];
  if (result.skipped) out.push('已跳过成长检定');
  else if (!result.skills || !result.skills.length) out.push('本幕没有成功使用过的技能');
  else {
    for (const s of result.skills) {
      out.push(`${s.name}：d100=${s.roll}（原 ${s.from}）→ ${s.improved ? `成长 +${s.gain}（${s.from} → ${s.to}）` : '未成长'}`);
    }
  }
  const rec = result.recovery;
  if (rec) {
    out.push(`HP：${rec.hp.blocked ? `${rec.hp.before}（重伤，需先接受治疗）` : `${rec.hp.before} → ${rec.hp.after}（+${rec.hp.gain}）`}`);
    out.push(`SAN：${rec.san.before} → ${rec.san.after}（+${rec.san.gain}）`);
    out.push(`MP：${rec.mp.before} → ${rec.mp.after}（回满）`);
  }
  return out;
}

module.exports = {
  collectTicks,
  participantsOf,
  restRecovery,
  applySkillImprovements,
  createInterlude,
  settleInterlude,
  describeResult,
  publicSkillLine,
  recoveryPublicLine,
};
