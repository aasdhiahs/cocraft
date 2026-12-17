'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const dice = require('../engine/dice.cjs');
const coc = require('../engine/coc.cjs');

/** 依次返回给定值的确定性 rng（用于注入测试） */
function seq(values) {
  let i = 0;
  return () => values[i++ % values.length];
}

test('骰子表达式：4d6k3 取高', () => {
  const r = dice.roll('4d6k3', seq([0, 1, 2, 3]));
  assert.deepEqual(r.detail[0].rolls, [1, 2, 3, 4]);
  assert.deepEqual(r.detail[0].kept, [2, 3, 4]);
  assert.equal(r.total, 9);
});

test('骰子表达式：2d6+2 与 1d100', () => {
  assert.equal(dice.roll('2d6+2', seq([5, 5])).total, 14);
  assert.equal(dice.roll('1d100', seq([99])).total, 100);
  assert.equal(dice.roll('1d6+1d4-1', seq([5, 3])).total, 9);
  assert.throws(() => dice.parseExpr('abc'));
});

test('rollD100：基础 / 奖励 / 惩罚 / 00+0=100', () => {
  assert.equal(dice.rollD100({}, seq([5, 0])).value, 5);
  assert.equal(dice.rollD100({}, seq([0, 0])).value, 100);
  // units=5, tens=[9,1] → 95 与 15；奖励取小、惩罚取大
  assert.equal(dice.rollD100({ bonus: 1 }, seq([5, 9, 1])).value, 15);
  assert.equal(dice.rollD100({ penalty: 1 }, seq([5, 9, 1])).value, 95);
  // 奖励与惩罚抵消
  assert.equal(dice.rollD100({ bonus: 1, penalty: 1 }, seq([5, 9])).value, 95);
});

test('检定等级判定：边界全覆盖', () => {
  assert.equal(coc.grade(1, 50), 'critical');
  assert.equal(coc.grade(10, 50), 'extreme');
  assert.equal(coc.grade(11, 50), 'hard');
  assert.equal(coc.grade(25, 50), 'hard');
  assert.equal(coc.grade(26, 50), 'regular');
  assert.equal(coc.grade(50, 50), 'regular');
  assert.equal(coc.grade(51, 50), 'fail');
  assert.equal(coc.grade(95, 50), 'fail');
  assert.equal(coc.grade(96, 50), 'fumble');
  assert.equal(coc.grade(100, 50), 'fumble');
  // 技能值 < 50 时只有 100 才大失败
  assert.equal(coc.grade(96, 49), 'fail');
  assert.equal(coc.grade(99, 49), 'fail');
  assert.equal(coc.grade(100, 49), 'fumble');
  assert.equal(coc.grade(1, 1), 'critical');
});

test('技能检定：难度门槛与大成功/大失败', () => {
  const ch = { skills: [{ name: '侦查', value: 60 }] };
  const stub = (v) => () => ({ value: v, units: 0, tens: [0], bonus: 0, penalty: 0 });
  const regular = coc.check(ch, { skill: '侦查' }, stub(47));
  assert.equal(regular.level, 'regular');
  assert.equal(regular.passed, true);
  assert.equal(regular.skillValue, 60);
  const hardCheck = coc.check(ch, { skill: '侦查', difficulty: 'hard' }, stub(47));
  assert.equal(hardCheck.passed, false);
  assert.equal(coc.check(ch, { skill: '侦查', difficulty: 'hard' }, stub(25)).passed, true);
  assert.equal(coc.check(ch, { skill: '侦查', difficulty: 'extreme' }, stub(12)).passed, true);
  assert.equal(coc.check(ch, { skill: '侦查', difficulty: 'extreme' }, stub(13)).passed, false);
  assert.equal(coc.check(ch, { skill: '侦查' }, stub(1)).level, 'critical');
  assert.equal(coc.check(ch, { skill: '侦查' }, stub(96)).level, 'fumble');
  assert.equal(coc.check(ch, { skill: '侦查', difficulty: 'hard' }, stub(96)).passed, false);
});

test('技能值来源：角色卡 / 基础值 / 默认', () => {
  assert.equal(coc.skillValueOf({ skills: [{ name: '侦查', value: 70 }] }, '侦查').value, 70);
  assert.equal(coc.skillValueOf({ DEX: 65 }, '闪避').value, 32);
  assert.equal(coc.skillValueOf({ EDU: 80 }, '母语').value, 80);
  assert.equal(coc.skillValueOf({}, '聆听').value, 20);
  assert.equal(coc.skillValueOf({}, '自定义技能').value, 20);
});

test('派生属性：HP / MP / SAN', () => {
  const d = coc.derive({ CON: 55, SIZ: 50, POW: 65, STR: 40, DEX: 65, EDU: 75 });
  assert.equal(d.hpMax, 10);
  assert.equal(d.mpMax, 13);
  assert.equal(d.sanStart, 65);
  assert.equal(coc.derive({ CON: 50, SIZ: 55, POW: 50 }).hpMax, 10); // 10.5 → 10
});

test('理智检定：成功/失败/大失败与单次损失≥5', () => {
  const ch = { san: 60 };
  const ok = coc.sanCheck(ch, { successLoss: '1', failLoss: '1d6' }, () => ({ value: 30 }));
  assert.equal(ok.success, true);
  assert.equal(ok.loss, 1);
  assert.equal(ok.sanAfter, 59);
  assert.equal(ok.bout, false);

  const bad = coc.sanCheck({ san: 60 }, { successLoss: '1', failLoss: '5' }, () => ({ value: 88 }));
  assert.equal(bad.success, false);
  assert.equal(bad.loss, 5);
  assert.equal(bad.sanAfter, 55);
  assert.equal(bad.bout, true);

  const fumble = coc.sanCheck({ san: 99 }, { successLoss: '0', failLoss: '2' }, () => ({ value: 100 }));
  assert.equal(fumble.success, false);
  assert.equal(fumble.loss, 2);

  const zero = coc.sanCheck({ san: 40 }, { successLoss: '0', failLoss: '1' }, () => ({ value: 10 }));
  assert.equal(zero.loss, 0);
  assert.equal(zero.sanAfter, 40);
});

test('角色卡默认技能与随机属性范围', () => {
  const skills = coc.defaultSkills({ DEX: 60, EDU: 70 });
  assert.equal(skills.find((s) => s.name === '闪避').value, 30);
  assert.equal(skills.find((s) => s.name === '母语').value, 70);
  const attrs = coc.rollCharacteristics(seq([3, 3, 3, 3, 3]));
  for (const k of ['STR', 'DEX', 'CON', 'APP', 'POW', 'INT', 'SIZ', 'EDU']) {
    assert.ok(attrs[k] >= 15 && attrs[k] <= 90, k + '=' + attrs[k]);
  }
});
