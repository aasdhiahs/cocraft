'use strict';
/**
 * v0.4 新功能测试：每回合可点击行动选项 + 幕间成长（单机 / 联机 / 投影 / 回溯）
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../store.cjs');
const games = require('../services/games.cjs');
const fallback = require('../engine/fallback.cjs');
const growth = require('../engine/growth.cjs');
const coc = require('../engine/coc.cjs');
const gmSvc = require('../services/gm.cjs');
const { RoomGame } = require('../services/room-game.cjs');
const P = require('../../shared/protocol.cjs');
const { RoomHub } = require('../../shared/room-hub.cjs');
const { BUILTIN_SCENARIO, BUILTIN_CHARACTER } = require('../builtin.cjs');

const clone = (o) => JSON.parse(JSON.stringify(o));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freshStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocraft-m3-'));
  const store = new Store(dir);
  store.load();
  store.data.settings.useAI = false;
  return { store, dir, cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ } } };
}

function makeChar(name, patch = {}) {
  const c = clone(BUILTIN_CHARACTER);
  c.id = 'c_' + name;
  c.name = name;
  Object.assign(c, patch);
  if (!c.skills) c.skills = [{ name: '侦查', value: 70 }];
  return c;
}

function makeSoloSession(sessionChar) {
  return {
    character: sessionChar || makeChar('林默'),
    participants: undefined,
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
  };
}

function makeRoomSnapshotState(game, members) {
  const full = typeof game.fullState === 'function' ? game.fullState() : game.publicState();
  return {
    code: '123456', phase: full.phase || 'playing', mode: 'ai',
    options: {}, relay: false, seq: 5,
    scenario: full.scenario || game.publicState().scenario,
    members: members.map((m) => ({ playerId: m.playerId, name: m.name, isHost: !!m.isHost, ready: true, online: m.online !== false, isGM: false, character: m.character })),
    gameState: full,
  };
}

/* ============================== 选项解析 ============================== */

test('splitSuggestions：多格式标题/编号/过滤说明行/去重/不足 2 条视为未解析', () => {
  const txt = '雾更浓了，码头尽头有一点灯光。\n\n### 你可以尝试：\n1、用侦查检查木桩\n- 向船夫打听灯塔\n① 用【聆听】听雾里的动静\n（也可以自由行动）\n（注：以上只是建议）';
  const r = gmSvc.splitSuggestions(txt);
  assert.match(r.body, /码头尽头有一点灯光/);
  assert.equal(r.body.includes('用侦查检查木桩'), false, '正文不应残留选项');
  assert.deepEqual(r.suggestions, ['用侦查检查木桩', '向船夫打听灯塔', '用【聆听】听雾里的动静']);
  // 去重 + 过长过滤 + 只取 4 条
  const many = ['旁白。', '**可选行动：**', '1. 查甲', '2. 查甲', '- 查乙', '3. ' + '很长的选项'.repeat(20), '4. 查丙', '5. 查丁', '6. 查戊'].join('\n');
  const r2 = gmSvc.splitSuggestions(many);
  assert.deepEqual(r2.suggestions, ['查甲', '查乙', '查丙', '查丁']);
  assert.equal(gmSvc.splitSuggestions('普通旁白，没有列表。').suggestions.length, 0);
  assert.equal(gmSvc.splitSuggestions('**你们可以尝试：**\n1. 只有一条选项').suggestions.length, 0, '不足 2 条按未解析回退');
});

test('AI 守密人系统提示：要求每回合 3 条（2–4 条）可直接执行的行动选项', () => {
  const session = makeSoloSession();
  session.log = [];
  const prompt = gmSvc.buildSystemPrompt(session, clone(BUILTIN_SCENARIO), { strictness: '按规则书', narrativeScale: '标准' });
  assert.match(prompt, /3 条（2–4 条）/);
  assert.match(prompt, /可直接执行的行动选项/);
  assert.match(prompt, /你们可以尝试/);
  assert.match(prompt, /未发现线索的名称/);
});

/* ============================== 模板守秘选项 ============================== */

test('fallback.suggestionsFor：进行中始终 2–4 条、≤32 字、不泄露线索名/正文，且每条可直发', () => {
  const scenario = clone(BUILTIN_SCENARIO);
  const checkable = (session, state) => {
    const opts = fallback.suggestionsFor(session, scenario);
    assert.ok(opts.length >= 2 && opts.length <= 4, `${state} 应给 2–4 条，实际 ${opts.length}`);
    assert.equal(new Set(opts).size, opts.length, '选项不应重复');
    for (const o of opts) {
      assert.ok(Array.from(o).length <= 32, `选项过长（${o.length}）：${o}`);
      for (const sc of scenario.scenes) for (const c of sc.clues) {
        if (session.cluesFound.includes(c.id)) continue;
        assert.equal(o.includes(c.name), false, `选项不应泄露线索名：${o}`);
        assert.equal(o.includes(String(c.text).slice(0, 12)), false, '选项不应包含线索揭示文本');
      }
      const tmp = makeSoloSession(clone(session.character));
      tmp.cluesFound = [...session.cluesFound];
      tmp.sceneIndex = session.sceneIndex;
      tmp.visited = [...(session.visited || [])];
      const r = fallback.act(tmp, scenario, o);
      assert.ok(r.entries.length > 0, `选项应被 act 承接：${o}`);
      assert.equal(r.entries.some((e) => e.type === 'system' && /请描述你要采取的行动/.test(e.text)), false, `选项不应落到空输入提示：${o}`);
    }
    return opts;
  };

  // 1) 第一幕开局（3 条未发现线索 + 有下一幕）
  let s = makeSoloSession();
  let opts = checkable(s, '开局');
  assert.ok(opts.some((o) => o.startsWith('前往下一幕：')), '有下一幕时应包含推进选项');

  // 2) 部分线索已发现
  s.cluesFound = [scenario.scenes[0].clues[0].id];
  checkable(s, '部分线索');

  // 3) 第一幕线索齐 + 有下一幕
  s.cluesFound = scenario.scenes[0].clues.map((c) => c.id);
  opts = checkable(s, '线索齐·有下一幕');
  assert.ok(opts[0].startsWith('前往下一幕：'));
  assert.ok(opts.length >= 2);

  // 4) 最后一幕线索齐
  const lastIdx = scenario.scenes.length - 1;
  s = makeSoloSession();
  s.sceneIndex = lastIdx;
  s.cluesFound = scenario.scenes[lastIdx].clues.map((c) => c.id);
  opts = checkable(s, '最后一幕线索齐');
  assert.ok(opts.includes('走到最后'));

  // 5) 已结束不给选项
  s.finished = true;
  assert.deepEqual(fallback.suggestionsFor(s, scenario), []);
});

test('AI 守密人漏给选项或给超量选项：回退模板建议，并最多保留 4 条', async () => {
  const { store, cleanup } = freshStore();
  const orig = gmSvc.actWithLLM;
  try {
    store.data.settings.useAI = true;
    const g = games.createGame(store, { scenarioId: 'builtin-fog-lighthouse', characterId: 'builtin-linmo' });

    gmSvc.actWithLLM = async () => ({
      entries: [fallback.newEntry('gm', '守密人这次忘了写选项。')],
      suggestions: [],
    });
    let s = await games.act(store, { gameId: g.id, text: '我环顾四周', apiKey: 'sk-x', hasKey: true });
    assert.ok(s.suggestions.length >= 2 && s.suggestions.length <= 4, 'AI 漏选项应回退模板建议');

    gmSvc.actWithLLM = async () => ({
      entries: [fallback.newEntry('gm', '守密人给多了。')],
      suggestions: ['选项一', '选项二', '选项三', '选项四', '选项五', '选项六'],
    });
    s = await games.act(store, { gameId: g.id, text: '我再想想', apiKey: 'sk-x', hasKey: true });
    assert.deepEqual(s.suggestions, ['选项一', '选项二', '选项三', '选项四']);
  } finally {
    gmSvc.actWithLLM = orig;
    cleanup();
  }
});

/* ============================== 幕间成长纯函数 ============================== */

test('collectTicks：只记成功技能、同角色同技能去重、失败/SAN/边界外忽略、多人按 actor 归属', () => {
  const A = makeChar('林默', { skills: [{ name: '侦查', value: 70 }, { name: '聆听', value: 55 }] });
  const B = makeChar('周澜', { skills: [{ name: '心理学', value: 50 }] });
  const session = makeSession([{ playerId: 'pA', name: '甲', character: A }, { playerId: 'pB', name: '乙', character: B }]);
  session.log = [
    { type: 'check', meta: { kind: 'skill', passed: true, skill: '侦查', actorName: '林默' } }, // 0 在 from 之前
    { type: 'check', meta: { kind: 'skill', passed: true, skill: '侦查', actorName: '林默', actorPlayerId: 'pA' } },
    { type: 'check', meta: { kind: 'skill', passed: true, skill: '侦查', actorName: '甲' } }, // 去重
    { type: 'check', meta: { kind: 'skill', passed: false, skill: '聆听', actorName: '林默' } }, // 失败不计
    { type: 'check', meta: { kind: 'san', passed: true, skill: '聆听', actorName: '林默' } }, // SAN 不计
    { type: 'dice', meta: { kind: 'dice' } },
    { type: 'check', meta: { kind: 'skill', passed: true, skill: '心理学', actorName: '乙' } }, // 按玩家昵称归属 B
  ];
  const ticks = growth.collectTicks(session, 1);
  const a = ticks.find((x) => x.playerId === 'pA');
  const b = ticks.find((x) => x.playerId === 'pB');
  assert.deepEqual(a.skills, [{ name: '侦查', value: 70 }]);
  assert.deepEqual(b.skills, [{ name: '心理学', value: 50 }]);
  assert.equal(a.characterName, '林默');
  assert.equal(b.name, '乙');
});

function makeSession(people) {
  const sc = clone(BUILTIN_SCENARIO);
  return {
    participants: people.map((p) => ({ playerId: p.playerId, name: p.name, isGM: false, character: p.character })),
    character: clone(people[0].character),
    sceneIndex: 0, visited: ['s1'], cluesFound: [], handouts: [], log: [], suggestions: [],
    interlude: null, interludeLogMark: 0, turn: 0, finished: false,
  };
}

test('settleInterlude（roll）：成长检定写回技能表（含补入基础技能）、休整恢复、公开 meta 不含技能绝对值', () => {
  const ch = makeChar('林默', {
    hp: 5, hpMax: 10, san: 60, mythos: 5, mp: 3, mpMax: 13,
    skills: [{ name: '侦查', value: 70 }, { name: '聆听', value: 55 }],
  });
  const session = makeSoloSession(ch);
  session.log = [
    { type: 'check', meta: { kind: 'skill', passed: true, skill: '侦查', actorName: '林默' } },
    { type: 'check', meta: { kind: 'skill', passed: true, skill: '聆听', actorName: '林默' } },
    { type: 'check', meta: { kind: 'skill', passed: true, skill: '心理学', actorName: '林默' } }, // 角色表里没有（基础 10）
  ];
  const il = growth.createInterlude(session, clone(BUILTIN_SCENARIO), { completedSceneIndex: 0, nextSceneIndex: 1, final: false, logFrom: 0 });
  assert.equal(il.pending.length, 1);
  assert.equal(il.byPlayer.solo.skills.length, 3);

  // rng 返回全 0：d100 = 00 → 100（必然成长），d10=1，d3=1
  const rng = () => 0;
  const r = growth.settleInterlude(session, { mode: 'roll', rng });
  const result = r.summary.players[0];
  assert.equal(result.skills.length, 3);
  assert.equal(result.skills.find((s) => s.name === '侦查').to, 71);
  assert.equal(result.skills.find((s) => s.name === '聆听').to, 56);
  assert.equal(result.skills.find((s) => s.name === '心理学').to, 11);
  assert.equal(ch.skills.find((s) => s.name === '侦查').value, 71);
  assert.equal(ch.skills.find((s) => s.name === '心理学').value, 11, '缺失技能应补入角色表');
  assert.equal(ch.hp, 6, 'HP +1d3（rng=0 → +1）');
  assert.equal(ch.san, 61);
  assert.equal(ch.mp, 13, 'MP 回满');

  assert.equal(r.entries.length, 1);
  const entry = r.entries[0];
  assert.equal(entry.type, 'growth');
  assert.match(entry.text, /幕间成长/);
  assert.match(entry.text, /成长 \+1/);
  // 公开 meta 不带技能前后绝对值 / 骰点，避免联机日志泄露他人角色卡数值
  const pub = JSON.stringify(entry.meta);
  assert.equal(/"from"/.test(pub), false);
  assert.equal(/"to"/.test(pub), false);
  assert.equal(/"roll"\s*:/.test(pub), false);
  assert.equal(/"recovery"/.test(pub), false);
  assert.equal(entry.meta.players[0].skills[0].improved, true);
});

test('settleInterlude（skip）与休整上限：跳检定仍恢复、HP≤0 不恢复、SAN 受 99-mythos 上限、MP 回满', () => {
  const ch = makeChar('陈屿', {
    hp: 0, hpMax: 10, san: 92, mythos: 5, mp: 2, mpMax: 13,
    skills: [{ name: '侦查', value: 70 }],
  });
  const session = makeSoloSession(ch);
  session.log = [{ type: 'check', meta: { kind: 'skill', passed: true, skill: '侦查', actorName: '陈屿' } }];
  growth.createInterlude(session, clone(BUILTIN_SCENARIO), { completedSceneIndex: 0, nextSceneIndex: 1, final: false, logFrom: 0 });
  const r = growth.settleInterlude(session, { mode: 'skip', rng: () => 2 });
  const result = r.summary.players[0];
  assert.equal(result.skipped, true);
  assert.deepEqual(result.skills, []);
  assert.equal(ch.skills.find((s) => s.name === '侦查').value, 70, 'skip 不应成长');
  assert.equal(ch.hp, 0);
  assert.equal(result.recovery.hp.blocked, true);
  assert.equal(ch.san, 94, 'SAN 92+3 但上限 99-神话5=94');
  assert.equal(ch.mp, 13);
  assert.match(r.entries[0].text, /跳过成长检定/);
  assert.match(r.entries[0].text, /重伤/);

  // HP 不超过 hpMax
  const c2 = makeChar('周澜', { hp: 9, hpMax: 10, san: 60, mythos: 0, mp: 1, mpMax: 13 });
  const s2 = makeSoloSession(c2);
  growth.createInterlude(s2, clone(BUILTIN_SCENARIO), { completedSceneIndex: 0, nextSceneIndex: 1, final: false, logFrom: 0 });
  growth.settleInterlude(s2, { mode: 'skip', rng: () => 2 });
  assert.equal(c2.hp, 10);
  assert.equal(c2.san, 63);
});

/* ============================== 单机流程 ============================== */

test('单机：换幕进入幕间→禁止行动→结算写日志/写回角色卡→恢复行动；终幕结局同样触发', async () => {
  const { store, cleanup } = freshStore();
  try {
    const g = games.createGame(store, { scenarioId: 'builtin-fog-lighthouse', characterId: 'builtin-linmo' });
    assert.ok(g.suggestions.length >= 2 && g.suggestions.length <= 4, '开局应有 2–4 条选项');
    assert.equal(g.interlude, null);
    assert.equal(g.interludeLogMark, 0);

    // 反复尝试直到发现首条线索（技能 70% 成功）
    let s = g;
    for (let i = 0; i < 30 && !s.cluesFound.includes('s1c1'); i += 1) {
      // eslint-disable-next-line no-await-in-loop
      s = await games.act(store, { gameId: g.id, text: '用【侦查】查看码头的木桩', apiKey: null, hasKey: false });
    }
    assert.equal(s.cluesFound.includes('s1c1'), true);

    s = await games.act(store, { gameId: g.id, text: '坚持离开，前往下一幕', apiKey: null, hasKey: false });
    assert.equal(s.sceneIndex, 1);
    assert.ok(s.interlude && s.interlude.status === 'pending', '换幕后应创建待结算幕间');
    assert.equal(s.interlude.sceneIndex, 0);
    assert.equal(s.interlude.nextSceneIndex, 1);
    assert.deepEqual(s.suggestions, [], '待结算幕间时不给选项');
    assert.ok(s.log.some((e) => e.type === 'system' && /幕间 · 成长结算/.test(e.text)));
    const chBeforeSettle = clone(s.character);
    const turnAfterAdvance = s.turn;

    await assert.rejects(() => games.act(store, { gameId: g.id, text: '我继续调查' }), /请先完成幕间成长结算/);
    assert.equal(games.findGame(store, g.id).turn, turnAfterAdvance, '被门禁拦截时不应推进回合');

    const r = games.settleInterlude(store, { gameId: g.id, mode: 'roll', saveToSheet: true });
    assert.equal(r.session.interlude, null);
    assert.ok(r.session.interludeLogMark > 0);
    assert.ok(r.summary.players[0].skills.some((x) => x.name === '侦查'), '本幕成功的侦查应参与成长检定');
    const growthEntry = r.session.log.find((e) => e.type === 'growth');
    assert.ok(growthEntry);
    assert.match(growthEntry.text, /幕间成长/);
    assert.ok(r.session.suggestions.length >= 2 && r.session.suggestions.length <= 4, '结算后应恢复下一幕选项');

    // 写回角色卡
    const card = store.data.characters.find((c) => c.id === 'builtin-linmo');
    assert.deepEqual(card.skills, r.session.character.skills);
    assert.equal(card.hp, r.session.character.hp);
    assert.equal(card.san, r.session.character.san);

    // 结算后继续行动
    const after = await games.act(store, { gameId: g.id, text: '用【聆听】听一听雾里的动静', apiKey: null, hasKey: false });
    assert.equal(after.turn, turnAfterAdvance + 1);
    assert.equal(after.log.some((e) => e.type === 'check' && e.meta && e.meta.skill === '聆听'), true);
    assert.equal(chBeforeSettle.name, after.character.name);

    // 再看导出 Markdown 含幕间成长
    const md = games.exportMarkdown(after);
    assert.match(md, /> 【幕间成长】/);

    // 终幕结局同样触发最终幕间
    const sg = games.findGame(store, g.id);
    sg.sceneIndex = sg.scenario.scenes.length - 1;
    sg.cluesFound = sg.scenario.scenes[sg.sceneIndex].clues.map((c) => c.id);
    const fin = await games.act(store, { gameId: g.id, text: '走到最后', apiKey: null, hasKey: false });
    assert.equal(fin.finished, true);
    assert.ok(fin.interlude && fin.interlude.status === 'pending' && fin.interlude.final === true);
    const fr = games.settleInterlude(store, { gameId: g.id, mode: 'skip', saveToSheet: false });
    assert.equal(fr.session.interlude, null);
    assert.equal(fr.session.finished, true);
    assert.deepEqual(fr.session.suggestions, []);
    assert.equal(fr.summary.final, true);
  } finally {
    cleanup();
  }
});

test('单机回溯：幕间待结算/已结算都能随回溯撤销（角色、技能、HP/SAN、日志、选项）', async () => {
  const { store, cleanup } = freshStore();
  try {
    const g = games.createGame(store, { scenarioId: 'builtin-fog-lighthouse', characterId: 'builtin-linmo' });
    const beforeChar = clone(g.character);
    const beforeTurn = g.turn;
    let s = await games.act(store, { gameId: g.id, text: '坚持离开，前往下一幕', apiKey: null, hasKey: false });
    assert.equal(s.sceneIndex, 1);
    assert.ok(s.interlude && s.interlude.status === 'pending');

    // 待结算时回溯 → 幕间消失、回到第一幕、选项恢复
    let rw = games.rewind(store, g.id);
    assert.equal(rw.ok, true);
    assert.equal(rw.session.sceneIndex, 0);
    assert.equal(rw.session.interlude, null);
    assert.equal(rw.session.turn, beforeTurn);
    assert.deepEqual(rw.session.character, beforeChar);
    assert.ok(rw.session.suggestions.length >= 2);

    // 再次推进并结算成长，然后回溯 → 成长一并撤销
    s = await games.act(store, { gameId: g.id, text: '坚持离开，前往下一幕', apiKey: null, hasKey: false });
    assert.ok(s.interlude && s.interlude.status === 'pending');
    const settled = games.settleInterlude(store, { gameId: g.id, mode: 'roll', saveToSheet: false });
    assert.equal(settled.session.interlude, null);
    assert.ok(settled.session.log.some((e) => e.type === 'growth'));
    rw = games.rewind(store, g.id);
    assert.equal(rw.ok, true);
    assert.equal(rw.session.interlude, null);
    assert.equal(rw.session.interludeLogMark, 0, '回溯应还原幕间标记游标');
    assert.deepEqual(rw.session.character, beforeChar, '成长与休整恢复应随回溯撤销');
    assert.equal(rw.session.log.some((e) => e.type === 'growth'), false);
    assert.equal(rw.session.sceneIndex, 0);
  } finally {
    cleanup();
  }
});

/* ============================== 联机 RoomGame（v0.5 分线） ============================== */

async function findClueInRoom(game, playerId, text, clueId) {
  for (let i = 0; i < 30; i += 1) {
    // eslint-disable-next-line no-await-in-loop
    const r = await game.handleAction(playerId, text);
    if (game.lineOf(playerId).cluesFound.includes(clueId)) return r;
  }
  throw new Error('未能在 30 次内发现线索 ' + clueId);
}

test('联机分线：A/B 各自剧情线、投影隔离、幕间成长与选项互不影响', async () => {
  const A = makeChar('林默', { hp: 10, hpMax: 10, san: 65, mp: 13, mpMax: 13, skills: [{ name: '侦查', value: 70 }, { name: '聆听', value: 55 }] });
  const B = makeChar('周澜', { hp: 8, hpMax: 8, san: 70, mp: 11, mpMax: 11, skills: [{ name: '心理学', value: 50 }], items: ['手电筒', '旧照片'] });
  const game = new RoomGame({ scenario: clone(BUILTIN_SCENARIO), mode: 'ai', settings: { useAI: false }, apiKey: '', hasKey: false });
  game.start([
    { playerId: 'pA', name: '甲', isHost: true, isGM: false, character: A },
    { playerId: 'pB', name: '乙', isHost: false, isGM: false, character: B },
  ]);
  const lineA = game.lineOf('pA');
  const lineB = game.lineOf('pB');
  assert.ok(lineA && lineB && lineA !== lineB, '每人一条独立 Line');
  // 开局：每人首条都是第一幕正文，不含 intro
  for (const line of [lineA, lineB]) {
    assert.equal(line.log[0].type, 'gm');
    assert.equal(line.log[0].meta.sceneIntro, true);
    assert.notEqual(line.log[0].text, game.scenario.intro);
  }

  const aTurnBefore = lineA.turn;
  await findClueInRoom(game, 'pA', '用【侦查】查看码头的木桩', 's1c1');
  assert.ok(lineA.cluesFound.includes('s1c1'));
  assert.equal(lineB.cluesFound.length, 0, 'A 的线索不进入 B 的线');
  assert.equal(lineB.log.some((e) => e.type === 'player' || e.type === 'clue' || e.type === 'check'), false, 'A 的行动/检定/线索不进入 B 的日志');
  const aTurnAfterClue = lineA.turn;
  assert.ok(aTurnAfterClue > aTurnBefore);
  assert.equal(lineB.turn, 0);

  // A 推进下一幕：仅 A 的线换幕并进入幕间待结算；B 仍在第一幕且正常行动
  const adv = game.handleGmAction('gmHost', { kind: 'advance', linePlayerId: 'pA' });
  assert.equal(adv.linePlayerId, 'pA');
  assert.ok(adv.entries.some((e) => e.type === 'system' && /幕间 · 成长结算/.test(e.text)));
  assert.equal(lineA.sceneIndex, 1);
  assert.equal(lineA.interlude.status, 'pending');
  assert.deepEqual(lineA.interlude.pending, ['pA']);
  assert.deepEqual(lineA.suggestions, []);
  assert.equal(lineB.sceneIndex, 0);
  assert.equal(lineB.interlude, null);
  assert.ok(lineB.suggestions.length >= 2 && lineB.suggestions.length <= 4, 'B 不受 A 换幕影响，仍有下一轮选项');

  // 投影：每人只看到自己的线；宾客/他人不拿他人技能、属性；本人角色卡含完整展示字段
  const members = [
    { playerId: 'pA', name: '甲', isHost: true, ready: true, online: true, character: { ...A, id: 'cA' } },
    { playerId: 'pB', name: '乙', isHost: false, ready: true, online: true, character: { ...B, id: 'cB' } },
  ];
  const roomLike = makeRoomSnapshotState(game, members);
  const snapB = P.buildSnapshot(roomLike, 'pB');
  assert.equal(snapB.sceneIndex, 0);
  assert.ok(snapB.log.every((e) => !(e.type === 'player' && e.meta && e.meta.name === '甲')), 'B 快照不含 A 的行动');
  assert.equal(snapB.cluesFound.length, 0);
  assert.equal(snapB.interlude, null);
  assert.ok(snapB.suggestions.length >= 2, 'B 快照有选项');
  assert.equal(JSON.stringify(snapB).includes('s1c1'), false, 'B 快照不含 A 的线索');
  const bSelf = snapB.members.find((m) => m.playerId === 'pB').character;
  assert.equal(bSelf.STR, B.STR);
  assert.equal(bSelf.EDU, B.EDU);
  assert.equal(bSelf.age, B.age);
  assert.deepEqual(bSelf.items, B.items);
  assert.ok(Array.isArray(bSelf.skills) && bSelf.skills.length > 0);
  const aInB = snapB.members.find((m) => m.playerId === 'pA').character;
  assert.equal(aInB.skills, undefined, '他人技能表不下发');
  assert.equal(aInB.STR, undefined, '他人属性不下发');
  assert.equal(JSON.stringify(snapB).includes('"value":70'), false);

  const snapA = P.buildSnapshot(roomLike, 'pA');
  assert.equal(snapA.sceneIndex, 1);
  assert.deepEqual(snapA.suggestions, []);
  assert.ok(snapA.interlude && snapA.interlude.status === 'pending');
  assert.equal('byPlayer' in snapA.interlude, false, '快照不含 byPlayer 原表');
  assert.ok(snapA.interlude.my.ticks.some((t) => t.name === '侦查'));
  assert.equal(JSON.stringify(snapA).includes('byPlayer'), false);
  assert.equal(JSON.stringify(snapA).includes('旧照片'), false, 'A 快照不含 B 的物品');

  // B 在 A 的幕间待结算时仍可正常行动；A 被自己的幕间门禁拦截且得到可见系统提示
  const bAct = await game.handleAction('pB', '用【心理学】观察四周');
  assert.equal(bAct.entries[0].type, 'player');
  assert.equal(lineB.turn, 1);
  assert.equal(lineA.turn, aTurnAfterClue, 'B 的行动不推进 A 的回合');
  assert.equal(lineB.log.some((e) => e.meta && e.meta.name === '甲'), false);
  const turnBefore = lineA.turn;
  const blocked = await game.handleAction('pA', '我上楼看看');
  assert.equal(blocked.entries[0].type, 'system');
  assert.match(blocked.entries[0].text, /请先完成幕间成长结算/);
  assert.equal(lineA.turn, turnBefore, '被门禁拦截时不应推进回合');
  assert.ok(lineA.log.some((e) => e.type === 'system' && /请先完成幕间成长结算/.test(e.text)), '拒绝提示写入该玩家线日志');

  // A 先结算：只改 A 角色；B 不变；done 保留结果但选项立即恢复（修复结算后无选项）
  const aCharBefore = clone(lineA.character);
  const bCharBefore = clone(lineB.character);
  const ra = game.handleInterlude('pA', 'roll', { rng: () => 0 });
  assert.equal(ra.done, true);
  assert.equal(ra.summary.players[0].playerId, 'pA');
  assert.ok(ra.summary.players[0].skills.some((x) => x.name === '侦查' && x.improved && x.to === 71));
  assert.deepEqual(lineB.character, bCharBefore, '结算 A 不应改动 B');
  assert.equal(lineA.character.san, aCharBefore.san + 1);
  assert.equal(lineA.interlude.status, 'done');
  assert.ok(lineA.suggestions.length >= 2 && lineA.suggestions.length <= 4, '结算 done 后应立即恢复下一幕选项');
  assert.ok(ra.suggestions.length >= 2);
  // done 状态的快照仍带结果且选项不再被压制
  const snapA2 = P.buildSnapshot(makeRoomSnapshotState(game, members), 'pA');
  assert.equal(snapA2.interlude.status, 'done');
  assert.ok(snapA2.interlude.my.result && snapA2.interlude.my.result.recovery);
  assert.ok(snapA2.suggestions.length >= 2 && snapA2.suggestions.length <= 4, 'done 不应清空快照建议');
  assert.throws(() => game.handleInterlude('pA', 'roll'), /当前没有待结算/);

  // 待结算期间的拒绝提示保持可见（pending 时选项为空）；下一次行动清除 done 幕间并继续
  assert.deepEqual(blocked.suggestions, [], 'pending 幕间期间仍不显示选项');
  const next = await game.handleAction('pA', '用【聆听】听一听周围的动静');
  assert.equal(lineA.interlude, null);
  assert.equal(next.finished, false);
  assert.ok(lineA.suggestions.length >= 2 && lineA.suggestions.length <= 4);
  assert.equal(lineB.sceneIndex, 0, 'A 的后续行动不影响 B 的线');

  const md = game.exportMarkdown();
  assert.match(md, /调查员线：甲/);
  assert.match(md, /调查员线：乙/);
  assert.match(md, /> 【幕间成长】/);
});

test('联机分线：结局只影响本人线；人类 GM 可按目标线操作/回退/发全体旁白；终幕结算后选项清空', async () => {
  // AI 模式：B 的线走到结局不影响 A
  const A = makeChar('林默');
  const B = makeChar('周澜', { hp: 8, hpMax: 8 });
  const game = new RoomGame({ scenario: clone(BUILTIN_SCENARIO), mode: 'ai', settings: { useAI: false }, apiKey: '', hasKey: false });
  game.start([
    { playerId: 'pA', name: '甲', isHost: true, isGM: false, character: A },
    { playerId: 'pB', name: '乙', isHost: false, isGM: false, character: B },
  ]);
  const lineA = game.lineOf('pA');
  const lineB = game.lineOf('pB');
  lineB.sceneIndex = game.scenario.scenes.length - 1;
  const fin = game.handleGmAction('gmHost', { kind: 'finish', linePlayerId: 'pB', text: '乙线的灯塔熄灭了。' });
  assert.equal(fin.finished, true);
  assert.equal(lineB.finished, true);
  assert.equal(lineB.interlude && lineB.interlude.status, 'pending', 'B 线终幕触发自己的幕间');
  assert.equal(lineB.interlude.final, true);
  assert.equal(lineA.finished, false, 'A 的线不受 B 结局影响');
  assert.equal(lineA.interlude, null);
  assert.ok(lineA.suggestions.length >= 2, 'A 仍有下一轮选项');
  const stillBFree = await game.handleAction('pA', '我继续在码头查看');
  assert.equal(stillBFree.entries[0].type, 'player');
  assert.equal(lineA.finished, false);

  const rb = game.handleInterlude('pB', 'skip', { rng: () => 0 });
  assert.equal(rb.done, true);
  assert.equal(rb.finished, true);
  assert.deepEqual(rb.suggestions, [], '已结束的线不再给选项');
  assert.equal(lineB.interlude.status, 'done');
  assert.equal(twoLinesFinished(game), false, '只有 B 线结束，整场仍在进行');

  // 人类守密人模式：GM 可选择目标线操作；公共旁白发全体
  const g2 = new RoomGame({ scenario: clone(BUILTIN_SCENARIO), mode: 'human', settings: { useAI: false }, apiKey: '', hasKey: false });
  g2.start([
    { playerId: 'p1', name: '乙', isHost: false, isGM: false, character: makeChar('周澜') },
    { playerId: 'p2', name: '丙', isHost: false, isGM: false, character: makeChar('陈屿') },
  ]);
  const l1 = g2.lineOf('p1');
  const l2 = g2.lineOf('p2');
  // 公共旁白：写入两条线
  const bc = g2.handleGmAction('gmHost', { kind: 'narrate', text: '远处传来一声钟响。', broadcast: true });
  assert.deepEqual(Object.keys(bc.targets).sort(), ['p1', 'p2']);
  assert.ok(l1.log.some((e) => e.text === '远处传来一声钟响。'));
  assert.ok(l2.log.some((e) => e.text === '远处传来一声钟响。'));

  // 只对 p1 推进：p1 幕间待结算，p2 仍第一幕
  g2.handleGmAction('gmHost', { kind: 'advance', linePlayerId: 'p1' });
  assert.equal(l1.sceneIndex, 1);
  assert.ok(l1.interlude && l1.interlude.status === 'pending');
  assert.equal(l2.sceneIndex, 0);
  assert.equal(l2.interlude, null);
  assert.throws(() => g2.handleGmAction('gmHost', { kind: 'narrate', linePlayerId: 'p1', text: '待结算时不能旁白' }), /请先完成幕间成长结算/);
  // 对 p2 检定：只进入 p2 的日志/角色
  const chk = g2.handleGmAction('gmHost', { kind: 'check', linePlayerId: 'p2', skill: '侦查', difficulty: 'regular' });
  assert.ok(chk.entries.some((e) => e.type === 'check' && e.meta.actorName === '丙' && /侦查检定/.test(e.text)));
  assert.equal(l2.log.some((e) => e.type === 'check' && e.meta.kind === 'skill'), true);
  assert.equal(l1.log.some((e) => e.type === 'check' && e.meta.kind === 'skill'), false, 'GM 对 p2 的技能检定不串入 p1 的线');
  // 推进后回退 p1：仅回退 p1 的幕间/场景，选项恢复
  const rw = g2.handleGmAction('gmHost', { kind: 'rewind', linePlayerId: 'p1' });
  assert.equal(rw.finished, false);
  assert.equal(l1.sceneIndex, 0);
  assert.equal(l1.interlude, null);
  assert.ok(l1.suggestions.length >= 2);
  assert.equal(l2.sceneIndex, 0);
  // 单独结束 p2：l1 仍可继续
  g2.handleGmAction('gmHost', { kind: 'finish', linePlayerId: 'p2', text: '丙线的结局。' });
  assert.equal(l2.finished, true);
  assert.equal(l1.finished, false);
  const act = await g2.handleAction('p1', '我四处看看');
  assert.equal(act.entries[0].type, 'player');
});

function twoLinesFinished(game) {
  return Object.values(game.session.lines).every((l) => l.finished);
}

/* ============================== 协议 / Hub ============================== */

test('RoomHub：room:interlude 校验成员并转发给上层意图；GM 不能发送', () => {
  const sent = [];
  const intents = [];
  const hub = new RoomHub({
    send: (clientId, msg) => sent.push({ clientId, msg }),
    onGameIntent: (roomCode, clientId, playerId, msg) => intents.push({ roomCode, clientId, playerId, msg }),
  });
  const room = hub.createRoom({ code: '654321', hostToken: 'tok', mode: 'ai', scenario: clone(BUILTIN_SCENARIO) });
  room.phase = 'playing';
  room.members.push({ playerId: 'p1', name: '甲', clientId: 'c1', online: true, isHost: false, isGM: false, ready: true, character: makeChar('林默') });
  hub.conns.set('c1', { roomCode: '654321', playerId: 'p1' });
  hub.handleClient('c1', { t: 'room:interlude', mode: 'roll' });
  assert.deepEqual(intents[0].msg, { t: 'room:interlude', mode: 'roll' });
  assert.equal(intents[0].playerId, 'p1');
  hub.handleClient('c1', { t: 'room:interlude', mode: 'bogus' });
  assert.deepEqual(intents[1].msg, { t: 'room:interlude', mode: 'roll' }, '未知 mode 归一化为 roll');

  // GM 发送被拒
  room.members[0].isGM = true;
  hub.handleClient('c1', { t: 'room:interlude', mode: 'skip' });
  assert.equal(intents.length, 2);
  assert.ok(sent.some((x) => x.msg.t === 'room:error' && x.msg.code === 'BAD_STATE'));

  // 大厅阶段被拒
  room.members[0].isGM = false;
  room.phase = 'lobby';
  hub.handleClient('c1', { t: 'room:interlude', mode: 'skip' });
  assert.equal(intents.length, 2);
  assert.equal(sent.filter((x) => x.msg.t === 'room:error' && x.msg.code === 'BAD_STATE').length >= 2, true);
});

test('协议：guestInterludePublic 只保留公开进展；旧存档无 interlude 字段时 findGame 自动兜底', () => {
  const il = {
    id: 'il_x', sceneIndex: 1, sceneName: '第二幕', nextSceneIndex: 2, nextSceneName: '第三幕', final: false,
    status: 'pending', pending: ['p1'], settled: ['p2'],
    byPlayer: { p1: { name: '甲', skills: [{ name: '侦查', value: 70 }], result: null }, p2: { name: '乙', skills: [{ name: '聆听', value: 55 }], result: { skills: [], recovery: {} } } },
  };
  const pub = P.guestInterludePublic(il);
  assert.deepEqual(Object.keys(pub).sort(), ['final', 'id', 'nextSceneIndex', 'nextSceneName', 'pending', 'sceneIndex', 'sceneName', 'settled', 'status', 'total']);
  assert.equal(JSON.stringify(pub).includes('byPlayer'), false);
  assert.equal(JSON.stringify(pub).includes('skills'), false);
  assert.equal(pub.total, 2);

  const { store, cleanup } = freshStore();
  try {
    const g = games.createGame(store, { scenarioId: 'builtin-fog-lighthouse', characterId: 'builtin-linmo' });
    delete g.interlude;
    delete g.interludeLogMark;
    g.suggestions = [];
    const got = games.findGame(store, g.id);
    assert.equal(got.interlude, null);
    assert.equal(got.interludeLogMark, 0);
    assert.ok(got.suggestions.length >= 2, '旧存档进行中缺选项应自动补齐');
  } finally {
    cleanup();
  }
});
