/**
 * 抓取「克苏鲁公社」39 部模组的公开信息，输出两份数据：
 *   1) electron/seed-modules.json   —— 元数据（标题/作者/规则/人数/难度/年代/地域/类别/评分/封面/下载页链接）
 *   2) electron/seed-scenarios.json —— 详情页正文（作者的话/简介/背景）转成的可开局剧本
 * 用法：node scripts/fetch-seed.cjs
 * 限速约 1.1s/请求；三次重试；39 页约 1 分钟。
 */
const fs = require('node:fs');
const path = require('node:path');

const BASE = 'https://www.cthulhuclub.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) CoCraft/0.1 Safari/537.36';
const DELAY_MS = 1100;
const OUT_MODULES = path.join(__dirname, '..', 'electron', 'seed-modules.json');
const OUT_SCENARIOS = path.join(__dirname, '..', 'electron', 'seed-scenarios.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, as = 'text') {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: '*/*' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return as === 'json' ? res.json() : res.text();
    } catch (e) {
      if (attempt === 2) throw e;
      await sleep(1500 * (attempt + 1));
    }
  }
}

function decode(s) {
  const named = { nbsp: ' ', amp: '&', quot: '"', lt: '<', gt: '>', hellip: '…', mdash: '—', ndash: '–', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', middot: '·', times: '×', copy: '©' };
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&([a-z]+);/gi, (m, n) => (named[n.toLowerCase()] != null ? named[n.toLowerCase()] : m));
}

/** 整页可见文本（仅用于正则定位“模组类别：…”等固定标签） */
function visibleText(html) {
  let h = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h\d)>/gi, '\n');
  h = h.replace(/<[^>]+>/g, '');
  return decode(h).split('\n').map((s) => s.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' | ');
}

const LABELS = ['模组类别', '模组规则', '作者/译者', '作者', '译者', '发行时间', '建议人数', '模组难度', '模组年代', '地域背景', '推荐技能', '模组时长', '游戏时长', '模组时间'];

function pickField(text, label) {
  const re = new RegExp(label.replace('/', '\\/') + '[：:]\\s*([^|]+)');
  const m = text.match(re);
  return m ? m[1].trim().replace(/\s+/g, ' ') : '';
}

function cleanValue(v, label) {
  if (!v) return '';
  let out = v;
  for (const l of LABELS) {
    const idx = out.indexOf(l + '：');
    if (idx > 0) out = out.slice(0, idx).trim();
  }
  if (label === '建议人数' && /^\d+\s*[～~\-—至]\s*$/.test(out)) out += '5人';
  return out.trim();
}

function parseMeta(html) {
  const text = visibleText(html);
  let region = text;
  const start = text.indexOf('模组类别：');
  if (start >= 0) region = text.slice(start, start + 1200);
  else {
    const alt = text.search(/模组规则[：:]|作者\/译者[：:]/);
    if (alt >= 0) region = text.slice(alt, alt + 1000);
  }
  const raw = (k) => cleanValue(pickField(region, k), k);
  return {
    author: raw('作者/译者') || raw('作者'),
    rule: raw('模组规则'),
    category: raw('模组类别'),
    published: raw('发行时间'),
    players: raw('建议人数') || '',
    difficulty: raw('模组难度'),
    era: raw('模组年代'),
    region: raw('地域背景'),
    recommendedSkills: raw('推荐技能'),
    duration: raw('模组时长') || raw('游戏时长') || '',
  };
}

/** 纯文本整理：去脚本样式、还原段落、压空白、去零宽字符 */
function htmlToText(fragment) {
  let t = String(fragment)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|pre|tr|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  t = decode(t).replace(/\u200b|\ufeff/g, '').replace(/\u00a0/g, ' ');
  t = t.split('\n').map((line) => line.replace(/[ \t]+/g, ' ').trim()).join('\n');
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

/** 提取详情页正文（et_pb_post_content 区段）与下载链接；正文只截取到“模组类别：”标签之前 */
function extractContent(html) {
  const s = String(html || '');
  let start = s.indexOf('et_pb_post_content_0_tb_body');
  if (start < 0) start = s.indexOf('et_pb_post_content');
  if (start < 0) return { content: '', downloadUrl: '' };
  const tagEnd = s.indexOf('>', start); // 从容器开标签的 '>' 之后开始，避免把类名残留写进正文
  const from = s.slice(tagEnd > 0 ? tagEnd + 1 : start);
  const cuts = ['模组类别：', '模组规则：', '>下载链接', '下载链接</a>', '译文均由同好翻译'].map((k) => from.indexOf(k)).filter((i) => i > 40);
  // 遇到「下载链接」锚点时切到 <a 标签之前，避免残留半个标签
  const dlIdx = from.indexOf('>下载链接');
  if (dlIdx > 0) {
    const aStart = from.lastIndexOf('<a', dlIdx);
    if (aStart > 0) cuts.push(aStart);
  }
  const cut = cuts.length ? Math.min(...cuts) : Math.min(from.length, 40000);
  let content = htmlToText(from.slice(0, cut));
  // 去掉混进来的标签行（“模组类别：原创”等）
  content = content.replace(/(模组类别|模组规则|作者\/译者|发行时间|建议人数|模组难度|模组年代|地域背景)[：:][^\n]*/g, '').trim();

  let downloadUrl = '';
  const m = s.match(/<a[^>]*href="(https?:\/\/[^"]+)"[^>]*>(?:\s|<[^>]*>)*\s*(?:下载链接|下载地址|下载)[^<]*<\/a>/i);
  if (m) downloadUrl = m[1];
  if (!downloadUrl) {
    const i = s.indexOf('>下载链接');
    if (i > 0) {
      const back = s.lastIndexOf('href="', i);
      if (back > 0) {
        const end = s.indexOf('"', back + 6);
        if (end > back) downloadUrl = s.slice(back + 6, end);
      }
    }
  }
  return { content, downloadUrl: /^https?:\/\//.test(downloadUrl) ? downloadUrl : '' };
}

function parseCards(listHtml) {
  const map = new Map();
  const cards = String(listHtml || '').match(/<article class="swiper-slide ccds-card">[\s\S]*?<\/article>/g) || [];
  for (const card of cards) {
    const slugM = card.match(/\/coc-mod\/([^/"']+)\//);
    if (!slugM) continue;
    const avg = card.match(/js-rmp-avg-rating">\s*([\d.]+)/);
    const votes = card.match(/js-rmp-vote-count">\s*(\d+)/);
    const cover = card.match(/<img[^>]+src="([^"]+)"/);
    map.set(slugM[1], {
      rating: avg ? Number(avg[1]) : null,
      ratingCount: votes ? Number(votes[1]) : 0,
      cover: cover ? cover[1] : '',
    });
  }
  return map;
}

/** 抓取结果 → 可开局的剧本对象（单幕「模组简介」；作者可在工坊里扩写） */
function buildScenario(mod, content, downloadUrl) {
  return {
    id: `mod-${mod.slug}`,
    slug: mod.slug,
    builtin: false,
    title: mod.title,
    meta: {
      rule: mod.rule || 'CoC 7th',
      players: mod.players || '1 人',
      duration: mod.duration || '未标注',
      difficulty: ['入门', '普通', '困难'].includes(mod.difficulty) ? mod.difficulty : '普通',
      era: mod.era || '未指定',
      region: mod.region || '未指定',
      author: mod.author || '',
      sourceUrl: mod.url || '',
    },
    synopsis: '',
    intro: '',
    scenes: [{ id: 's1', name: '模组简介', description: content, atmosphere: '', clues: [], sanCheck: null }],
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
    },
    crawledAt: new Date().toISOString(),
  };
}

async function main() {
  console.log('获取模组列表…');
  const list = await get(`${BASE}/wp-json/wp/v2/coc-mod?per_page=100&_fields=id,slug,link,title,date`, 'json');
  console.log('共', list.length, '个模组');

  const modules = [];
  const scenarios = [];
  let i = 0;
  for (const item of list) {
    i++;
    const url = item.link;
    const title = decode(item.title.rendered).replace(/<[^>]+>/g, '').trim();
    let html = '';
    try {
      html = await get(url, 'text');
    } catch (e) {
      console.warn('  ! 详情页抓取失败', item.slug, e.message);
    }
    const meta = parseMeta(html);
    const { content, downloadUrl } = extractContent(html);
    const rec = {
      id: item.id,
      slug: item.slug,
      title,
      url,
      ...meta,
      rating: null,
      ratingCount: 0,
      cover: '',
      hasBody: content.length > 20,
      bodyChars: content.length,
      downloadUrl,
      summary: '',
      sourceSite: 'cthulhuclub',
      fetchedAt: new Date().toISOString(),
    };
    modules.push(rec);
    if (rec.hasBody) scenarios.push(buildScenario(rec, content, downloadUrl));
    console.log(` ${String(i).padStart(2)}. ${title} | ${rec.players} | ${rec.difficulty} | 正文 ${content.length} 字${downloadUrl ? ' | 有下载页' : ''}`);
    await sleep(DELAY_MS);
  }

  // 列表页卡片补评分与封面
  console.log('解析列表页评分与封面…');
  try {
    const listHtml = await get(`${BASE}/coc-modules/`, 'text');
    const map = parseCards(listHtml);
    for (const rec of modules) {
      const c = map.get(rec.slug);
      if (c) {
        rec.rating = c.rating;
        rec.ratingCount = c.ratingCount;
        rec.cover = c.cover;
      }
    }
    console.log('合并评分/封面：', map.size, '张卡片');
  } catch (e) {
    console.warn('列表页解析失败：', e.message);
  }

  fs.writeFileSync(OUT_MODULES, JSON.stringify(modules, null, 2), 'utf8');
  fs.writeFileSync(OUT_SCENARIOS, JSON.stringify(scenarios, null, 2), 'utf8');
  console.log('已写入', OUT_MODULES, modules.length, '条；', OUT_SCENARIOS, scenarios.length, '个可开局剧本');
  const hosts = {};
  for (const s of scenarios) {
    if (!s.source.downloadUrl) continue;
    try {
      const h = new URL(s.source.downloadUrl).hostname;
      hosts[h] = (hosts[h] || 0) + 1;
    } catch (_) { /* ignore */ }
  }
  console.log('下载页域名分布：', JSON.stringify(hosts));
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

module.exports = { extractContent, htmlToText, parseMeta, buildScenario, parseCards };
