'use strict';
/** 对局（游戏存档）生命周期：创建、行动、回退（时光机）、列表、导出 */
const crypto = require('node:crypto');
const coc = require('../engine/coc.cjs');
const fallback = require('../engine/fallback.cjs');
const gm = require('./gm.cjs');
const growth = require('../engine/growth.cjs');

const uid = (p) => `${p}_${crypto.randomBytes(4).toString('hex')}`;
const clone = (o) => JSON.parse(JSON.stringify(o));

function findGame(store, id) {
  const g = store.data.games.find((x) => x.id === id);
  if (!g) throw new Error('找不到该存档（可能已被删除）');
  // 旧存档字段兜底与建议补齐（不改变既有核心字段）
  if (!('interlude' in g)) g.interlude = null;
  if (!Number.isFinite(Number(g.interludeLogMark))) g.interludeLogMark = 0;
  if (!g.finished && !(g.interlude && g.interlude.status === 'pending') && (!Array.isArray(g.suggestions) || !g.suggestions.length)) {
    g.suggestions = nextOptions(g, g.scenario);
  }
  return g;
}

/** 规范化选项列表：字符串、去重、去空白、最多 4 条 */
function cleanOptions(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (typeof raw !== 'string') continue;
    const t = raw.replace(/\s+/g, ' ').trim();
    if (!t || t.length > 80 || out.includes(t)) continue;
    out.push(t);
    if (out.length >= 4) break;
  }
  return out;
}

/** 进行中未结束的会话：保证 2–4 条可点击的下一步选项；只有已结束或幕间待结算才为空 */
function nextOptions(session, scenario, preferred) {
  if (!session || session.finished) return [];
  if (session.interlude && session.interlude.status === 'pending') return [];
  let list = cleanOptions(preferred);
  if (list.length < 2) list = cleanOptions(fallback.suggestionsFor(session, scenario));
  if (list.length < 2) list = ['环顾四周，留意周围的动静', '停下来整理一下目前的线索'];
  return list.slice(0, 4);
}

function createGame(store, { scenarioId, characterId }) {
  const scenarioSrc = store.data.scenarios.find((s) => s.id === scenarioId) || store.data.scenarios.find((s) => s.builtin) || store.data.scenarios[0];
  const charSrc = store.data.characters.find((c) => c.id === characterId) || store.data.characters.find((c) => c.builtin) || store.data.characters[0];
  if (!scenarioSrc) throw new Error('没有可用的剧本，请先在剧本库导入或自建剧本');
  if (!charSrc) throw new Error('没有可用的角色卡，请先创建调查员');
  const sc = clone(scenarioSrc);
  sc.scenes = (sc.scenes || []).map((s, i) => ({ ...s, id: s.id || `s${i + 1}`, clues: (s.clues || []).map((c, j) => ({ ...c, id: c.id || `s${i + 1}c${j + 1}` })) }));
  if (!sc.scenes.length) throw new Error('这个剧本还没有任何场景，请先在剧本工坊补充');

  const ch = clone(charSrc);
  const d = coc.derive(ch);
  ch.hpMax = d.hpMax;
  ch.mpMax = d.mpMax;
  ch.hp = Number.isFinite(Number(ch.hp)) ? coc.clamp(Math.round(Number(ch.hp)), 0, d.hpMax) : d.hpMax;
  ch.mp = Number.isFinite(Number(ch.mp)) ? coc.clamp(Math.round(Number(ch.mp)), 0, d.mpMax) : d.mpMax;
  ch.san = Number.isFinite(Number(ch.san)) ? coc.clamp(Math.round(Number(ch.san)), 0, 99) : d.sanStart;
  ch.statuses = [];
  ch.skills = Array.isArray(ch.skills) && ch.skills.length ? ch.skills : coc.defaultSkills(ch);

  const session = {
    id: uid('game'),
    mode: 'solo',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    title: sc.title,
    scenarioId: sc.id,
    scenario: sc,
    characterId: ch.id,
    character: ch,
    sceneIndex: 0,
    visited: [],
    cluesFound: [],
    handouts: [],
    log: [],
    suggestions: [],
    interlude: null,
    interludeLogMark: 0,
    turn: 0,
    finished: false,
    snapshots: [],
    tokenUsage: { prompt: 0, completion: 0 },
  };

  session.log.push(...fallback.enterScene(session, sc, 0, { first: true }));
  session.suggestions = nextOptions(session, sc);
  store.data.games.unshift(session);
  if (store.data.games.length > 30) store.data.games.length = 30;
  store.save();
  return session;
}

function pushSnapshot(session) {
  const last = session.snapshots[session.snapshots.length - 1];
  if (last && last.turn === session.turn) return;
  session.snapshots.push({
    turn: session.turn,
    label: `第 ${session.turn + 1} 轮行动之前`,
    state: {
      sceneIndex: session.sceneIndex,
      cluesFound: [...session.cluesFound],
      character: clone(session.character),
      finished: session.finished,
      logLength: session.log.length,
      suggestions: [...(session.suggestions || [])],
      interlude: clone(session.interlude),
      interludeLogMark: Number(session.interludeLogMark) || 0,
    },
  });
  if (session.snapshots.length > 40) session.snapshots.splice(0, session.snapshots.length - 40);
}

/**
 * 提交一次玩家行动。ctx: {apiKey, hasKey}
 * AI 已配置且启用时走 LLM 守密人；否则（或失败时降级）走本地模板守秘。
 */
async function act(store, { gameId, text, apiKey, hasKey }) {
  const session = findGame(store, gameId);
  const input = String(text == null ? '' : text).replace(/\r/g, '').trim();
  if (!input) throw new Error('请输入行动描述');
  if (input.length > 2000) throw new Error('单次行动描述请控制在 2000 字以内');
  if (session.finished) {
    // 已结束仍给一条可见系统反馈（不推进回合，不破坏结局）
    const done = fallback.newEntry('system', '本局已经结束。可以回到首页开始新的一局，或读取之前的存档。');
    session.log.push(done);
    store.save();
    return session;
  }
  if (session.interlude && session.interlude.status === 'pending') throw new Error('请先完成幕间成长结算');
  if (session.interlude && session.interlude.status === 'done') session.interlude = null;

  const prevSceneIndex = session.sceneIndex;
  const prevFinished = !!session.finished;
  pushSnapshot(session);
  session.log.push(fallback.newEntry('player', input));
  session.turn += 1;

  let entries = [];
  let suggestions = [];
  let aiError = '';
  const settings = store.data.settings;
  const canAI = !!(settings.useAI && hasKey && apiKey);

  if (canAI) {
    try {
      const r = await gm.actWithLLM({ session, scenario: session.scenario, text: input, settings, apiKey });
      entries = r.entries;
      suggestions = r.suggestions;
    } catch (e) {
      aiError = (e && e.message) || String(e);
      console.warn('[AI GM] 失败，降级为模板守秘：', aiError);
    }
  }
  if (aiError || !canAI) {
    const r = fallback.act(session, session.scenario, input);
    entries = r.entries;
    suggestions = r.suggestions;
    if (aiError) {
      entries.unshift(fallback.newEntry('system', `AI 守密人暂时无法响应（${aiError.slice(0, 140)}），本轮已由本地模板守秘接手。`));
    }
  }

  // 防御：空响应/被吞正文时也必须给出可见反馈
  if (!Array.isArray(entries) || entries.length === 0) {
    entries = [fallback.newEntry('system', '守密人本轮没有生成叙事，请重试。')];
  }
  session.log.push(...entries);

  // 幕间成长：进入下一幕或达成结局时开启待结算幕间（不阻断换幕/结局本身）
  const advanced = session.sceneIndex > prevSceneIndex;
  const finishedNow = !prevFinished && session.finished;
  if ((advanced || finishedNow) && !(session.interlude && session.interlude.status === 'pending')) {
    growth.createInterlude(session, session.scenario, {
      completedSceneIndex: prevSceneIndex,
      nextSceneIndex: finishedNow ? null : session.sceneIndex,
      final: finishedNow,
      logFrom: Number(session.interludeLogMark) || 0,
      logEntries: session.log,
    });
    session.log.push(fallback.newEntry('system', '—— 幕间 · 成长结算 ——', { interlude: true }));
  }

  session.suggestions = nextOptions(session, session.scenario, suggestions);
  session.updatedAt = Date.now();
  store.save();
  return session;
}

/** 结算幕间（单机）：退掉 pending 门禁、写日志、可选写回角色卡、重算选项 */
function settleInterlude(store, { gameId, mode, saveToSheet } = {}) {
  const session = findGame(store, gameId);
  const il = session.interlude;
  if (!il || il.status !== 'pending') throw new Error('当前没有待结算的幕间');
  const m = mode === 'skip' ? 'skip' : 'roll';
  const r = growth.settleInterlude(session, { mode: m });
  session.log.push(...r.entries);
  session.interludeLogMark = session.log.length;
  session.interlude = null;
  if (m === 'roll' && saveToSheet !== false) {
    const card = (store.data.characters || []).find((c) => c.id === session.characterId);
    if (card && session.character) {
      card.skills = clone(session.character.skills);
      card.hp = session.character.hp;
      card.san = session.character.san;
      card.mp = session.character.mp;
    }
  }
  session.suggestions = nextOptions(session, session.scenario);
  session.updatedAt = Date.now();
  store.save();
  return { session, summary: r.summary, suggestions: [...session.suggestions] };
}

/** 回退到上一次行动之前（时光机） */
function rewind(store, gameId) {
  const session = findGame(store, gameId);
  const snap = session.snapshots.pop();
  if (!snap) return { ok: false, session, message: '已经是本局最初的状态，无法继续回退' };
  session.sceneIndex = snap.state.sceneIndex;
  session.cluesFound = [...snap.state.cluesFound];
  session.character = clone(snap.state.character);
  session.finished = snap.state.finished;
  session.interlude = snap.state.interlude ? clone(snap.state.interlude) : null;
  session.interludeLogMark = Number.isFinite(Number(snap.state.interludeLogMark)) ? Number(snap.state.interludeLogMark) : 0;
  session.log = session.log.slice(0, snap.state.logLength);
  session.turn = snap.turn;
  session.suggestions = nextOptions(session, session.scenario, snap.state.suggestions && snap.state.suggestions.length ? snap.state.suggestions : null);
  session.updatedAt = Date.now();
  store.save();
  return { ok: true, session, message: `已回退到${snap.label}` };
}

function deleteGame(store, gameId) {
  const i = store.data.games.findIndex((g) => g.id === gameId);
  if (i >= 0) {
    store.data.games.splice(i, 1);
    store.save();
    return true;
  }
  return false;
}

function listGames(store) {
  return store.data.games
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((g) => ({
      id: g.id,
      title: g.title,
      characterName: g.character && g.character.name,
      updatedAt: g.updatedAt,
      finished: !!g.finished,
      turn: g.turn,
      sceneIndex: g.sceneIndex,
      scenesTotal: (g.scenario && g.scenario.scenes && g.scenario.scenes.length) || 0,
      cluesFound: (g.cluesFound || []).length,
      cluesTotal: g.scenario ? g.scenario.scenes.reduce((n, s) => n + (s.clues || []).length, 0) : 0,
    }));
}

function exportMarkdown(session) {
  const lines = [];
  lines.push(`# 跑团记录：《${session.title}》`);
  lines.push('');
  lines.push(`- 调查员：${session.character.name}（${session.character.occupation || '调查员'}）`);
  lines.push(`- 时间：${new Date(session.createdAt).toLocaleString('zh-CN')}`);
  lines.push(`- 结局：${session.finished ? '已结束' : '进行中'}｜回合数：${session.turn}｜发现线索：${session.cluesFound.length}`);
  lines.push('');
  lines.push('---');
  lines.push('');
  for (const e of session.log) {
    if (e.type === 'player') lines.push(`**调查员**：${e.text}`);
    else if (e.type === 'gm') lines.push(e.text);
    else if (e.type === 'check') lines.push(`> ${e.text}`);
    else if (e.type === 'clue') lines.push(`> 【线索】${e.meta && e.meta.name ? e.meta.name + '：' : ''}${e.text}`);
    else if (e.type === 'item') lines.push(`> 【手头物件】${e.text.replace(/\n/g, ' / ')}`);
    else if (e.type === 'growth') lines.push(`> ${String(e.text).replace(/\n/g, '\n> ')}`);
    else lines.push(`*${e.text}*`);
    lines.push('');
  }
  return lines.join('\n');
}

module.exports = { createGame, act, rewind, deleteGame, listGames, exportMarkdown, findGame, settleInterlude, cleanOptions, nextOptions };
