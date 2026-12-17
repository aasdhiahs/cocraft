'use strict';
/**
 * 多人房间的权威游戏状态机（只在房主端运行）：
 * 多角色 session + 调 gm.cjs / fallback.cjs 处理行动，产出与现有 entry 兼容的事件负载。
 * 不直接接触传输层：由主进程把 entries 转成房间事件并广播。
 */
const crypto = require('node:crypto');
const dice = require('../engine/dice.cjs');
const coc = require('../engine/coc.cjs');
const fallback = require('../engine/fallback.cjs');
const gm = require('./gm.cjs');
const growth = require('../engine/growth.cjs');
const P = require('../../shared/protocol.cjs');

const clone = P.clone;

function normalizeScenario(src) {
  const sc = clone(src);
  sc.scenes = (sc.scenes || []).map((s, i) => ({
    ...s,
    id: s.id || `s${i + 1}`,
    clues: (s.clues || []).map((c, j) => ({ ...c, id: c.id || `s${i + 1}c${j + 1}` })),
  }));
  return sc;
}

function cleanSuggestions(list) {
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

function clueView(scenario, clue, sceneName) {
  return { id: clue.id, name: clue.name || '线索', skill: clue.skill || '侦查', text: clue.text || '', sceneName: sceneName || '' };
}

class RoomGame {
  constructor({ scenario, mode = 'ai', settings = {}, apiKey = '', hasKey = false }) {
    this.mode = mode === 'human' ? 'human' : 'ai';
    this.scenario = normalizeScenario(scenario);
    this.settings = settings;
    this.apiKey = apiKey;
    this.hasKey = !!hasKey;
    this.session = null;
    this.phase = 'lobby';
    this.thinking = null;
    this.log = [];
    this.startedAt = 0;
    this._queue = Promise.resolve();
  }

  participants() {
    return this.session ? this.session.participants : [];
  }

  findParticipant(playerId) {
    return this.participants().find((p) => p.playerId === playerId) || null;
  }

  /* -------------------------------- 开局 -------------------------------- */

  start(people) {
    const list = (Array.isArray(people) ? people : []).filter((p) => !p.isGM && p.character);
    if (!list.length) throw new Error('没有可开局的调查员');
    const participants = list.map((p) => ({
      playerId: p.playerId,
      name: p.name,
      role: p.isHost ? 'host' : 'player',
      isHost: !!p.isHost,
      isGM: false,
      ready: true,
      online: p.online !== false,
      character: P.normalizeRoomCharacter(p.character) || clone(p.character),
    }));
    const sc = this.scenario;
    const session = {
      id: 'room_' + crypto.randomBytes(4).toString('hex'),
      mode: this.mode,
      title: sc.title,
      scenarioId: sc.id,
      scenario: sc,
      participants,
      character: participants[0].character,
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
      tokenUsage: { prompt: 0, completion: 0 },
    };
    this.session = session;
    this.log = [];
    this.startedAt = Date.now();
    this.phase = 'playing';
    const entries = fallback.enterScene(session, sc, 0, { first: true, characters: participants.map((p) => p.character) });
    session.suggestions = cleanSuggestions(fallback.suggestionsFor(session, sc));
    this._appendLog(entries);
    return { entries, suggestions: session.suggestions, finished: false };
  }

  _appendLog(entries) {
    for (const e of entries) {
      if (e.type === 'player') continue; // 玩家行动由调用方以 action 事件单独计入日志
      this.log.push(e);
    }
  }

  /* -------------------------------- 行动 -------------------------------- */

  handleAction(playerId, text) {
    const run = () => this._handleAction(playerId, text);
    const p = this._queue.then(run, run);
    this._queue = p.catch(() => {});
    return p;
  }

  async _handleAction(playerId, text) {
    const s = this.session;
    if (!s) throw new Error('游戏尚未开始');
    const actor = this.findParticipant(playerId);
    if (!actor) throw new Error('你不是本局的调查员');
    const input = P.sanitizeText(String(text == null ? '' : text), P.LIMITS.act).trim();
    if (!input) throw new Error('请输入行动描述');
    if (s.finished) {
      const entries = [fallback.newEntry('system', '本局已经结束。')];
      return { entries, suggestions: [], finished: true };
    }
    if (s.interlude && s.interlude.status === 'pending') {
      return { entries: [fallback.newEntry('system', '请先完成幕间成长结算，再继续行动。')], suggestions: [], finished: false };
    }
    if (s.interlude && s.interlude.status === 'done') s.interlude = null;
    if (this.thinking) this.thinking = null;

    const prevSceneIndex = s.sceneIndex;
    const prevFinished = !!s.finished;
    const actorEntry = fallback.newEntry('player', input, { playerId, name: actor.name });
    this.log.push(actorEntry);
    s.actorPlayerId = playerId;
    s.actorName = actor.name;
    s.actorCharacter = actor.character;
    s.character = actor.character;
    s.turn += 1;
    const entries = [actorEntry];
    let suggestions = s.suggestions || [];
    let aiError = '';

    if (this.mode === 'human') {
      // 人类守密人模式：玩家行动只入日志，等待守密人叙述/裁定
      return { entries, suggestions: s.finished ? [] : suggestions, finished: s.finished, actionEntry: actorEntry };
    }

    const canAI = !!(this.settings.useAI && this.hasKey && this.apiKey);
    let out = [];
    if (canAI) {
      try {
        const r = await gm.actWithLLM({ session: s, scenario: s.scenario, text: input, settings: this.settings, apiKey: this.apiKey });
        out = r.entries;
        suggestions = r.suggestions;
      } catch (e) {
        aiError = (e && e.message) || String(e);
        console.warn('[room][AI GM] 失败，降级为模板守秘：', aiError);
      }
    }
    if (aiError || !canAI) {
      const r = fallback.act(s, s.scenario, input, { character: actor.character });
      out = r.entries;
      suggestions = r.suggestions;
      if (aiError) out.unshift(fallback.newEntry('system', `AI 守密人暂时无法响应（${aiError.slice(0, 140)}），本轮已由本地模板守秘接手。`));
    }
    entries.push(...out);
    s.log.push(...out);
    this._appendLog(out);

    // 幕间成长：进入下一幕或达成结局时开启待结算幕间
    const advanced = s.sceneIndex > prevSceneIndex;
    const finishedNow = !prevFinished && s.finished;
    if (advanced || finishedNow) {
      growth.createInterlude(s, this.scenario, {
        completedSceneIndex: prevSceneIndex,
        nextSceneIndex: finishedNow ? null : s.sceneIndex,
        final: finishedNow,
        logFrom: Number(s.interludeLogMark) || 0,
        logEntries: this.log,
      });
      const mark = fallback.newEntry('system', '—— 幕间 · 成长结算 ——', { interlude: true });
      entries.push(mark);
      s.log.push(mark);
      this._appendLog([mark]);
    }

    const pending = !!(s.interlude && s.interlude.status === 'pending');
    const cleaned = cleanSuggestions(suggestions);
    s.suggestions = pending || s.finished ? [] : (cleaned.length ? cleaned : cleanSuggestions(fallback.suggestionsFor(s, s.scenario)));
    return { entries, suggestions: s.suggestions, finished: s.finished, actionEntry: actorEntry };
  }

  /* -------------------------------- 掷骰 -------------------------------- */

  handleDice(playerId, expr, reason, name) {
    const s = this.session;
    const p = this.findParticipant(playerId);
    const who = name || (p && p.name) || '调查员';
    const rawExpr = P.sanitizeText(expr || '1d100', 40).replace(/\n/g, ' ') || '1d100';
    let r;
    try {
      r = dice.roll(rawExpr);
    } catch (e) {
      throw new Error('骰子表达式不合法：' + (e.message || rawExpr));
    }
    const note = reason ? `（${P.sanitizeText(reason, 80).replace(/\n/g, ' ')}）` : '';
    const entry = fallback.newEntry('dice', `【掷骰】${who}${note}：${dice.formatRoll(r)}`, { kind: 'dice', playerId, name: who, expr: rawExpr, total: r.total });
    if (s) this._appendLog([entry]);
    return { entries: [entry], suggestions: s && !s.finished ? s.suggestions || [] : [], finished: !!(s && s.finished) };
  }

  /* ------------------------------ 人类守密人 ------------------------------ */

  handleGmAction(playerId, msg = {}) {
    const s = this.session;
    if (!s) throw new Error('游戏尚未开始');
    const kind = String(msg.kind || 'narrate');
    if (s.interlude && s.interlude.status === 'pending' && kind !== 'rewind') {
      throw new Error('请先完成幕间成长结算');
    }
    if (s.interlude && s.interlude.status === 'done' && kind !== 'rewind') s.interlude = null;
    const prevSceneIndex = s.sceneIndex;
    const prevFinished = !!s.finished;
    let entries = [];
    if (kind === 'narrate' || kind === 'npc') {
      const text = P.sanitizeText(msg.text, 2000);
      if (!text) throw new Error('请输入旁白内容');
      entries = [fallback.newEntry('gm', text, { gm: true })];
    } else if (kind === 'check') {
      const target = this.findParticipant(msg.playerId) || this.participants().find((p) => p.name === msg.playerId);
      if (!target) throw new Error('找不到该调查员');
      const skill = String(msg.skill || '侦查').trim();
      const difficulty = ['regular', 'hard', 'extreme'].includes(msg.difficulty) ? msg.difficulty : 'regular';
      const r = coc.check(target.character, { skill, difficulty });
      entries = [fallback.newEntry('check', `【${target.name}】${r.text}`, {
        kind: 'skill', actorName: target.name, actorPlayerId: target.playerId, passed: r.passed, level: r.level, levelLabel: r.levelLabel,
        skill: r.skill, roll: r.roll, skillValue: r.skillValue, difficulty: r.difficulty, difficultyLabel: r.difficultyLabel,
      })];
    } else if (kind === 'san') {
      const target = this.findParticipant(msg.playerId) || this.participants().find((p) => p.name === msg.playerId);
      if (!target) throw new Error('找不到该调查员');
      const r = coc.sanCheck(target.character, { successLoss: msg.successLoss == null ? '1' : String(msg.successLoss), failLoss: msg.failLoss == null ? '1d6' : String(msg.failLoss) });
      target.character.san = r.sanAfter;
      entries = [fallback.newEntry('check', `【${target.name}】${r.text}`, {
        kind: 'san', actorName: target.name, actorPlayerId: target.playerId, passed: r.success, roll: r.roll, sanBefore: r.sanBefore, sanAfter: r.sanAfter, loss: r.loss, level: r.success ? 'regular' : 'fail',
      })];
      if (r.bout) fallback.addStatus(target.character, '理智冲击（需智力检定）');
    } else if (kind === 'clue') {
      const key = String(msg.clueId || msg.name || '').trim();
      const scene = s.scenario.scenes[s.sceneIndex];
      const all = s.scenario.scenes.flatMap((x) => (x.clues || []).map((c) => ({ c, sceneName: x.name })));
      const hit = all.find((x) => x.c.id === key || x.c.name === key || (key && x.c.name && x.c.name.includes(key)));
      if (!hit) throw new Error('未找到该线索');
      if (s.cluesFound.includes(hit.c.id)) throw new Error('该线索已经发现过了');
      s.cluesFound.push(hit.c.id);
      entries = [fallback.newEntry('clue', hit.c.text, { clueId: hit.c.id, name: hit.c.name, skill: hit.c.skill })];
      if (fallback.allCluesFound(s, scene)) entries.push(fallback.newEntry('system', '本幕的线索已经收集齐全。'));
    } else if (kind === 'advance') {
      const next = s.scenario.scenes[s.sceneIndex + 1];
      if (!next) throw new Error('已经是最后一幕');
      s.sceneIndex += 1;
      entries = fallback.enterScene(s, s.scenario, s.sceneIndex, { characters: this.participants().map((p) => p.character) });
      s.suggestions = cleanSuggestions(fallback.suggestionsFor(s, s.scenario));
      entries.push(fallback.newEntry('system', `进入下一幕：${next.name}`));
    } else if (kind === 'rewind') {
      if (s.sceneIndex <= 0) throw new Error('已经是第一幕');
      s.sceneIndex -= 1;
      s.interlude = null;
      const sc = s.scenario.scenes[s.sceneIndex];
      s.suggestions = cleanSuggestions(fallback.suggestionsFor(s, s.scenario));
      entries = [fallback.newEntry('system', `守密人将故事回退到：${sc.name}`)];
    } else if (kind === 'effect') {
      const target = this.findParticipant(msg.playerId) || this.participants().find((p) => p.name === msg.playerId);
      if (!target) throw new Error('找不到该调查员');
      const ch = target.character;
      const parts = [];
      if (Number.isFinite(Number(msg.hp)) && msg.hp !== '' && msg.hp != null) { const before = ch.hp; ch.hp = coc.clamp(ch.hp + Math.round(Number(msg.hp)), 0, ch.hpMax); parts.push(`HP ${before}→${ch.hp}`); }
      if (Number.isFinite(Number(msg.san)) && msg.san !== '' && msg.san != null) { const before = ch.san; ch.san = coc.clamp(ch.san + Math.round(Number(msg.san)), 0, 99); parts.push(`SAN ${before}→${ch.san}`); }
      if (Number.isFinite(Number(msg.mp)) && msg.mp !== '' && msg.mp != null) { const before = ch.mp; ch.mp = coc.clamp(ch.mp + Math.round(Number(msg.mp)), 0, ch.mpMax); parts.push(`MP ${before}→${ch.mp}`); }
      if (msg.status) { fallback.addStatus(ch, P.sanitizeText(msg.status, 24).replace(/\n/g, ' ')); parts.push(`状态 +${P.sanitizeText(msg.status, 24)}`); }
      if (msg.removeStatus) { ch.statuses = (ch.statuses || []).filter((x) => x !== msg.removeStatus); parts.push(`状态 -${P.sanitizeText(msg.removeStatus, 24)}`); }
      if (!parts.length) throw new Error('没有需要调整的数值');
      entries = [fallback.newEntry('system', `守密人调整了 ${target.name} 的状态：${parts.join('，')}`, { sheet: true, playerId: target.playerId })];
    } else if (kind === 'handout') {
      const h = { id: 'h_' + crypto.randomBytes(3).toString('hex'), title: P.sanitizeText(msg.title || '手头物件', 40).replace(/\n/g, ' ') || '手头物件', content: P.sanitizeText(msg.content || '', 1500) };
      if (!h.content) throw new Error('请输入物件内容');
      s.handouts = s.handouts || [];
      s.handouts.push(h);
      entries = [fallback.newEntry('item', `${h.title}\n${h.content}`, { title: h.title })];
    } else if (kind === 'finish') {
      s.finished = true;
      const text = P.sanitizeText(msg.text || '', 3000);
      if (text) entries.push(fallback.newEntry('gm', text, { ending: true }));
      entries.push(fallback.newEntry('system', '—— 剧本结束 ——'));
      s.suggestions = [];
    } else {
      throw new Error('未知的守密人操作：' + kind);
    }
    this._appendLog(entries);
    // 推进/结局触发幕间（回退不触发）
    const advanced = s.sceneIndex > prevSceneIndex;
    const finishedNow = !prevFinished && s.finished;
    if (kind !== 'rewind' && (advanced || finishedNow)) {
      growth.createInterlude(s, this.scenario, {
        completedSceneIndex: prevSceneIndex,
        nextSceneIndex: finishedNow ? null : s.sceneIndex,
        final: finishedNow,
        logFrom: Number(s.interludeLogMark) || 0,
        logEntries: this.log,
      });
      const mark = fallback.newEntry('system', '—— 幕间 · 成长结算 ——', { interlude: true });
      entries.push(mark);
      this._appendLog([mark]);
    }
    const pending = !!(s.interlude && s.interlude.status === 'pending');
    s.suggestions = pending || s.finished ? [] : cleanSuggestions(s.suggestions);
    return { entries, suggestions: s.suggestions, finished: s.finished };
  }

  /* ------------------------------ 幕间成长结算 ------------------------------ */

  handleInterlude(playerId, mode, opts = {}) {
    const s = this.session;
    if (!s) throw new Error('游戏尚未开始');
    const il = s.interlude;
    if (!il || il.status !== 'pending') throw new Error('当前没有待结算的幕间');
    const pid = String(playerId || '');
    const actor = this.findParticipant(pid);
    if (!actor || !il.byPlayer || !il.byPlayer[pid]) throw new Error('你不是本局调查员');
    if (!il.pending.includes(pid)) throw new Error('你已经结算过本次幕间');
    const m = mode === 'skip' ? 'skip' : 'roll';
    const entries = [];
    const first = growth.settleInterlude(s, { mode: m, actorPlayerId: pid, rng: opts.rng });
    entries.push(...first.entries);

    // 其余只剩离线成员时，由房主端自动按成长检定代结算，避免卡住房间
    const offlineIds = new Set(Array.isArray(opts.offlineIds) ? opts.offlineIds.map(String) : []);
    if (s.interlude && s.interlude.pending.length && s.interlude.pending.every((x) => offlineIds.has(String(x)))) {
      for (const other of s.interlude.pending.slice()) {
        const r = growth.settleInterlude(s, { mode: 'roll', actorPlayerId: other, rng: opts.rng });
        entries.push(...r.entries);
      }
    }

    s.log.push(...entries);
    this._appendLog(entries);
    const done = s.interlude && s.interlude.pending.length === 0;
    if (done) {
      s.interludeLogMark = this.log.length;
      s.interlude.status = 'done';
      // 保留 done 状态让最后结算的玩家也能看到本轮结果；下一次行动/守密人操作时清除
      s.suggestions = [];
    } else {
      s.suggestions = [];
    }
    return {
      entries,
      suggestions: s.suggestions,
      summary: first.summary,
      done: !!done,
      pending: done ? [] : (s.interlude ? s.interlude.pending.slice() : []),
      settled: (il.settled || []).slice(),
      finished: !!s.finished,
    };
  }

  /* -------------------------------- 导出 -------------------------------- */

  exportMarkdown() {
    const s = this.session;
    const lines = [];
    const title = this.scenario.title || '跑团记录';
    lines.push(`# 跑团记录：《${title}》`);
    lines.push('');
    if (s) {
      lines.push(`- 调查员：${s.participants.map((p) => `${p.name}（${p.character.name}）`).join('、')}`);
      lines.push(`- 时间：${new Date(this.startedAt || Date.now()).toLocaleString('zh-CN')}`);
      lines.push(`- 结局：${s.finished ? '已结束' : '进行中'}｜回合数：${s.turn}｜发现线索：${s.cluesFound.length}`);
    }
    lines.push('');
    lines.push('---');
    lines.push('');
    for (const e of this.log) {
      if (e.type === 'player') lines.push(`**${(e.meta && e.meta.name) || '调查员'}**：${e.text}`);
      else if (e.type === 'gm') lines.push(e.text);
      else if (e.type === 'check' || e.type === 'dice') lines.push(`> ${e.text}`);
      else if (e.type === 'clue') lines.push(`> 【线索】${e.meta && e.meta.name ? e.meta.name + '：' : ''}${e.text}`);
      else if (e.type === 'item') lines.push(`> 【手头物件】${String(e.text).replace(/\n/g, ' / ')}`);
      else if (e.type === 'growth') lines.push(`> ${String(e.text).replace(/\n/g, '\n> ')}`);
      else lines.push(`*${e.text}*`);
      lines.push('');
    }
    return lines.join('\n');
  }

  /* ------------------------------ 对外状态 ------------------------------ */

  publicState() {
    const s = this.session;
    const sc = this.scenario;
    const scenario = {
      id: sc.id,
      title: sc.title,
      meta: sc.meta || {},
      scenes: (sc.scenes || []).map((x) => ({ name: x.name })),
      npcs: (sc.npcs || []).map((n) => ({ id: n.id, name: n.name, role: n.role || 'NPC', description: n.description || '' })),
    };
    if (!s) {
      return {
        phase: this.phase, mode: this.mode, scenario, sceneIndex: 0, sceneName: '', scenesTotal: (sc.scenes || []).length,
        turn: 0, cluesFound: [], clues: [], handouts: [], log: this.log, suggestions: [], interlude: null, finished: false,
        cluesTotal: (sc.scenes || []).reduce((n, x) => n + ((x.clues || []).length), 0), sceneCluesTotal: 0,
        tokenUsage: null, thinking: null, characters: {},
      };
    }
    const scene = s.scenario.scenes[s.sceneIndex] || null;
    const clues = [];
    for (const id of s.cluesFound) {
      for (const x of s.scenario.scenes) {
        const c = (x.clues || []).find((k) => k.id === id);
        if (c) { clues.push(clueView(s.scenario, c, x.name)); break; }
      }
    }
    const characters = {};
    for (const p of s.participants) characters[p.playerId] = p.character;
    return {
      phase: s.finished ? 'ended' : 'playing',
      mode: this.mode,
      scenario,
      sceneIndex: s.sceneIndex,
      sceneName: scene ? scene.name : '',
      scenesTotal: s.scenario.scenes.length,
      turn: s.turn,
      cluesFound: [...s.cluesFound],
      clues,
      cluesTotal: s.scenario.scenes.reduce((n, x) => n + ((x.clues || []).length), 0),
      sceneCluesTotal: scene ? (scene.clues || []).length : 0,
      handouts: s.handouts || [],
      log: this.log,
      suggestions: s.finished || s.interlude ? [] : (s.suggestions || []),
      interlude: s.interlude || null,
      finished: !!s.finished,
      tokenUsage: s.tokenUsage || null,
      thinking: this.thinking,
      characters,
    };
  }
}

module.exports = { RoomGame, normalizeScenario };
