'use strict';
/** 剧本生成与导入：AI 一句话生成 / 本地模板生成 / 文本导入（md、txt、json） */
const crypto = require('node:crypto');
const llm = require('./llm.cjs');

const uid = (p) => `${p}_${crypto.randomBytes(4).toString('hex')}`;
const DIFFS = ['入门', '普通', '困难'];
const SKILLS_ALLOWED = [
  '侦查', '聆听', '图书馆使用', '心理学', '说服', '话术', '恐吓', '潜行', '锁匠', '攀爬', '急救', '医学',
  '神秘学', '历史', '计算机使用', '机械维修', '电气维修', '博物学', '格斗(斗殴)', '射击(手枪)', '闪避', '投掷', '追踪', '驾驶(汽车)', '取悦',
];
const pad = (n) => String(n).padStart(2, '0');

function cleanIdea(idea) {
  return String(idea || '').replace(/\s+/g, ' ').replace(/^[《“"'\s]+|[》”"'。.!！?？\s]+$/g, '').trim().slice(0, 60);
}

function normalizeScenario(raw, defaults = {}) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const m = s.meta && typeof s.meta === 'object' ? s.meta : {};
  const str = (v, fb = '') => (v == null ? fb : String(v));
  const meta = {
    rule: str(m.rule, defaults.rule || 'CoC 7th'),
    players: str(m.players, defaults.players || '1 人'),
    duration: str(m.duration, defaults.duration || '约 20–30 分钟'),
    difficulty: DIFFS.includes(m.difficulty) ? m.difficulty : (DIFFS.includes(defaults.difficulty) ? defaults.difficulty : '普通'),
    era: str(m.era, defaults.era || '1920s'),
    region: str(m.region, defaults.region || '未指定'),
    author: str(m.author, defaults.author || ''),
    sourceUrl: str(m.sourceUrl, defaults.sourceUrl || ''),
  };
  let scenes = Array.isArray(s.scenes) ? s.scenes.slice(0, 30) : [];
  scenes = scenes.map((sc, i) => ({
    id: sc.id || `s${i + 1}`,
    name: str(sc.name, `第 ${i + 1} 幕`).slice(0, 60),
    description: str(sc.description),
    atmosphere: str(sc.atmosphere),
    clues: (Array.isArray(sc.clues) ? sc.clues.slice(0, 12) : []).map((c, j) => ({
      id: c.id || `s${i + 1}c${j + 1}`,
      name: str(c.name, `线索 ${j + 1}`).slice(0, 40),
      hint: str(c.hint).slice(0, 60),
      text: str(c.text),
      skill: str(c.skill, '侦查').trim() || '侦查',
      difficulty: ['regular', 'hard', 'extreme'].includes(c.difficulty) ? c.difficulty : 'regular',
    })),
    sanCheck: sc.sanCheck && sc.sanCheck.enter ? {
      enter: true,
      successLoss: str(sc.sanCheck.successLoss, '0').trim() || '0',
      failLoss: str(sc.sanCheck.failLoss, '1').trim() || '1',
    } : null,
  }));
  if (!scenes.length) {
    scenes = [{ id: 's1', name: '第一幕', description: '', atmosphere: '', clues: [], sanCheck: null }];
  }
  return {
    id: !defaults.forceNewId && s.id ? s.id : uid('scn'),
    builtin: false,
    title: str(s.title, defaults.title || '未命名剧本').slice(0, 80),
    meta,
    synopsis: str(s.synopsis),
    intro: str(s.intro),
    scenes,
    npcs: (Array.isArray(s.npcs) ? s.npcs.slice(0, 20) : []).map((n, i) => ({
      id: n.id || `npc${i + 1}`,
      name: str(n.name, 'NPC').slice(0, 30),
      role: str(n.role).slice(0, 30),
      description: str(n.description),
      style: str(n.style),
      secret: str(n.secret),
    })),
    endings: (Array.isArray(s.endings) ? s.endings.slice(0, 8) : []).map((e, i) => ({
      id: e.id || `end${i + 1}`,
      title: str(e.title, '结局').slice(0, 40),
      text: str(e.text),
    })),
    source: s.source && typeof s.source === 'object' ? s.source : (defaults.source || { type: 'custom' }),
    createdAt: s.createdAt || Date.now(),
    updatedAt: Date.now(),
  };
}

/** 本地模板生成器：无 AI / 断网时也能基于一句话灵感产出可玩的 3 幕剧本 */
function localScenario(idea) {
  const core = cleanIdea(idea) || '没有名字的雾';
  const title = core.length > 18 ? core.slice(0, 18) : core;
  const raw = {
    title,
    meta: { rule: 'CoC 7th', players: '1 人', duration: '约 15–20 分钟', difficulty: '入门', era: '1920s / 现代 自选', region: '由你决定的小镇', author: 'CoCraft 本地模板', sourceUrl: '' },
    synopsis:
      `真相：所谓“${core}”，是一场被当地人用沉默维持的封存。多年前的一次意外，让某个不该醒来的东西露出了缝隙；每一代人都在用回避与遗忘替它续上封印。调查员发现的线索足以看清全貌——继续追查会让封印松动，而装作什么都不知道，或许是这里的人唯一能做的选择。`,
    intro: `你收到了一封没有署名的信，信里只有一句话：“去看看${core}吧，趁它还没有找上你。”于是你来了。`,
    scenes: [
      {
        name: '第一幕 · 初抵',
        description: `“${core}”——这个说法在当地人口中总是被压低声音。你抵达时，天色正一点点沉下去，空气里有种说不清的滞重，像是有什么东西刚刚离开。`,
        atmosphere: '天色昏暗，远处偶尔传来模糊的声响。',
        clues: [
          { name: '不自然的痕迹', hint: '查看四周的痕迹', text: '你在不起眼的角落发现一排新鲜的刮痕，方向都指向同一个地方——有人，或者别的什么，最近才从这里经过，而且不止一次。', skill: '侦查', difficulty: 'regular' },
          { name: '不该有的回声', hint: '侧耳聆听周围的动静', text: '你屏住呼吸。在风声的间隙里，有一个极轻的、有节奏的声响，像是在重复一句听不清的话。', skill: '聆听', difficulty: 'regular' },
          { name: '回避的目光', hint: '观察当地人的神色', text: `你注意到有人一直在回避你的视线。当你提起“${core}”时，对方的手不自觉地攥紧了衣角。`, skill: '心理学', difficulty: 'regular' },
        ],
        sanCheck: null,
      },
      {
        name: '第二幕 · 深入',
        description: '线索把你引向一处被遗忘的地方。这里安静得不正常，墙角堆着积灰的旧物，空气里混着霉味与某种更冷的东西。越往里走，越能感觉到某种“注视”。',
        atmosphere: '光线昏暗，灰尘在光柱里浮沉。',
        clues: [
          { name: '被撕掉的记录', hint: '翻找散落的旧资料', text: '旧资料的最后几页被人撕去，但残留的字迹仍能辨认出几个词：“那一夜”、“不要回头”、“灯”。', skill: '图书馆使用', difficulty: 'regular' },
          { name: '箱中之物', hint: '撬开角落上锁的箱子', text: `箱子里放着一件与“${core}”有关的东西，被人小心包裹着，像是在封存某个不愿再被提起的秘密。`, skill: '锁匠', difficulty: 'regular' },
        ],
        sanCheck: { enter: true, successLoss: '0', failLoss: '1' },
      },
      {
        name: '第三幕 · 真相前夜',
        description: '最后一条线索指向这里。你终于看清了全貌——它远比你想象的更安静，也更庞大。',
        atmosphere: '万籁俱寂，只剩下你自己的心跳。',
        clues: [
          { name: '旧日的印记', hint: '辨认地上的符号', text: '地面上刻着一圈反复出现的符号，那不是装饰，而是一种古老的“封存”。一旦被打断，被封存的东西就会醒来。', skill: '神秘学', difficulty: 'regular' },
          { name: '最后一块拼图', hint: '查看最显眼的物件', text: `你找到了决定性的东西——它解释了“${core}”为何一直缠绕着这个地方，也解释了为什么所有人都在回避它。`, skill: '侦查', difficulty: 'regular' },
        ],
        sanCheck: { enter: true, successLoss: '1', failLoss: '1d3' },
      },
    ],
    npcs: [
      {
        name: '老周', role: '知情者',
        description: '在这座小镇生活了一辈子的老人，说话总留半句。',
        style: `语速慢，喜欢用反问；提到“${core}”时会压低声音。`,
        secret: `他知道封存的全部经过，也亲眼见过一次“缝隙”打开的样子；除非被证据逼到无法回避，他绝不会主动说出真相。`,
      },
    ],
    endings: [
      { title: '离开', text: '你带着所有发现离开了。身后的地方重新归于安静，仿佛什么都没有发生过。但你知道，有些东西一旦被看见，就再也无法假装没看见。' },
    ],
    source: { type: 'template' },
  };
  return normalizeScenario(raw, { forceNewId: true });
}

const AI_JSON_PROMPT = `你是《克苏鲁的呼唤》第 7 版（CoC 7th）的剧本作者。请根据玩家给出的“一句话灵感”，写一个单人短剧本。
只输出一个 JSON 对象，不要 markdown 代码块、不要解释。JSON 结构严格如下：
{
 "title": "剧本名",
 "meta": {"rule":"CoC 7th","players":"1 人","duration":"约 20 分钟","difficulty":"入门|普通|困难","era":"1920s 或 现代","region":"地点","author":"AI 辅助创作","sourceUrl":""},
 "synopsis": "真相（守秘人须知，100–150 字）",
 "intro": "开团导语（80–120 字，第二人称）",
 "scenes": [
   {"name":"第一幕 · 场景名","description":"场景描述 120 字左右，先写感官细节","atmosphere":"一句氛围","clues":[
      {"name":"线索名","hint":"玩家可尝试的动作，如 查看墙上的画","text":"发现后展示给玩家的线索内容 60 字左右","skill":"侦查","difficulty":"regular"}
   ],"sanCheck":{"enter":true,"successLoss":"0","failLoss":"1"}}
 ],
 "npcs": [{"name":"姓名","role":"身份","description":"一句话","style":"说话风格","secret":"秘密（仅守秘人知道）"}],
 "endings": [{"title":"结局名","text":"80 字左右结局旁白"}],
 "source": {"type":"ai"}
}
硬性要求：
1) 恰好 3 幕；每幕 2–3 条线索；线索的 skill 只能从以下列表选择：${SKILLS_ALLOWED.join('、')}。
2) 第一幕不需要 sanCheck（填 null），第二、三幕至少一幕有 sanCheck；损失用类似 "0"、"1"、"1d3"、"1d6" 的表达式。
3) 线索要能通过 hint 描述的动作和对应技能获得，推动玩家理解真相；不要出现现实世界侵权角色。
4) 全部使用简体中文。`;

async function generateWithLLM(idea, settings, apiKey) {
  const data = await llm.chat({
    settings,
    apiKey,
    messages: [
      { role: 'system', content: AI_JSON_PROMPT },
      { role: 'user', content: `一句话灵感：${idea}` },
    ],
    temperature: 0.9,
    timeoutMs: 120000,
  });
  const msg = data.choices && data.choices[0] && data.choices[0].message;
  let content = String((msg && msg.content) || '').trim();
  content = content.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  const start = content.indexOf('{');
  const end = content.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('模型未返回 JSON');
  const obj = JSON.parse(content.slice(start, end + 1));
  if (!Array.isArray(obj.scenes) || !obj.scenes.length) throw new Error('模型返回的剧本缺少场景');
  return normalizeScenario(obj, { forceNewId: true, source: { type: 'ai' } });
}

async function generateScenario({ idea, settings, apiKey, hasKey }) {
  const core = cleanIdea(idea);
  if (!core) throw new Error('请先写一句灵感，例如：雨夜里一座会移动的灯塔');
  if (hasKey && apiKey && settings.useAI) {
    try {
      const sc = await generateWithLLM(core, settings, apiKey);
      sc.meta.author = sc.meta.author || 'AI 辅助创作';
      return { scenario: sc, engine: 'ai' };
    } catch (e) {
      console.warn('[剧本生成] AI 生成失败，回退本地模板：', e.message);
      const sc = localScenario(core);
      sc.meta.author = 'CoCraft 本地模板（AI 生成失败已回退）';
      return { scenario: sc, engine: 'template', notice: `AI 生成失败（${String(e.message).slice(0, 80)}），已用本地模板生成` };
    }
  }
  return { scenario: localScenario(core), engine: 'template' };
}

/** 前言/简介类标题（不生成可玩的第一幕）：简介、背景、作者的话、声明、目录、入场须知等 */
const PREFACE_TITLE_RE = /^(?:第?[一二三四五六七八九十0-9]+[、.．:：\s-]*)?(?:模组简介|内容简介|故事简介|简介|背景介绍|故事背景|模组背景|背景|前言|序言|序|引言|摘要|作者的话|作者按|作者前言|声明|版权声明|免责声明|目录|入场须知|阅读须知|关于本模组|关于这个模组|about(?:\s+this)?(?:\s+module)?)(?:$|[\s:：·・\-—].*$)/i;

function isPrefaceTitle(name) {
  const t = String(name || '').replace(/^[#*_\s]+|[#*_\s]+$/g, '').trim();
  if (!t || t.length > 24) return false;
  return PREFACE_TITLE_RE.test(t);
}

/** 文本 → 剧本：JSON 直接归一化；md/txt 按真实章节标题/「第 N 幕」切分场景，前言/简介归入 intro 不占第一幕 */
function scenarioFromText(text, meta = {}) {
  const rawText = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!rawText) throw new Error('文件内容为空');
  if (rawText.startsWith('{')) {
    let obj;
    try {
      obj = JSON.parse(rawText);
    } catch (_) {
      obj = null;
    }
    if (obj && Array.isArray(obj.scenes)) {
      return normalizeScenario(obj, { forceNewId: true, source: { type: 'import' } });
    }
  }
  const lines = rawText.split('\n');
  const preface = [];
  const sceneSections = [];
  const leading = [];
  let cur = null; // { name, body, preface }
  for (const line of lines) {
    const h = line.match(/^\s*#{1,4}\s+(.+?)\s*#*\s*$/);
    const t = line.trim();
    const isAct = !h && t.length > 0 && t.length <= 40 && /^第[一二三四五六七八九十百0-9]+[幕章节回]([\s·・:：、-].*)?$/.test(t);
    if (h || isAct) {
      const name = (h ? h[1] : t).slice(0, 50).trim();
      cur = { name, body: [], preface: isPrefaceTitle(name) };
      if (cur.preface) preface.push(cur); else sceneSections.push(cur);
    } else if (cur) {
      cur.body.push(line);
    } else {
      leading.push(line);
    }
  }
  const nonEmpty = (arr) => arr.join('\n').trim();
  // 只有 preface 标题、没有真实章节：没有正文可切，按旧行为把全文作为第一幕（但仍不把简介伪装成多幕）
  let usable = sceneSections.filter((x) => nonEmpty(x.body).length > 0);
  if (!usable.length) {
    const onlyPrefaceWithBody = preface.some((x) => nonEmpty(x.body).length > 0);
    if (onlyPrefaceWithBody) {
      const introParts = [];
      if (nonEmpty(leading)) introParts.push(nonEmpty(leading));
      for (const x of preface) if (nonEmpty(x.body)) introParts.push(`${x.name}\n${nonEmpty(x.body)}`);
      usable = [{ name: '第一幕', body: [rawText], preface: false }];
      // 仍把前言内容记入 intro，供开局前导语使用
      var forcedIntro = introParts.join('\n\n');
    } else {
      usable = [{ name: '第一幕', body: [rawText], preface: false }];
    }
  }
  let introText = '';
  const introParts = [];
  if (nonEmpty(leading)) introParts.push(nonEmpty(leading));
  for (const x of preface) if (nonEmpty(x.body)) introParts.push(`${x.name}\n${nonEmpty(x.body)}`);
  if (introParts.length) introText = introParts.join('\n\n').slice(0, 4000);
  else if (typeof forcedIntro === 'string' && forcedIntro) introText = forcedIntro.slice(0, 4000);
  if (usable.length > 24) {
    const head = usable.slice(0, 23);
    const tail = usable.slice(23);
    head.push({ name: tail[0].name, body: [tail.map((x) => x.name + '\n' + x.body.join('\n')).join('\n\n')] });
    usable = head;
  }
  const scenes = usable.map((x, i) => {
    const body = x.body.join('\n').trim();
    const name = /^第/.test(x.name) ? x.name : `第 ${i + 1} 幕 · ${x.name}`;
    return {
      id: `s${i + 1}`,
      name,
      description: body.length > 6000 ? body.slice(0, 6000) + '…' : body,
      atmosphere: '',
      clues: [],
      sanCheck: null,
    };
  });
  const sc = normalizeScenario({
    title: meta.title || '导入的剧本',
    meta: {
      rule: meta.rule || 'CoC 7th',
      players: meta.players || '1 人',
      duration: meta.duration || '未指定',
      difficulty: meta.difficulty || '普通',
      era: meta.era || '未指定',
      region: meta.region || '未指定',
      author: meta.author || '',
      sourceUrl: meta.sourceUrl || '',
    },
    synopsis: '（导入的正文尚未区分守密人真相。请在这里补充真相与禁区，AI 守密人会据此避免剧透；全文已保留在下面的场景描述里。）',
    intro: introText,
    scenes,
    npcs: [],
    endings: [{ id: 'end1', title: '结局', text: '故事在这里落下了帷幕。' }],
    source: { type: 'import', moduleSlug: meta.moduleSlug || '' },
  }, { forceNewId: true });
  return sc;
}

/**
 * 爬取结果（模组详情页的公开简介/作者的话/背景）→ 可开局剧本。
 * 单幕「模组简介」，source.type='crawl'，保留模组 slug、原帖与下载页链接；作者可在剧本工坊扩写。
 */
function scenarioFromCrawl(mod, content, downloadUrl) {
  const base = {
    id: `mod-${mod.slug}`,
    title: mod.title,
    meta: {
      rule: mod.rule || 'CoC 7th',
      players: mod.players || '1 人',
      duration: mod.duration || '未标注',
      difficulty: mod.difficulty,
      era: mod.era || '未指定',
      region: mod.region || '未指定',
      author: mod.author || '',
      sourceUrl: mod.url || '',
    },
    synopsis: '',
    intro: String(content || '').slice(0, 4000),
    scenes: [{ id: 's1', name: '模组简介', description: String(content || ''), atmosphere: '', clues: [], sanCheck: null }],
    npcs: [],
    endings: [{
      id: 'end1',
      title: '完整模组请前往原帖',
      text: '本条目收录的是克苏鲁公社公开的模组简介与背景。完整剧情与守密人资料请通过原帖的下载链接获取；你可以在剧本工坊中把它扩写成完整的团。',
    }],
    source: {
      type: 'crawl',
      moduleSlug: mod.slug,
      moduleTitle: mod.title,
      sourceUrl: mod.url || '',
      downloadUrl: downloadUrl || '',
      onlyIntro: true,
    },
  };
  const sc = normalizeScenario(base, { forceNewId: false });
  sc.source = { ...(sc.source || {}), onlyIntro: true };
  sc.slug = mod.slug;
  return sc;
}

module.exports = {
  normalizeScenario, localScenario, generateScenario, scenarioFromText, scenarioFromCrawl, SKILLS_ALLOWED, DIFFS,
};
