'use strict';
/** 流程测试：离线模板守秘能否把内置示例从第一幕打到结局；剧本生成与正文导入解析 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../store.cjs');
const games = require('../services/games.cjs');
const gen = require('../services/scenario-gen.cjs');

function freshStore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cocraft-flow-'));
  const store = new Store(dir);
  store.load();
  store.data.settings.useAI = false;
  return { store, dir };
}

test('离线模板守秘：通关内置示例《雾屿灯塔》（拔网线可玩）', async () => {
  const { store, dir } = freshStore();
  const g = games.createGame(store, { scenarioId: 'builtin-fog-lighthouse', characterId: 'builtin-linmo' });
  assert.equal(g.sceneIndex, 0);
  // v0.5：开局第一条必须是第一幕正文（不再把 scenario.intro 塞进叙事流）
  assert.equal(g.log.length, 1, '开局只应有第一幕正文事件（intro 为开局前导语）');
  assert.equal(g.log[0].type, 'gm');
  assert.equal(g.log[0].meta.sceneIntro, true);
  assert.match(g.log[0].text, /第一幕 · 雾中的礁石码头/);
  assert.equal(g.log.some((e) => e.type === 'gm' && e.text === g.scenario.intro), false, 'intro 不应作为日志事件');
  assert.ok(g.suggestions.length >= 1, '开局应给出建议行动');

  let session = g;
  for (let sceneIdx = 0; sceneIdx < 3; sceneIdx++) {
    const scene = session.scenario.scenes[sceneIdx];
    assert.equal(session.sceneIndex, sceneIdx);
    for (const clue of scene.clues) {
      let tries = 0;
      while (!session.cluesFound.includes(clue.id) && tries < 120) {
        const text = `用【${clue.skill}】${clue.hint || '调查' + clue.name}`;
        session = await games.act(store, { gameId: g.id, text, apiKey: null, hasKey: false });
        tries += 1;
      }
      assert.equal(session.cluesFound.includes(clue.id), true, `线索 ${clue.id} 应能被发现`);
      assert.ok(tries <= 120, '不应无限重试');
    }
    // 线索收集齐全后给出推进建议
    const lastCheckClue = session.log.filter((e) => e.type === 'clue').length;
    assert.ok(lastCheckClue >= sceneIdx * 3 + scene.clues.length - 1);
    // 推进到下一幕 / 结局（v0.4：换幕/结局后进入幕间成长，结算完才能继续本轮行动）
    session = await games.act(store, { gameId: g.id, text: session.suggestions[0] || '走到最后', apiKey: null, hasKey: false });
    assert.ok(session.interlude && session.interlude.status === 'pending', '换幕/结局后应进入待结算幕间');
    await games.settleInterlude(store, { gameId: g.id, mode: 'skip', saveToSheet: false });
    session = games.findGame(store, g.id);
    assert.equal(session.interlude, null);
  }
  assert.equal(session.finished, true, '三幕结束后应到达结局');
  assert.equal(session.cluesFound.length, 9, '内置示例共 9 条线索');
  assert.equal(session.sceneIndex, 2);
  const ending = session.log.find((e) => e.type === 'gm' && e.meta && e.meta.ending);
  assert.ok(ending, '应输出结局旁白');
  assert.ok(session.log.some((e) => e.type === 'system' && /剧本结束/.test(e.text)));
  assert.equal(session.suggestions.length, 0, '结束后不再给行动建议');

  // 结局后继续输入不会卡死
  const after = await games.act(store, { gameId: g.id, text: '我还想再看看', apiKey: null, hasKey: false });
  assert.equal(after.finished, true);

  // 存档持久化：重新加载存储，对局与线索仍在
  const store2 = new Store(dir);
  store2.load();
  const reloaded = store2.data.games.find((x) => x.id === g.id);
  assert.ok(reloaded);
  assert.equal(reloaded.finished, true);
  assert.equal(reloaded.cluesFound.length, 9);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('未集齐线索时提前离开会被委婉拦下，坚持离开可强行推进', async () => {
  const { store, dir } = freshStore();
  const g = games.createGame(store, { scenarioId: 'builtin-fog-lighthouse', characterId: 'builtin-linmo' });
  let s = await games.act(store, { gameId: g.id, text: '前往下一幕', apiKey: null, hasKey: false });
  assert.equal(s.sceneIndex, 0, '还有线索未发现，不应直接换幕');
  s = await games.act(store, { gameId: g.id, text: '坚持离开', apiKey: null, hasKey: false });
  assert.equal(s.sceneIndex, 1, '坚持离开后进入第二幕');
  // 第二幕入场 SAN 检定（失败 1 点）；不看随机结果，只确认有 san 检定记录
  assert.ok(s.log.some((e) => e.type === 'check' && e.meta && e.meta.kind === 'san'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('本地模板生成剧本：3 幕、可立即开局、离线守秘可判定', async () => {
  const { store, dir } = freshStore();
  const sc = gen.localScenario('雨夜里一座会移动的灯塔');
  assert.equal(sc.title.length > 0, true);
  assert.equal(sc.scenes.length, 3);
  assert.equal(sc.scenes[0].sanCheck, null);
  assert.ok(sc.scenes[1].sanCheck && sc.scenes[1].sanCheck.enter);
  for (const s of sc.scenes) {
    assert.ok(s.clues.length >= 2);
    for (const c of s.clues) assert.ok(c.hint && c.text && c.skill);
  }
  store.data.scenarios.unshift(sc);
  store.save();
  const g = games.createGame(store, { scenarioId: sc.id, characterId: 'builtin-linmo' });
  assert.equal(g.scenarioId, sc.id);
  const firstClue = sc.scenes[0].clues[0];
  const after = await games.act(store, { gameId: g.id, text: `用【${firstClue.skill}】${firstClue.hint}`, apiKey: null, hasKey: false });
  assert.equal(after.log.filter((e) => e.type === 'check').length >= 1, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('正文导入解析：Markdown 按幕切分；JSON 剧本直接归一化', () => {
  const md = ['# 序幕 · 渡轮', '雾很大，船靠岸时没有人说话。', '', '# 第二幕', '你们走进灯塔，门在身后合上。', '这里的描述会保留在场景文本中。', '', '## 尾声', '灯亮了。'].join('\n');
  const sc = gen.scenarioFromText(md, { title: '测试导入', rule: 'CoC 7th', moduleSlug: 'demo' });
  assert.equal(sc.title, '测试导入');
  assert.equal(sc.scenes.length, 3);
  assert.match(sc.scenes[0].name, /^第 1 幕 · 序幕 · 渡轮$/);
  assert.equal(sc.scenes[1].name, '第二幕'); // 本身以「第 N 幕」开头的标题原样保留
  assert.match(sc.scenes[2].description, /灯亮了/);
  assert.equal(sc.source.type, 'import');
  assert.equal(sc.source.moduleSlug, 'demo');
  assert.equal(sc.builtin, false);

  const json = JSON.stringify({ title: 'JSON 剧本', scenes: [{ name: '唯一一幕', description: 'x' }] });
  const sc2 = gen.scenarioFromText(json, {});
  assert.equal(sc2.title, 'JSON 剧本');
  assert.equal(sc2.scenes.length, 1);
  assert.ok(sc2.id.startsWith('scn_'));
});

test('模组详情页正文提取：去标签、去标签行、切出下载链接，并转成可开局剧本', () => {
  const modulesSvc = require('../services/modules.cjs');
  const html = [
    '<div class="et_pb_module et_pb_post_content et_pb_post_content_0_tb_body">',
    '<pre>第一段 &amp; 背景说明。</pre><p>第二段&#8217;正文内容，带&nbsp;空格。</p></div>',
    '<a class="btn" href="https://share.weiyun.com/abc" target="_blank">下载链接</a>',
    '<div class="et_pb_text_inner">模组类别：原创</div>',
  ].join('');
  const r = modulesSvc.extractContent(html);
  assert.equal(r.downloadUrl, 'https://share.weiyun.com/abc');
  assert.equal(r.content, '第一段 & 背景说明。\n第二段’正文内容，带 空格。');
  assert.ok(!/<|et_pb|下载链接/.test(r.content));

  // 种子数据：39 部模组简介全部抓取入库且无标签残留
  const seeds = require('../seed-scenarios.json');
  assert.equal(seeds.length, 39);
  for (const sc of seeds) {
    assert.equal(sc.source.type, 'crawl');
    assert.ok(sc.source.moduleSlug);
    const text = sc.scenes[0].description;
    assert.ok(text.length >= 25, sc.title + ' 正文过短');
    assert.ok(!/<[a-z/]|et_pb_|_tb_body/.test(text), sc.title + ' 残留 HTML');
  }
  const sc = gen.scenarioFromCrawl(
    { slug: 'demo', title: '示例模组', url: 'https://www.cthulhuclub.com/coc-mod/demo/', rule: 'CoC 克苏鲁的呼唤7th', players: '1～5人', difficulty: '入门', era: '1920s', region: '未知', author: '某作者' },
    r.content, r.downloadUrl,
  );
  assert.equal(sc.id, 'mod-demo');
  assert.equal(sc.source.type, 'crawl');
  assert.equal(sc.source.moduleSlug, 'demo');
  assert.equal(sc.source.downloadUrl, 'https://share.weiyun.com/abc');
  assert.equal(sc.scenes[0].name, '模组简介');
  assert.equal(sc.scenes[0].description, r.content);
});

test('正文导入：简介/背景/作者的话等前言不占第一幕，且保留为 intro', () => {
  const md = [
    '# 简介', '这是一个发生在雾港的故事。', '',
    '# 背景', '一九二五年，灯塔重新亮起。', '',
    '# 第一章 抵达雾港', '渡轮靠岸时，雾正浓。', '',
    '## 第二节 灯塔', '门轴发出呻吟。',
  ].join('\n');
  const sc = gen.scenarioFromText(md, { title: '前言测试' });
  assert.equal(sc.scenes.length, 2, '简介/背景不应生成可玩场景');
  assert.equal(sc.scenes[0].name, '第一章 抵达雾港');
  assert.match(sc.scenes[0].description, /渡轮靠岸/);
  assert.match(sc.scenes[1].description, /门轴/);
  assert.match(sc.intro, /这是一个发生在雾港的故事/);
  assert.equal(sc.scenes.some((x) => /简介|背景/.test(x.name)), false);
});

test('模组简介（crawl）：标记 onlyIntro、保留 intro、开局首条为正文并追加明确简介提示', () => {
  const sc = gen.scenarioFromCrawl(
    { slug: 'intro-only', title: '只有简介', url: 'https://www.cthulhuclub.com/coc-mod/intro-only/', rule: 'CoC 7th', players: '1 人', difficulty: '入门', era: '1920s', region: '未知', author: '某作者' },
    '这是一段模组简介正文，包含背景与氛围。', '',
  );
  assert.equal(sc.source.onlyIntro, true);
  assert.match(sc.intro, /模组简介正文/);
  const { store, dir } = freshStore();
  store.data.scenarios.unshift(sc);
  store.save();
  const g = games.createGame(store, { scenarioId: sc.id, characterId: 'builtin-linmo' });
  assert.equal(g.log[0].type, 'gm');
  assert.equal(g.log[0].meta.sceneIntro, true);
  assert.match(g.log[0].text, /模组简介/);
  assert.ok(g.log.some((e) => e.type === 'system' && /当前条目为模组简介/.test(e.text)), '应明确提示只有简介');
  fs.rmSync(dir, { recursive: true, force: true });
});
