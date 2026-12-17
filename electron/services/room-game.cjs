'use strict';
/**
 * 多人房间的权威游戏状态机（只在房主端运行）：
 * v0.5 分线架构：每名玩家拥有独立的 Line（场景/日志/线索/选项/检定/幕间/成长/结束态）。
 * - AI 守密人每线只带该玩家自己的角色与日志（单角色会话，互不串线）；
 * - 人类守密人对指定玩家的线操作，可发「发给全体」公共旁白；
 * - 不直接接触传输层：由主进程把 entries 按收件人转成房间事件并广播。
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

function publicScenarioSummary(sc) {
  return {
    id: sc.id,
    title: sc.title,
    meta: sc.meta || {},
    intro: sc.intro || '',
    scenes: (sc.scenes || []).map((x) => ({ name: x.name })),
    npcs: (sc.npcs || []).map((n) => ({ id: n.id, name: n.name, role: n.role || 'NPC', description: n.description || '' })),
  };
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
    this.startedAt = 0;
    this._queues = {};
  }

  participants() {
    return this.session ? this.session.participants : [];
  }

  findParticipant(playerId) {
    return this.participants().find((p) => p.playerId === playerId) || null;
  }

  lineOf(playerId) {
    if (!this.session || !this.session.lines) return null;
    return this.session.lines[String(playerId)] || null;
  }

  firstLine() {
    if (!this.session || !this.session.lines) return null;
    const k = Object.keys(this.session.lines)[0];
    return k ? this.session.lines[k] : null;
  }

  /* ------------------------------ 选项兜底 ------------------------------ */

  nextOptions(line, preferred) {
    if (!line || line.finished) return [];
    if (line.interlude && line.interlude.status === 'pending') return [];
    let list = cleanSuggestions(preferred);
    if (list.length < 2) list = cleanSuggestions(fallback.suggestionsFor(line, this.scenario));
    if (list.length < 2) list = ['环顾四周，留意周围的动静', '停下来整理一下目前的线索'];
    return list.slice(0, 4);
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
    const now = Date.now();
    const session = {
      id: 'room_' + crypto.randomBytes(4).toString('hex'),
      mode: this.mode,
      title: sc.title,
      scenarioId: sc.id,
      scenario: sc,
      participants,
      lines: {},
      createdAt: now,
    };
    for (const p of participants) {
      session.lines[p.playerId] = {
        playerId: p.playerId,
        name: p.name,
        role: p.role,
        character: p.character,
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
        startedAt: now,
        actorPlayerId: p.playerId,
        actorName: p.name,
        actorCharacter: p.character,
        thinking: null,
      };
    }
    this.session = session;
    this.startedAt = now;
    this.phase = 'playing';
    const byPlayer = {};
    for (const p of participants) {
      const line = session.lines[p.playerId];
      const entries = fallback.enterScene(line, sc, 0, { first: true, character: line.character });
      line.log.push(...entries);
      line.suggestions = this.nextOptions(line, null);
      byPlayer[p.playerId] = { entries: [...entries], suggestions: [...line.suggestions], finished: false };
    }
    const firstPid = participants[0].playerId;
    return {
      entries: byPlayer[firstPid].entries,
      suggestions: byPlayer[firstPid].suggestions,
      finished: false,
      byPlayer,
    };
  }

  /* -------------------------------- 行动 -------------------------------- */

  handleAction(playerId, text) {
    const key = this.lineOf(playerId) ? String(playerId) : '__none';
    const prev = this._queues[key] || Promise.resolve();
    const run = () => this._handleAction(playerId, text);
    const p = prev.then(run, run);
    this._queues[key] = p.catch(() => {});
    return p;
  }

  _reject(line, text) {
    const entry = fallback.newEntry('system', text);
    if (line) line.log.push(entry);
    return {
      entries: [entry],
      suggestions: line ? this.nextOptions(line, line.suggestions) : [],
      finished: !!(line && line.finished),
    };
  }

  async _handleAction(playerId, text) {
    const s = this.session;
    if (!s) throw new Error('游戏尚未开始');
    const actor = this.findParticipant(playerId);
    if (!actor) throw new Error('你不是本局的调查员');
    const line = this.lineOf(playerId);
    if (!line) throw new Error('找不到你的剧情线');
    const input = P.sanitizeText(String(text == null ? '' : text), P.LIMITS.act).trim();
    if (!input) return this._reject(line, '请输入行动描述');
    if (line.finished) return this._reject(line, '本局已经结束。可以回到首页开始新的一局，或等待房主结束房间。');
    if (line.interlude && line.interlude.status === 'pending') {
      return this._reject(line, '请先完成幕间成长结算，再继续行动。');
    }
    if (line.interlude && line.interlude.status === 'done') line.interlude = null;
    line.thinking = null;

    const prevSceneIndex = line.sceneIndex;
    const prevFinished = !!line.finished;
    const actorEntry = fallback.newEntry('player', input, { playerId, name: actor.name });
    line.log.push(actorEntry);
    line.actorPlayerId = playerId;
    line.actorName = actor.name;
    line.actorCharacter = actor.character;
    line.turn += 1;
    const entries = [actorEntry];
    let suggestions = line.suggestions || [];
    let aiError = '';

    if (this.mode === 'human') {
      // 人类守密人模式：玩家行动只入自己的线，等待守密人叙述/裁定
      line.suggestions = this.nextOptions(line, line.suggestions);
      return { entries, suggestions: line.suggestions, finished: false, actionEntry: actorEntry };
    }

    const canAI = !!(this.settings.useAI && this.hasKey && this.apiKey);
    let out = [];
    if (canAI) {
      try {
        // 每线单角色会话：只传该玩家的 Line，不把其他玩家信息带进 prompt
        const r = await gm.actWithLLM({ session: line, scenario: s.scenario, text: input, settings: this.settings, apiKey: this.apiKey });
        out = Array.isArray(r.entries) ? r.entries : [];
        suggestions = r.suggestions;
      } catch (e) {
        aiError = (e && e.message) || String(e);
        console.warn('[room][AI GM] 失败，降级为模板守秘：', aiError);
      }
    }
    if (aiError || !canAI) {
      const r = fallback.act(line, s.scenario, input, { character: actor.character });
      out = Array.isArray(r.entries) ? r.entries : [];
      suggestions = r.suggestions;
      if (aiError) out.unshift(fallback.newEntry('system', `AI 守密人暂时无法响应（${aiError.slice(0, 140)}），本轮已由本地模板守秘接手。`));
    }
    // 防御：空响应也必须产生可见条目
    const visible = out.filter((e) => e && typeof e === 'object' && typeof e.text === 'string' && e.text.trim() !== '');
    if (!visible.length) out = [fallback.newEntry('system', '守密人本轮没有生成叙事，请重试。')];
    else out = visible;

    entries.push(...out);
    line.log.push(...out);

    // 幕间成长：进入下一幕或达成结局时仅为该玩家的线开启待结算幕间
    const advanced = line.sceneIndex > prevSceneIndex;
    const finishedNow = !prevFinished && line.finished;
    if (advanced || finishedNow) {
      growth.createInterlude(line, s.scenario, {
        completedSceneIndex: prevSceneIndex,
        nextSceneIndex: finishedNow ? null : line.sceneIndex,
        final: finishedNow,
        logFrom: Number(line.interludeLogMark) || 0,
        logEntries: line.log,
      });
      const mark = fallback.newEntry('system', '—— 幕间 · 成长结算 ——', { interlude: true });
      entries.push(mark);
      line.log.push(mark);
    }

    line.suggestions = this.nextOptions(line, suggestions);
    return { entries, suggestions: line.suggestions, finished: line.finished, actionEntry: actorEntry };
  }

  /* -------------------------------- 掷骰 -------------------------------- */

  handleDice(playerId, expr, reason, name) {
    const s = this.session;
    if (!s) throw new Error('游戏尚未开始');
    const line = this.lineOf(playerId);
    if (!line) throw new Error('请选择一名调查员再掷骰');
    const p = this.findParticipant(playerId);
    const who = name || (p && p.name) || line.name || '调查员';
    const rawExpr = P.sanitizeText(expr || '1d100', 40).replace(/\n/g, ' ') || '1d100';
    let r;
    try {
      r = dice.roll(rawExpr);
    } catch (e) {
      throw new Error('骰子表达式不合法：' + (e.message || rawExpr));
    }
    const note = reason ? `（${P.sanitizeText(reason, 80).replace(/\n/g, ' ')}）` : '';
    const entry = fallback.newEntry('dice', `【掷骰】${who}${note}：${dice.formatRoll(r)}`, { kind: 'dice', playerId, name: who, expr: rawExpr, total: r.total });
    line.log.push(entry);
    line.suggestions = this.nextOptions(line, line.suggestions);
    return { entries: [entry], suggestions: [...line.suggestions], finished: !!line.finished };
  }

  /* ------------------------------ 人类守密人 ------------------------------ */

  handleGmAction(playerId, msg = {}) {
    const s = this.session;
    if (!s) throw new Error('游戏尚未开始');
    const kind = String(msg.kind || 'narrate');
    const pids = Object.keys(s.lines);

    // 「发给全体」公共旁白：写入每条线并定向广播给各自玩家
    if ((kind === 'narrate' || kind === 'npc') && msg.broadcast) {
      const text = P.sanitizeText(msg.text, 2000);
      if (!text) throw new Error('请输入旁白内容');
      const targets = {};
      const all = [];
      for (const pid of pids) {
        const ln = s.lines[pid];
        const entry = fallback.newEntry('gm', text, { gm: true, broadcast: true });
        ln.log.push(entry);
        ln.suggestions = this.nextOptions(ln, ln.suggestions);
        targets[pid] = { entries: [entry], suggestions: [...ln.suggestions], finished: !!ln.finished };
        all.push(entry);
      }
      return { entries: all, suggestions: [], finished: pids.every((pid) => s.lines[pid].finished), targets, linePlayerId: '' };
    }

    let linePid = msg.linePlayerId ? String(msg.linePlayerId) : '';
    if (!linePid && msg.playerId && s.lines[String(msg.playerId)]) linePid = String(msg.playerId);
    if (!linePid) linePid = pids[0] || '';
    const line = linePid ? s.lines[linePid] : null;
    if (!line) throw new Error('找不到可操作的调查员剧情线');

    if (line.interlude && line.interlude.status === 'pending' && kind !== 'rewind') {
      throw new Error('请先完成幕间成长结算');
    }
    if (line.interlude && line.interlude.status === 'done' && kind !== 'rewind') line.interlude = null;
    const prevSceneIndex = line.sceneIndex;
    const prevFinished = !!line.finished;
    let entries = [];
    if (kind === 'narrate' || kind === 'npc') {
      const text = P.sanitizeText(msg.text, 2000);
      if (!text) throw new Error('请输入旁白内容');
      entries = [fallback.newEntry('gm', text, { gm: true })];
    } else if (kind === 'check') {
      const target = this.findParticipant(linePid);
      if (!target) throw new Error('找不到该调查员');
      const skill = String(msg.skill || '侦查').trim();
      const difficulty = ['regular', 'hard', 'extreme'].includes(msg.difficulty) ? msg.difficulty : 'regular';
      const r = coc.check(target.character, { skill, difficulty });
      entries = [fallback.newEntry('check', `【${target.name}】${r.text}`, {
        kind: 'skill', actorName: target.name, actorPlayerId: target.playerId, passed: r.passed, level: r.level, levelLabel: r.levelLabel,
        skill: r.skill, roll: r.roll, skillValue: r.skillValue, difficulty: r.difficulty, difficultyLabel: r.difficultyLabel,
      })];
    } else if (kind === 'san') {
      const target = this.findParticipant(linePid);
      if (!target) throw new Error('找不到该调查员');
      const r = coc.sanCheck(target.character, { successLoss: msg.successLoss == null ? '1' : String(msg.successLoss), failLoss: msg.failLoss == null ? '1d6' : String(msg.failLoss) });
      target.character.san = r.sanAfter;
      entries = [fallback.newEntry('check', `【${target.name}】${r.text}`, {
        kind: 'san', actorName: target.name, actorPlayerId: target.playerId, passed: r.success, roll: r.roll, sanBefore: r.sanBefore, sanAfter: r.sanAfter, loss: r.loss, level: r.success ? 'regular' : 'fail',
      })];
      if (r.bout) fallback.addStatus(target.character, '理智冲击（需智力检定）');
    } else if (kind === 'clue') {
      const key = String(msg.clueId || msg.name || '').trim();
      const scene = s.scenario.scenes[line.sceneIndex];
      const all = s.scenario.scenes.flatMap((x) => (x.clues || []).map((c) => ({ c, sceneName: x.name })));
      const hit = all.find((x) => x.c.id === key || x.c.name === key || (key && x.c.name && x.c.name.includes(key)));
      if (!hit) throw new Error('未找到该线索');
      if (line.cluesFound.includes(hit.c.id)) throw new Error('该线索已经发现过了');
      line.cluesFound.push(hit.c.id);
      entries = [fallback.newEntry('clue', hit.c.text, { clueId: hit.c.id, name: hit.c.name, skill: hit.c.skill })];
      if (fallback.allCluesFound(line, scene)) entries.push(fallback.newEntry('system', '本幕的线索已经收集齐全。'));
    } else if (kind === 'advance') {
      const next = s.scenario.scenes[line.sceneIndex + 1];
      if (!next) throw new Error('已经是最后一幕');
      line.sceneIndex += 1;
      entries = fallback.enterScene(line, s.scenario, line.sceneIndex, { character: line.character });
      entries.push(fallback.newEntry('system', `进入下一幕：${next.name}`));
    } else if (kind === 'rewind') {
      if (line.sceneIndex <= 0) throw new Error('已经是第一幕');
      line.sceneIndex -= 1;
      line.interlude = null;
      const sc = s.scenario.scenes[line.sceneIndex];
      entries = [fallback.newEntry('system', `守密人将故事回退到：${sc.name}`)];
    } else if (kind === 'effect') {
      const target = this.findParticipant(linePid);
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
      line.handouts = line.handouts || [];
      line.handouts.push(h);
      entries = [fallback.newEntry('item', `${h.title}\n${h.content}`, { title: h.title })];
    } else if (kind === 'finish') {
      line.finished = true;
      const text = P.sanitizeText(msg.text || '', 3000);
      if (text) entries.push(fallback.newEntry('gm', text, { ending: true }));
      entries.push(fallback.newEntry('system', '—— 剧本结束 ——'));
    } else {
      throw new Error('未知的守密人操作：' + kind);
    }
    line.log.push(...entries);
    const advanced = line.sceneIndex > prevSceneIndex;
    const finishedNow = !prevFinished && line.finished;
    if (kind !== 'rewind' && (advanced || finishedNow)) {
      growth.createInterlude(line, s.scenario, {
        completedSceneIndex: prevSceneIndex,
        nextSceneIndex: finishedNow ? null : line.sceneIndex,
        final: finishedNow,
        logFrom: Number(line.interludeLogMark) || 0,
        logEntries: line.log,
      });
      const mark = fallback.newEntry('system', '—— 幕间 · 成长结算 ——', { interlude: true });
      entries.push(mark);
      line.log.push(mark);
    }
    line.suggestions = this.nextOptions(line, line.suggestions);
    return {
      entries,
      suggestions: [...line.suggestions],
      finished: !!line.finished,
      linePlayerId: linePid,
      targets: { [linePid]: { entries: [...entries], suggestions: [...line.suggestions], finished: !!line.finished } },
    };
  }

  /* ------------------------------ 幕间成长结算 ------------------------------ */

  handleInterlude(playerId, mode, opts = {}) {
    const s = this.session;
    if (!s) throw new Error('游戏尚未开始');
    const pid = String(playerId || '');
    const line = this.lineOf(pid);
    if (!line) throw new Error('你不是本局调查员');
    const il = line.interlude;
    if (!il || il.status !== 'pending') throw new Error('当前没有待结算的幕间');
    if (!il.byPlayer || !il.byPlayer[pid]) throw new Error('你不是本局调查员');
    if (!il.pending.includes(pid)) throw new Error('你已经结算过本次幕间');
    const m = mode === 'skip' ? 'skip' : 'roll';
    const first = growth.settleInterlude(line, { mode: m, actorPlayerId: pid, rng: opts.rng });
    const entries = [...first.entries];
    line.log.push(...entries);
    const done = !line.interlude || line.interlude.pending.length === 0;
    if (done) {
      line.interludeLogMark = line.log.length;
      if (line.interlude) line.interlude.status = 'done';
      // 结算完成（done）立即重算下一幕选项，弹层关闭后即可点击（终幕/已结束为空）
      line.suggestions = this.nextOptions(line, null);
    } else {
      line.suggestions = [];
    }
    return {
      entries,
      suggestions: [...line.suggestions],
      summary: first.summary,
      done: !!done,
      pending: done ? [] : (line.interlude ? line.interlude.pending.slice() : []),
      settled: (il.settled || []).slice(),
      finished: !!line.finished,
    };
  }

  /* -------------------------------- 导出 -------------------------------- */

  _markdownForLine(line) {
    const lines = [];
    lines.push(`- 调查员：${line.name}（${line.character.name}，${line.character.occupation || '调查员'}）`);
    lines.push(`- 结局：${line.finished ? '已结束' : '进行中'}｜回合数：${line.turn}｜发现线索：${line.cluesFound.length}`);
    lines.push('');
    for (const e of line.log) {
      if (e.type === 'player') lines.push(`**${(e.meta && e.meta.name) || line.name || '调查员'}**：${e.text}`);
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

  exportMarkdown(playerId) {
    const s = this.session;
    const lines = [];
    const title = this.scenario.title || '跑团记录';
    lines.push(`# 跑团记录：《${title}》`);
    lines.push('');
    if (s) {
      lines.push(`- 调查员：${s.participants.map((p) => `${p.name}（${p.character.name}）`).join('、')}`);
      lines.push(`- 时间：${new Date(this.startedAt || Date.now()).toLocaleString('zh-CN')}`);
      lines.push('');
      lines.push('---');
      lines.push('');
      const pids = playerId && s.lines[playerId] ? [String(playerId)] : Object.keys(s.lines);
      for (const pid of pids) {
        const line = s.lines[pid];
        if (!line) continue;
        if (pids.length > 1) lines.push(`## 调查员线：${line.name}（${line.character.name}）`, '');
        lines.push(this._markdownForLine(line));
      }
    }
    return lines.join('\n');
  }

  /* ------------------------------ 对外状态 ------------------------------ */

  _cluesForLine(line) {
    const clues = [];
    for (const id of line.cluesFound) {
      for (const x of this.scenario.scenes) {
        const c = (x.clues || []).find((k) => k.id === id);
        if (c) { clues.push(clueView(this.scenario, c, x.name)); break; }
      }
    }
    return clues;
  }

  viewFor(playerId) {
    const s = this.session;
    const sc = this.scenario;
    const scenario = publicScenarioSummary(sc);
    if (!s) {
      return {
        phase: this.phase, mode: this.mode, scenario, sceneIndex: 0, sceneName: '', scenesTotal: (sc.scenes || []).length,
        turn: 0, cluesFound: [], clues: [], cluesTotal: (sc.scenes || []).reduce((n, x) => n + ((x.clues || []).length), 0),
        sceneCluesTotal: 0, handouts: [], log: [], suggestions: [], interlude: null, finished: false,
        tokenUsage: null, thinking: null, actorName: '', startedAt: 0,
      };
    }
    const line = this.lineOf(playerId) || this.firstLine();
    if (!line) return null;
    const scene = s.scenario.scenes[line.sceneIndex] || null;
    return {
      phase: line.finished ? 'ended' : 'playing',
      mode: this.mode,
      scenario,
      sceneIndex: line.sceneIndex,
      sceneName: scene ? scene.name : '',
      scenesTotal: s.scenario.scenes.length,
      turn: line.turn,
      cluesFound: [...line.cluesFound],
      clues: this._cluesForLine(line),
      cluesTotal: s.scenario.scenes.reduce((n, x) => n + ((x.clues || []).length), 0),
      sceneCluesTotal: scene ? (scene.clues || []).length : 0,
      handouts: line.handouts || [],
      log: line.log,
      suggestions: line.suggestions.slice(0, 4),
      interlude: line.interlude || null,
      finished: !!line.finished,
      tokenUsage: line.tokenUsage || null,
      thinking: line.thinking || null,
      actorName: line.actorName || line.name,
      startedAt: line.startedAt || this.startedAt,
    };
  }

  /** 房主权威全量状态（仅在房主主进程/中继 server 内部流转；buildSnapshot 按查看者取自己的线） */
  fullState() {
    const s = this.session;
    const sc = this.scenario;
    const scenario = publicScenarioSummary(sc);
    if (!s) {
      return {
        phase: this.phase, mode: this.mode, scenario, lines: {}, characters: {},
        startedAt: this.startedAt,
      };
    }
    const lines = {};
    const characters = {};
    for (const p of s.participants) {
      lines[p.playerId] = this.viewFor(p.playerId);
      characters[p.playerId] = p.character;
    }
    const allFinished = s.participants.length > 0 && s.participants.every((p) => s.lines[p.playerId] && s.lines[p.playerId].finished);
    return {
      phase: allFinished ? 'ended' : 'playing',
      mode: this.mode,
      scenario,
      lines,
      characters,
      startedAt: this.startedAt,
    };
  }

  /** 兼容旧调用：传 playerId 返回该玩家的线视图；不传时返回第一条线视图（单测/旧路径） */
  publicState(playerId) {
    if (!this.session) return this.viewFor('');
    if (playerId) return this.viewFor(playerId);
    return this.viewFor(this.firstLine() ? this.firstLine().playerId : '');
  }
}

module.exports = { RoomGame, normalizeScenario };
