'use strict';
/**
 * 剧本库元数据抓取（仅公开元数据：标题/作者/规则/人数/难度/年代/地域/类别/评分/原帖链接）。
 * 合规说明：不下载、不保存模组正文（content）；详情页只用于正则提取“模组类别：…”这类固定标签。
 */
const BASE = 'https://www.cthulhuclub.com';
const UA = 'Mozilla/5.0 (CoCraft desktop; metadata only)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(url, as = 'text') {
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: '*/*' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return as === 'json' ? await res.json() : await res.text();
    } catch (e) {
      lastErr = e;
      await sleep(1200 * (i + 1));
    }
  }
  throw lastErr;
}

function decode(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function visibleText(html) {
  let h = String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h\d)>/gi, '\n');
  h = h.replace(/<[^>]+>/g, '');
  return decode(h)
    .split('\n')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' | ');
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

/** 解析列表页卡片：slug → {rating, ratingCount, cover} */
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

/** 解析详情页：只取固定标签字段 */
function parseDetail(html) {
  const text = visibleText(html);
  // 限制在“模组类别”附近，避免误抓正文
  let region = text;
  const start = text.indexOf('模组类别：');
  if (start >= 0) region = text.slice(start, start + 1200);
  else {
    const alt = text.search(/模组规则[：:]|作者\/译者[：:]/);
    if (alt >= 0) region = text.slice(alt, alt + 1000);
  }
  const raw = (k) => cleanValue(pickField(region, k), k);
  const players = raw('建议人数');
  return {
    author: raw('作者/译者') || raw('作者'),
    rule: raw('模组规则'),
    category: raw('模组类别'),
    published: raw('发行时间'),
    players: players || '',
    difficulty: raw('模组难度'),
    era: raw('模组年代'),
    region: raw('地域背景'),
    recommendedSkills: raw('推荐技能'),
    duration: raw('模组时长') || raw('游戏时长') || '',
  };
}

/**
 * 刷新全部模组元数据。oldModules 用于在刷新失败/缺字段时保留旧值（如评分）。
 * onProgress({done,total,title}) 回调。
 */
async function refreshModules(oldModules = [], onProgress) {
  const list = await get(`${BASE}/wp-json/wp/v2/coc-mod?per_page=100&_fields=id,slug,link,title,date`, 'json');
  if (!Array.isArray(list)) throw new Error('接口返回格式异常');
  const oldBySlug = new Map((oldModules || []).map((m) => [m.slug, m]));
  const total = list.length;
  const out = [];
  let done = 0;
  for (const item of list) {
    if (onProgress) onProgress({ done, total, title: decode(item.title && item.title.rendered ? item.title.rendered : item.slug) });
    const url = item.link;
    const title = decode(item.title && item.title.rendered ? item.title.rendered : item.slug).replace(/<[^>]+>/g, '').trim();
    let parsed = {};
    try {
      const html = await get(url, 'text');
      parsed = parseDetail(html);
    } catch (e) {
      console.warn('[modules] 详情抓取失败', item.slug, e.message);
    }
    const old = oldBySlug.get(item.slug) || {};
    out.push({
      id: item.id,
      slug: item.slug,
      title,
      url,
      author: parsed.author || old.author || '',
      rule: parsed.rule || old.rule || '',
      category: parsed.category || old.category || '',
      published: parsed.published || old.published || '',
      players: parsed.players || old.players || '',
      difficulty: parsed.difficulty || old.difficulty || '',
      era: parsed.era || old.era || '',
      region: parsed.region || old.region || '',
      recommendedSkills: parsed.recommendedSkills || old.recommendedSkills || '',
      duration: parsed.duration || old.duration || '',
      rating: old.rating != null ? old.rating : null,
      ratingCount: old.ratingCount || 0,
      cover: old.cover || '',
      summary: '',
      sourceSite: 'cthulhuclub',
      fetchedAt: new Date().toISOString(),
    });
    done += 1;
    await sleep(550);
  }
  // 列表页补评分与封面
  if (onProgress) onProgress({ done, total, title: '解析评分与封面…' });
  let cardMap = new Map();
  try {
    const listHtml = await get(`${BASE}/coc-modules/`, 'text');
    cardMap = parseCards(listHtml);
  } catch (e) {
    console.warn('[modules] 列表页解析失败', e.message);
  }
  for (const rec of out) {
    const c = cardMap.get(rec.slug);
    if (c) {
      rec.rating = c.rating != null ? c.rating : rec.rating;
      rec.ratingCount = c.ratingCount || rec.ratingCount;
      rec.cover = c.cover || rec.cover;
    }
  }
  if (onProgress) onProgress({ done: total, total, title: '完成' });
  return out;
}

/* --------------------- 详情页正文（模组简介 / 作者的话）爬取 --------------------- */

function decodeEntities(s) {
  const named = { nbsp: ' ', amp: '&', quot: '"', lt: '<', gt: '>', hellip: '…', mdash: '—', ndash: '–', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', middot: '·', times: '×', copy: '©' };
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&([a-z]+);/gi, (m, n) => (named[n.toLowerCase()] != null ? named[n.toLowerCase()] : m));
}

function htmlToText(fragment) {
  let t = String(fragment)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|pre|tr|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, '');
  t = decodeEntities(t).replace(/\u200b|\ufeff/g, '').replace(/\u00a0/g, ' ');
  t = t.split('\n').map((line) => line.replace(/[ \t]+/g, ' ').trim()).join('\n');
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

/** 提取详情页正文（et_pb_post_content 区段）与下载链接：正文截取到「模组类别：」标签之前 */
function extractContent(html) {
  const s = String(html || '');
  let start = s.indexOf('et_pb_post_content_0_tb_body');
  if (start < 0) start = s.indexOf('et_pb_post_content');
  if (start < 0) return { content: '', downloadUrl: '' };
  const tagEnd = s.indexOf('>', start);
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

/**
 * 爬取全部模组的详情页正文（简介/作者的话/背景）与下载页链接。
 * onProgress({done,total,title})；返回 [{slug, content, downloadUrl}]
 */
async function crawlContents(modules, onProgress) {
  const list = Array.isArray(modules) ? modules : [];
  const total = list.length;
  let done = 0;
  const out = [];
  for (const m of list) {
    if (onProgress) onProgress({ done, total, title: m.title || m.slug });
    let content = '';
    let downloadUrl = '';
    try {
      const html = await get(m.url, 'text');
      const r = extractContent(html);
      content = r.content;
      downloadUrl = r.downloadUrl;
    } catch (e) {
      console.warn('[modules] 正文爬取失败', m.slug, e.message);
    }
    out.push({ slug: m.slug, content, downloadUrl });
    done += 1;
    await sleep(520);
  }
  if (onProgress) onProgress({ done: total, total, title: '完成' });
  return out;
}

module.exports = { refreshModules, parseCards, parseDetail, visibleText, BASE, extractContent, htmlToText, crawlContents };
