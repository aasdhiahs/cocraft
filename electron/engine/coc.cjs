'use strict';
/**
 * CoC 7th 确定性规则引擎：派生属性、技能检定、理智检定、技能成长。
 * 所有随机结果由 dice.cjs 产生；AI 永远不参与数值计算。
 */
const dice = require('./dice.cjs');

/** 常见技能基础值（CoC 7th 简表；闪避与母语为派生值，见 skillBase） */
const SKILL_BASES = {
  会计: 5, 人类学: 1, 估价: 5, 考古学: 1, 取悦: 15, 攀爬: 20, '计算机使用': 5, 信用评级: 0,
  克苏鲁神话: 0, 乔装: 5, 闪避: null, '驾驶(汽车)': 20, 电气维修: 10, 话术: 5, '格斗(斗殴)': 25,
  '射击(手枪)': 20, 急救: 30, 历史: 5, 恐吓: 15, 跳跃: 20, 母语: null, 法律: 5, 图书馆使用: 20,
  聆听: 20, 锁匠: 1, 机械维修: 10, 医学: 1, 博物学: 10, 导航: 10, 神秘学: 5, 操作重型机械: 1,
  说服: 10, 精神分析: 1, 心理学: 10, 骑术: 5, 科学: 1, 妙手: 10, 侦查: 25, 潜行: 20, 生存: 10,
  游泳: 20, 投掷: 20, 追踪: 10, 外语: 1, 爆破: 1, 催眠: 1, 炮术: 10,
};

const SKILL_LIST = Object.keys(SKILL_BASES);

const CHARACTERISTICS = [
  { key: 'STR', label: '力量' }, { key: 'DEX', label: '敏捷' }, { key: 'INT', label: '智力' },
  { key: 'CON', label: '体质' }, { key: 'APP', label: '外貌' }, { key: 'POW', label: '意志' },
  { key: 'SIZ', label: '体型' }, { key: 'EDU', label: '教育' },
];

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function num(v, dflt = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : dflt;
}

/** 派生属性：HP=(CON+SIZ)/10，MP=POW/5，SAN 初始=POW */
function derive(c) {
  const a = c || {};
  const hpMax = Math.max(1, Math.floor((num(a.CON, 50) + num(a.SIZ, 50)) / 10));
  const mpMax = Math.max(1, Math.floor(num(a.POW, 50) / 5));
  const sanStart = clamp(num(a.POW, 50), 0, 99);
  const mov = num(a.STR, 50) < num(a.SIZ, 50) && num(a.DEX, 50) < num(a.SIZ, 50) ? 7 : num(a.DEX, 50) < num(a.SIZ, 50) ? 8 : 9;
  const build = num(a.STR, 50) + num(a.SIZ, 50) >= 180 ? 2 : num(a.STR, 50) + num(a.SIZ, 50) >= 165 ? 1 : num(a.STR, 50) + num(a.SIZ, 50) >= 125 ? 0 : -1;
  return { hpMax, mpMax, sanStart, mov, build };
}

/** 技能基础值（闪避=DEX/2，母语=EDU，未知技能返回 null） */
function skillBase(skillName, character) {
  const name = String(skillName || '').trim();
  if (!(name in SKILL_BASES)) return null;
  if (name === '闪避') return Math.floor(num(character && character.DEX, 50) / 2);
  if (name === '母语') return num(character && character.EDU, 50);
  return SKILL_BASES[name];
}

/** 取角色技能值：优先角色卡上的技能表，其次基础值，未知技能按 20 计 */
function skillValueOf(character, skillName) {
  const name = String(skillName || '').trim();
  const list = Array.isArray(character && character.skills) ? character.skills : [];
  let hit = list.find((s) => s && String(s.name).trim() === name);
  if (!hit) hit = list.find((s) => s && s.name && (String(s.name).includes(name) || name.includes(String(s.name))));
  if (hit && Number.isFinite(Number(hit.value))) {
    return { value: clamp(Math.round(Number(hit.value)), 0, 999), source: 'sheet' };
  }
  const base = skillBase(name, character);
  if (base != null) return { value: base, source: 'base' };
  return { value: 20, source: 'default' };
}

/**
 * 判定成功等级（严格按 CoC 7th）：
 * 01 大成功；大失败：技能值≥50 时 96–100，<50 时仅 100；
 * 极难 ≤ 1/5，困难 ≤ 1/2，常规 ≤ 技能值，否则失败。
 */
function grade(value, skillValue) {
  const v = Math.round(value);
  const sv = Math.max(0, Math.round(skillValue));
  if (v <= 1) return 'critical';
  if (sv >= 50 ? v >= 96 : v === 100) return 'fumble';
  if (sv > 0 && v <= Math.floor(sv / 5)) return 'extreme';
  if (sv > 0 && v <= Math.floor(sv / 2)) return 'hard';
  if (v <= sv) return 'regular';
  return 'fail';
}

const LEVEL_RANK = { fumble: 0, fail: 1, regular: 2, hard: 3, extreme: 4, critical: 5 };
const LEVEL_LABEL = { critical: '大成功', extreme: '极难成功', hard: '困难成功', regular: '常规成功', fail: '失败', fumble: '大失败' };
const DIFFICULTY_LABEL = { regular: '常规', hard: '困难', extreme: '极难' };
const DIFFICULTY_REQUIRED = { regular: 2, hard: 3, extreme: 4 };

/**
 * 技能检定。opts: {skill, difficulty:'regular'|'hard'|'extreme', bonus, penalty}
 * 返回完整可审计结果；rollFn 可注入以测试。
 */
function check(character, opts = {}, rollFn = dice.rollD100) {
  const skill = String(opts.skill || '侦查').trim();
  const difficulty = DIFFICULTY_REQUIRED[opts.difficulty] ? opts.difficulty : 'regular';
  const { value: skillValue, source } = opts.skillValue != null
    ? { value: Number(opts.skillValue), source: 'override' }
    : skillValueOf(character, skill);
  const bonus = clamp(Math.round(num(opts.bonus, 0)), 0, 2);
  const penalty = clamp(Math.round(num(opts.penalty, 0)), 0, 2);
  const roll = rollFn({ bonus, penalty });
  const level = grade(roll.value, skillValue);
  const passed = LEVEL_RANK[level] >= DIFFICULTY_REQUIRED[difficulty];
  const bonusText = bonus ? `（${bonus} 颗奖励骰）` : penalty ? `（${penalty} 颗惩罚骰）` : '';
  return {
    kind: 'skill',
    skill,
    skillValue,
    skillSource: source,
    difficulty,
    difficultyLabel: DIFFICULTY_LABEL[difficulty],
    roll: roll.value,
    level,
    levelLabel: LEVEL_LABEL[level],
    passed,
    bonus,
    penalty,
    text: `【${skill}检定·${DIFFICULTY_LABEL[difficulty]}】d100 = ${roll.value} / 技能 ${skillValue}${bonusText} → ${LEVEL_LABEL[level]}`,
  };
}

/**
 * 理智检定：d100 ≤ 当前 SAN 成功（100 恒失败）。
 * opts: {successLoss:'0'|'1'|'1d3'..., failLoss:'1d6'...}
 * 单次损失 ≥5 时 bout=true（触发智力检定/疯狂）。
 */
function sanCheck(character, opts = {}, rollFn = dice.rollD100) {
  const sanBefore = clamp(Math.round(num(character && character.san, 50)), 0, 99);
  const successLossExpr = String(opts.successLoss == null ? '1' : opts.successLoss);
  const failLossExpr = String(opts.failLoss == null ? '1d6' : opts.failLoss);
  const roll = rollFn({});
  const fumble = roll.value === 100;
  const success = !fumble && roll.value <= sanBefore;
  const expr = success ? successLossExpr : failLossExpr;
  const r = dice.roll(expr);
  const loss = Math.max(0, r.total);
  const sanAfter = clamp(sanBefore - loss, 0, 99);
  return {
    kind: 'san',
    roll: roll.value,
    sanBefore,
    sanAfter,
    success,
    lossExpr: expr,
    loss,
    bout: loss >= 5,
    dropped: sanBefore - sanAfter,
    text: `【理智检定】d100 = ${roll.value} / SAN ${sanBefore} → ${success ? '成功' : '失败'}，理智损失 ${loss}${loss >= 5 ? '（单次损失≥5，触发智力检定）' : ''}（SAN ${sanBefore} → ${sanAfter}）`,
  };
}

/** 技能成长检定：d100 > 当前值（或 >95）则成长 1d10 */
function improvementCheck(skillValue, rollFn = dice.rollD100, rng) {
  const value = clamp(Math.round(num(skillValue, 20)), 0, 99);
  const roll = rollFn({}, rng);
  const improved = roll.value > value || roll.value > 95;
  const gain = improved ? dice.roll('1d10', rng).total : 0;
  return {
    roll: roll.value,
    from: value,
    to: clamp(value + gain, 0, 99),
    improved,
    gain,
    text: improved ? `d100 = ${roll.value} > ${value}，成长 +${gain}（${value} → ${clamp(value + gain, 0, 99)}）` : `d100 = ${roll.value} ≤ ${value}，未成长`,
  };
}

/** 以 3d6×5 / (2d6+6)×5 随机生成八项属性 */
function rollCharacteristics(rng) {
  const out = {};
  for (const k of ['STR', 'DEX', 'CON', 'APP', 'POW']) out[k] = dice.roll('3d6', rng).total * 5;
  for (const k of ['INT', 'SIZ', 'EDU']) out[k] = (dice.roll('2d6', rng).total + 6) * 5;
  return out;
}

/** 自动补齐未列出的常见技能（按基础值），用于新建角色卡 */
function defaultSkills(character) {
  const present = new Set((character.skills || []).map((s) => s.name));
  const skills = (character.skills || []).slice();
  for (const name of SKILL_LIST) {
    if (present.has(name)) continue;
    const base = skillBase(name, character);
    if (base != null) skills.push({ name, value: base });
  }
  return skills;
}

module.exports = {
  SKILL_BASES, SKILL_LIST, CHARACTERISTICS, LEVEL_RANK, LEVEL_LABEL, DIFFICULTY_LABEL,
  derive, skillBase, skillValueOf, grade, check, sanCheck, improvementCheck, rollCharacteristics, defaultSkills, clamp,
};
