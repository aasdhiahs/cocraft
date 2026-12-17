'use strict';
/**
 * 离线「模板守秘人」：未配置 LLM 或断网时依然可玩的确定性主持人。
 * 规则引擎负责检定；本模块只做关键词意图识别 + 场景推进 + 叙事模板。
 */
const crypto = require('node:crypto');
const coc = require('./coc.cjs');

function newEntry(type, text, meta) {
  const e = { id: 'e_' + crypto.randomUUID().slice(0, 8), t: Date.now(), type, text };
  if (meta) e.meta = meta;
  return e;
}

/** 技能 → 触发关键词（按优先级排序，命中多个时优先匹配本幕未发现线索所需的技能） */
const SKILL_KEYWORDS = [
  ['侦查', ['侦查', '观察', '搜索', '搜查', '查看', '检查', '翻找', '寻找', '找找', '打量', '环顾', '审视', '细看', '查看']],
  ['聆听', ['聆听', '偷听', '侧耳', '听一听', '听听', '倾听']],
  ['图书馆使用', ['图书馆', '查阅', '查资料', '资料', '文献', '档案', '日志', '翻书']],
  ['心理学', ['心理学', '察言观色', '读心', '判断他', '判断她', '神色', '表情', '动机']],
  ['说服', ['说服', '劝说', '谈判', '请求', '讲道理']],
  ['话术', ['话术', '忽悠', '糊弄', '套话']],
  ['恐吓', ['恐吓', '威胁', '逼问', '吓唬']],
  ['取悦', ['取悦', '讨好', '卖萌']],
  ['潜行', ['潜行', '偷偷', '躲藏', '躲起来', '跟踪', '摸过去', '蹑手蹑脚']],
  ['锁匠', ['撬锁', '开锁', '锁匠', '撬开', '铁柜', '上锁', '锁孔']],
  ['攀爬', ['攀爬', '爬上', '爬到', '翻墙']],
  ['跳跃', ['跳跃', '跳过', '跃过']],
  ['投掷', ['投掷', '扔过去', '丢过去']],
  ['急救', ['急救', '包扎', '止血']],
  ['医学', ['医学', '诊断', '解剖']],
  ['神秘学', ['神秘学', '仪式', '咒语', '符咒', '符号', '印记', '法阵', '刻痕']],
  ['历史', ['历史', '古籍', '年代', '典故']],
  ['计算机使用', ['电脑', '计算机', '黑进', '网络', '数据库']],
  ['机械维修', ['机械', '机器', '修理', '维修', '拆开']],
  ['电气维修', ['电路', '电线', '电气', '配电']],
  ['博物学', ['博物', '植物', '动物', '标本']],
  ['驾驶', ['开车', '驾驶', '发动汽车']],
  ['格斗', ['攻击', '格斗', '搏斗', '打过去', '出拳', '揍']],
  ['射击', ['开枪', '射击']],
  ['闪避', ['闪避', '躲开', '避开']],
];

const ADVANCE_RE = /(前往下一幕|坚持离开|下一幕|离开这里|继续前进|走向下一|走向灯塔|走进灯塔|上楼|上塔)/;
const FINISH_HINT = '走到最后';

function addStatus(character, status) {
  if (!Array.isArray(character.statuses)) character.statuses = [];
  if (!character.statuses.includes(status)) character.statuses.push(status);
}

function findUnfound(session, scene) {
  return (scene.clues || []).filter((c) => !session.cluesFound.includes(c.id));
}

function allCluesFound(session, scene) {
  return findUnfound(session, scene).length === 0;
}

/**
 * 每回合 2–4 条可直接提交的行动选项（进行中必须非空，结束返回 []）：
 * - 未发现线索只使用玩家可见的 skill / hint，绝不拼接线索 name / 揭示 text；
 * - 保持原有可被 act 正确承接的写法：`用【技能】提示`、`前往下一幕：…`、`走到最后`；
 * - 单条最多 32 字，去重，最多 4 条。
 */
function suggestionsFor(session, scenario) {
  if (!session || session.finished) return [];
  const scenes = scenario && Array.isArray(scenario.scenes) ? scenario.scenes : [];
  const scene = scenes[session.sceneIndex];
  if (!scene) {
    // 进行中即使场景缺失也给 2–4 条可直发兜底选项（只有已结束才允许为空）
    return ['环顾四周，留意周围的动静', '停下来整理一下目前的线索', '和身边的人交换一下看法'];
  }
  const out = [];
  const push = (raw) => {
    const text = Array.from(String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim()).slice(0, 32).join('');
    if (text && !out.includes(text)) out.push(text);
  };
  const unfound = findUnfound(session, scene);
  for (const c of unfound.slice(0, 3)) {
    const skill = c.skill || '侦查';
    const prefix = `用【${skill}】`;
    const remain = Math.max(4, 32 - Array.from(prefix).length);
    const hint = Array.from(String(c.hint || `调查${c.name || '周围'}`).replace(/\s+/g, ' ').trim()).slice(0, remain).join('');
    push(prefix + hint);
  }
  const next = scenes[session.sceneIndex + 1];
  if (next) {
    push(`前往下一幕：${String(next.name || '').replace(/^第.+?幕\s*[·・]?\s*/, '')}`);
  } else {
    push(FINISH_HINT);
  }
  const fillers = [
    '用【侦查】再仔细检查一遍周围',
    '停下来整理一下目前的线索',
    '和身边的人交换一下看法',
    '用【聆听】安静听一会儿四周的动静',
  ];
  for (const f of fillers) {
    if (out.length >= 3) break;
    push(f);
  }
  return out.slice(0, 4);
}

const SAN_LOSS_FLAVOR = [
  '一阵寒意顺着脊椎爬上来，你花了很大力气才没有当场失态。',
  '你的呼吸滞了一拍，眼前的景象在视网膜上停留得太久了。',
  '有什么东西轻轻擦过你的理智边缘，像冰水漫过脚踝。',
];

function sanitizePlayerText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 300);
}

/** 是否只有「模组简介」素材（爬取条目没有完整正文） */
function isIntroOnlyScenario(scenario, scene) {
  const sc = scenario || {};
  const src = sc.source || {};
  if (src.onlyIntro) return true;
  if (src.type !== 'crawl') return false;
  const scenes = Array.isArray(sc.scenes) ? sc.scenes : [];
  const cur = scene || scenes[0] || {};
  return scenes.length === 1 && (/模组简介|简介/.test(String(cur.name || '')) || !(cur.clues || []).length);
}

/**
 * 进入某一幕：输出场景叙述（第一幕正文即首条剧情事件；不再把 scenario.intro 塞进叙事流）、
 * 触发入场 SAN 检定、返回条目数组（多人时对 opts.characters 全员检定）。
 * 仅含模组简介的爬取条目会追加一条明确的系统提示，避免把简介伪装成正文。
 */
function enterScene(session, scenario, index, opts = {}) {
  const entries = [];
  const scene = scenario.scenes[index];
  if (!scene) return entries;
  const body = `${scene.name}\n\n${scene.description}${scene.atmosphere ? '\n\n' + scene.atmosphere : ''}`;
  const introOnly = !!opts.first && isIntroOnlyScenario(scenario, scene);
  entries.push(newEntry('gm', body, { sceneIntro: true, sceneName: scene.name, ...(introOnly ? { introOnly: true } : {}) }));
  if (introOnly) {
    entries.push(newEntry('system', '当前条目为模组简介，完整正文请导入；AI 守密人可据此即兴铺开，离线模板守秘会继续推进。', { introOnly: true }));
    if (typeof session.introOnly === 'boolean') session.introOnly = true;
  }
  if (!session.visited.includes(scene.id)) session.visited.push(scene.id);
  const chars = Array.isArray(opts.characters) && opts.characters.length ? opts.characters : [opts.character || session.character];
  const sc = scene.sanCheck;
  if (sc && sc.enter) {
    for (const ch of chars) {
      if (!ch) continue;
      const r = coc.sanCheck(ch, { successLoss: sc.successLoss, failLoss: sc.failLoss });
      ch.san = r.sanAfter;
      entries.push(newEntry('check', chars.length > 1 ? `【${ch.name || '调查员'}】${r.text}` : r.text, {
        kind: 'san', actorName: ch.name, passed: r.success, roll: r.roll, sanBefore: r.sanBefore, sanAfter: r.sanAfter, loss: r.loss, level: r.success ? 'regular' : 'fail',
      }));
      if (r.loss > 0) {
        entries.push(newEntry('gm', `${chars.length > 1 ? ch.name + '：' : ''}${SAN_LOSS_FLAVOR[session.turn % SAN_LOSS_FLAVOR.length]}（理智 -${r.loss}，当前 SAN ${r.sanAfter}）`));
      }
      if (r.bout) {
        addStatus(ch, '理智冲击（需智力检定）');
        entries.push(newEntry('system', `${chars.length > 1 ? ch.name + '：' : ''}单次理智损失 ≥5：需要进行智力检定，以确认是否陷入临时疯狂。（示例版仅作状态标记）`));
      }
    }
  }
  return entries;
}

const SUCCESS_FLAVOR = [
  '你的【{skill}】检定通过了，一些被忽略的细节浮了出来。',
  '运气站在你这边——【{skill}】成功，你看清了某些东西。',
  '你屏住呼吸，把注意力压到极处。【{skill}】没有辜负你。',
];
const FAIL_FLAVOR = [
  '很遗憾，这次【{skill}】没有帮上忙。',
  '你试了试，却一无所获——也许该换个角度再来一次。',
  '你看得不够真切。雾气、霉味和心跳声一起干扰着你。',
];

/** 核心：处理玩家一次行动，返回 {entries, suggestions}，并直接修改 session
 *  opts.character：行动者角色卡（多人时传入；缺省取 session.character，单人旧调用零改动） */
function act(session, scenario, text, opts = {}) {
  const entries = [];
  const actor = opts.character || session.character;
  const input = sanitizePlayerText(text);
  if (session.finished) {
    entries.push(newEntry('system', '本局已经结束。可以回到首页开始新的一局，或读取之前的存档。'));
    return { entries, suggestions: [] };
  }
  if (!input) {
    entries.push(newEntry('system', '请描述你要采取的行动。'));
    return { entries, suggestions: suggestionsFor(session, scenario) };
  }
  const scene = scenario.scenes[session.sceneIndex];
  if (!scene) return { entries, suggestions: [] };
  const unfound = findUnfound(session, scene);
  const allFound = unfound.length === 0;

  // 1) 推进 / 离开
  if (ADVANCE_RE.test(input) || input === FINISH_HINT) {
    if (!allFound && !input.includes('坚持离开')) {
      const leftSkills = [...new Set(unfound.map((c) => c.skill || '侦查'))].join('、');
      entries.push(newEntry('gm', `你环顾四周，总觉得还有东西没有看清——本幕还有 ${unfound.length} 条线索未被发现（可用的调查方向：${leftSkills}）。如果你确定要离开，请说“坚持离开”。`));
      return { entries, suggestions: suggestionsFor(session, scenario) };
    }
    const next = scenario.scenes[session.sceneIndex + 1];
    if (next) {
      session.sceneIndex += 1;
      const enter = enterScene(session, scenario, session.sceneIndex, { character: actor });
      entries.push(...enter);
      return { entries, suggestions: suggestionsFor(session, scenario) };
    }
    // 最后一幕 → 结局
    session.finished = true;
    const ending = scenario.endings && scenario.endings[0];
    entries.push(newEntry('gm', ending ? ending.text : '故事在这里落下了帷幕。', { ending: true, endingTitle: ending ? ending.title : '结局' }));
    entries.push(newEntry('system', '—— 剧本结束 ——'));
    return { entries, suggestions: [] };
  }

  // 2) 技能类行动
  const matched = SKILL_KEYWORDS.filter(([, kws]) => kws.some((k) => input.includes(k))).map(([s]) => s);
  if (matched.length) {
    const skill = matched.find((s) => unfound.some((c) => (c.skill || '侦查') === s)) || matched[0];
    const clue = unfound.find((c) => (c.skill || '侦查') === skill);
    const difficulty = clue ? clue.difficulty || 'regular' : 'regular';
    const r = coc.check(actor, { skill, difficulty });
    entries.push(newEntry('check', r.text, {
      kind: 'skill', actorName: actor.name, passed: r.passed, level: r.level, levelLabel: r.levelLabel, skill: r.skill,
      roll: r.roll, skillValue: r.skillValue, difficulty: r.difficulty, difficultyLabel: r.difficultyLabel,
    }));
    if (clue) {
      if (r.passed) {
        session.cluesFound.push(clue.id);
        const line = SUCCESS_FLAVOR[r.roll % SUCCESS_FLAVOR.length].replace('{skill}', skill);
        entries.push(newEntry('gm', `你${clue.hint || '仔细检查'}——${line}`));
        entries.push(newEntry('clue', clue.text, { clueId: clue.id, name: clue.name, skill }));
        if (allCluesFound(session, scene)) {
          entries.push(newEntry('system', '本幕的线索已经收集齐全。可以继续深入，或先整理一下所得。'));
        }
      } else {
        const line = FAIL_FLAVOR[r.roll % FAIL_FLAVOR.length].replace('{skill}', skill);
        entries.push(newEntry('gm', `${line}（本幕还剩 ${unfound.length} 条线索没有发现，可以再试一次）`));
      }
    } else if (r.passed) {
      entries.push(newEntry('gm', `你运用【${skill}】仔细排查了一遍，没有发现新的东西——不过你确信，这里还有值得留意的地方。`));
    } else {
      entries.push(newEntry('gm', `你尝试用【${skill}】做点什么，却没有得到有用的结果。`));
    }
    return { entries, suggestions: suggestionsFor(session, scenario) };
  }

  // 3) 自由行动（无需检定）
  const echo = input.length > 40 ? input.slice(0, 40) + '……' : input;
  const atmo = (scene.atmosphere || '').split('。')[0];
  let reply = `你${echo.replace(/^我/, '')}。${atmo ? atmo + '。' : ''}一时间没有发生什么明显的变化。`;
  if (unfound.length) {
    const dirs = [...new Set(unfound.map((c) => c.skill || '侦查'))].slice(0, 3).join('、');
    reply += `（这类行动暂时不需要检定。如果想调查，可以尝试带技能的动作，例如：侦查、${dirs}。）`;
  }
  entries.push(newEntry('gm', reply));
  return { entries, suggestions: suggestionsFor(session, scenario) };
}

module.exports = { newEntry, enterScene, act, suggestionsFor, allCluesFound, findUnfound, addStatus, isIntroOnlyScenario, SKILL_KEYWORDS };
