'use strict';
/**
 * 骰子表达式解析与掷骰（确定性可审计）。支持：
 *   NdM、NdM+K、NdM-K、4d6k3（取高）、4d6kl2（取低）、常量、多段相加
 *   d100 奖励/惩罚骰：rollD100({bonus, penalty})
 */
const crypto = require('node:crypto');

function randInt(max) {
  return crypto.randomInt(0, max);
}

function parseExpr(expr) {
  const s = String(expr == null ? '' : expr).replace(/\s+/g, '').toLowerCase();
  if (!s) throw new Error('骰子表达式为空');
  const tokens = s.match(/[+-]?[^+-]+/g);
  if (!tokens) throw new Error('无法解析骰子表达式: ' + expr);
  const terms = [];
  for (const raw of tokens) {
    let t = raw;
    let sign = 1;
    if (t[0] === '+') t = t.slice(1);
    else if (t[0] === '-') {
      sign = -1;
      t = t.slice(1);
    }
    let m;
    if ((m = t.match(/^(\d*)d(\d+)(?:k([hl]?)(\d*))?$/))) {
      const count = m[1] ? parseInt(m[1], 10) : 1;
      const sides = parseInt(m[2], 10);
      let keep = null;
      let keepMode = 'h';
      if (m[3] !== undefined || m[4]) {
        keepMode = m[3] === 'l' ? 'l' : 'h';
        keep = m[4] ? parseInt(m[4], 10) : 1;
      }
      if (count < 1 || count > 200) throw new Error('骰子数量超出范围: ' + raw);
      if (sides < 2 || sides > 10000) throw new Error('骰子面数超出范围: ' + raw);
      if (keep != null && (keep < 1 || keep > count)) throw new Error('取高/取低数量不合法: ' + raw);
      terms.push({ type: 'dice', count, sides, keep, keepMode, sign });
    } else if (/^\d+$/.test(t)) {
      terms.push({ type: 'const', value: parseInt(t, 10), sign });
    } else {
      throw new Error('无法解析骰子表达式片段: ' + raw);
    }
  }
  return terms;
}

/** 掷表达式。rng(max) 返回 [0, max) 的整数，默认真实随机（可注入用于测试）。 */
function roll(expr, rng = randInt) {
  const terms = parseExpr(expr);
  const detail = [];
  let total = 0;
  for (const t of terms) {
    if (t.type === 'const') {
      detail.push({ kind: 'const', value: t.value, sign: t.sign });
      total += t.sign * t.value;
      continue;
    }
    const rolls = [];
    for (let i = 0; i < t.count; i++) rolls.push(1 + rng(t.sides));
    let kept = rolls.slice();
    if (t.keep != null && t.keep < t.count) {
      const sorted = [...rolls].sort((a, b) => a - b);
      kept = t.keepMode === 'l' ? sorted.slice(0, t.keep) : sorted.slice(t.count - t.keep);
    }
    const sub = kept.reduce((a, b) => a + b, 0);
    detail.push({ kind: 'dice', count: t.count, sides: t.sides, rolls, kept, sign: t.sign });
    total += t.sign * sub;
  }
  return { expr: String(expr), total, detail };
}

/** 格式化掷骰详情为可读文本，例如 "2d6+2 → 9（[4,3] + 2）" */
function formatRoll(result) {
  const parts = [];
  for (const d of result.detail) {
    if (d.kind === 'const') {
      parts.push((d.sign < 0 ? ' - ' : parts.length ? ' + ' : '') + d.value);
    } else {
      const sign = d.sign < 0 ? ' - ' : parts.length ? ' + ' : '';
      const keptTxt = d.kept.length < d.rolls.length ? `，取 [${d.kept.join(',')}]` : '';
      parts.push(`${sign}${d.count}d${d.sides}（[${d.rolls.join(',')}]${keptTxt}）`);
    }
  }
  return `${result.expr} → ${result.total}（${parts.join('')}）`;
}

/**
 * 掷 d100，支持奖励骰/惩罚骰（CoC 7th）：
 * 多掷十位骰，奖励取使结果更优（更小）者，惩罚取更差（更大）者；00+0 记为 100。
 */
function rollD100({ bonus = 0, penalty = 0 } = {}, rng = randInt) {
  const net = (bonus | 0) - (penalty | 0);
  const units = rng(10);
  const n = 1 + Math.abs(net);
  const tens = [];
  for (let i = 0; i < n; i++) tens.push(rng(10));
  const valueOf = (t) => {
    const v = t * 10 + units;
    return v === 0 ? 100 : v;
  };
  const vals = tens.map(valueOf);
  const value = net > 0 ? Math.min(...vals) : net < 0 ? Math.max(...vals) : vals[0];
  return {
    value,
    units,
    tens,
    bonus: net > 0 ? net : 0,
    penalty: net < 0 ? -net : 0,
    candidates: vals,
  };
}

module.exports = { randInt, parseExpr, roll, formatRoll, rollD100 };
