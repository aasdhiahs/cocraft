import { useEffect, useState } from 'react';
import { call, errMsg, uid } from '../api';
import { Icon } from '../components/Icon';

function sourceLabel(sc: any): string {
  if (sc.builtin) return '内置示例';
  const t = sc.source && sc.source.type;
  if (t === 'ai') return 'AI 生成';
  if (t === 'template') return '模板生成';
  if (t === 'crawl') return '模组库 · 简介';
  if (t === 'import') return sc.source.moduleTitle ? `导入 · ${sc.source.moduleTitle}` : '导入正文';
  return '自创';
}

function sourceClass(sc: any): string {
  if (sc.builtin) return 'tag gold';
  const t = sc.source && sc.source.type;
  if (t === 'ai' || t === 'template') return 'tag gold';
  if (t === 'crawl') return 'tag';
  if (t === 'import') return 'tag';
  return 'tag';
}

const DIFFS = ['入门', '普通', '困难'];
const CLUE_DIFFS = [
  { v: 'regular', l: '常规' },
  { v: 'hard', l: '困难' },
  { v: 'extreme', l: '极难' },
];

export default function Workshop({ initialId }: { initialId?: string }) {
  const [list, setList] = useState<any[]>([]);
  const [rules, setRules] = useState<any>({ skills: [] });
  const [ed, setEd] = useState<any>(null);
  const [err, setErr] = useState('');
  const [toast, setToast] = useState('');
  const [saving, setSaving] = useState(false);
  const [idea, setIdea] = useState('');
  const [genBusy, setGenBusy] = useState(false);

  const reload = async (selectId?: string) => {
    try {
      const data = await call('scenarios:list');
      setList(data || []);
      const target = selectId ? (data || []).find((s: any) => s.id === selectId) : null;
      if (target) setEd(JSON.parse(JSON.stringify(target)));
      else if (!selectId) setEd((prev: any) => prev || (data && data[0] ? JSON.parse(JSON.stringify(data[0])) : null));
    } catch (e) { setErr(errMsg(e)); }
  };

  useEffect(() => {
    reload(initialId || undefined);
    call('rules:meta').then(setRules).catch(() => {});
  }, [initialId]);

  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(''), 3600); return () => clearTimeout(t); }, [toast]);

  const readOnly = !!ed?.builtin;
  const mut = (fn: (d: any) => void) => setEd((prev: any) => { if (!prev) return prev; const d = JSON.parse(JSON.stringify(prev)); fn(d); return d; });

  const select = (sc: any) => { setEd(JSON.parse(JSON.stringify(sc))); setErr(''); };

  const newBlank = () => {
    setEd({
      title: '未命名剧本', meta: { rule: 'CoC 7th', players: '1 人', duration: '约 20 分钟', difficulty: '入门', era: '1920s', region: '', author: '', sourceUrl: '' },
      synopsis: '', intro: '',
      scenes: [{ id: uid('s'), name: '第一幕', description: '', atmosphere: '', clues: [], sanCheck: null }],
      npcs: [], endings: [{ id: uid('end'), title: '结局', text: '' }], source: { type: 'custom' },
    });
    setErr(''); setToast('已新建空白剧本，记得保存');
  };

  const save = async () => {
    if (!ed || readOnly) return;
    if (!String(ed.title || '').trim()) { setErr('请填写剧本标题'); return; }
    setSaving(true); setErr('');
    try {
      const saved = await call('scenarios:save', ed);
      await reload(saved.id);
      setToast('剧本已保存到本机');
    } catch (e) { setErr(errMsg(e)); }
    finally { setSaving(false); }
  };

  const dup = async () => {
    if (!ed) return;
    try {
      const copy = await call('scenarios:duplicate', ed.id);
      await reload(copy.id);
      setToast('已复制为副本，可直接编辑');
    } catch (e) { setErr(errMsg(e)); }
  };

  const del = async () => {
    if (!ed || ed.builtin) return;
    if (!window.confirm(`删除剧本《${ed.title}》？此操作不可恢复。`)) return;
    try {
      const id = ed.id;
      await call('scenarios:delete', id);
      setEd(null);
      const data = await call('scenarios:list');
      setList(data || []);
      if (data && data[0]) setEd(JSON.parse(JSON.stringify(data[0])));
    } catch (e) { setErr(errMsg(e)); }
  };

  const exportOne = async () => {
    if (!ed) return;
    try {
      const r = await call('scenarios:export', ed.id);
      if (r && r.ok) setToast('已导出：' + r.path);
    } catch (e) { setErr(errMsg(e)); }
  };

  const importFile = async () => {
    try {
      const r = await call('scenarios:importFile');
      if (r && r.ok) { await reload(r.scenario.id); setToast(`已导入《${r.scenario.title}》，可在编辑器中补充线索与真相`); }
    } catch (e) { setErr(errMsg(e)); }
  };

  const generate = async () => {
    const text = idea.trim();
    if (!text) { setErr('先写一句灵感，例如：旧公寓里多出来的第四层'); return; }
    setGenBusy(true); setErr('');
    try {
      const r = await call('scenarios:generate', { idea: text });
      await reload(r.scenario.id);
      setToast(r.notice || (r.engine === 'ai' ? 'AI 已生成剧本并保存，可继续逐段修改' : '已用本地模板生成剧本并保存，可继续修改'));
    } catch (e) { setErr(errMsg(e)); }
    finally { setGenBusy(false); }
  };

  const sceneCount = (sc: any) => sc.scenes?.length || 0;
  const clueCount = (sc: any) => (sc.scenes || []).reduce((n: number, s: any) => n + (s.clues?.length || 0), 0);

  return (
    <div className="page workshop">
      <div className="page-head">
        <div>
          <h1 className="page-title"><Icon name="quill" size={22} /> 剧本工坊</h1>
          <p className="page-desc">写一幕，给线索标上技能与难度，守密人就能照着带团。</p>
        </div>
        <div className="page-actions">
          <button className="btn ghost" onClick={importFile}><Icon name="save" /> 导入剧本文件</button>
          <button className="btn" onClick={newBlank}><Icon name="plus" /> 新建空白剧本</button>
        </div>
      </div>

      {err && <div className="banner error">{err}</div>}
      {toast && <div className="banner ok">{toast}</div>}

      <div className="ws-grid">
        <aside className="ws-side panel">
          <div className="gen-mini">
            <div className="panel-title"><Icon name="sparkle" /> 一句话生成</div>
            <div className="gen-row">
              <input className="input" placeholder="一个念头，如：会走动的灯塔" value={idea} maxLength={60}
                onChange={(e) => setIdea(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && !genBusy) generate(); }} />
              <button className="btn sm" onClick={generate} disabled={genBusy}>{genBusy ? '落笔中…' : '生成'}</button>
            </div>
          </div>
          <div className="list-col-title">全部剧本（{list.length}）</div>
          <div className="ws-list">
            {list.map((sc) => (
              <div key={sc.id} className={'ws-item' + (ed && ed.id === sc.id ? ' active' : '')} onClick={() => select(sc)}>
                <div className="ws-item-title">{sc.title}</div>
                <div className="ws-item-meta">
                  <span className={sourceClass(sc)}>{sourceLabel(sc)}</span>
                  <span className="ws-item-nums">{sceneCount(sc)} 幕 · {clueCount(sc)} 线索</span>
                </div>
              </div>
            ))}
          </div>
        </aside>

        <section className="ws-editor panel">
          {!ed ? (
            <div className="empty-state">
              <div className="empty-title">还没有选中剧本</div>
              <div className="empty-desc">从左侧选择，或新建 / 生成一个。</div>
            </div>
          ) : (
            <>
              <div className="editor-head">
                <div className="editor-title-wrap">
                  <span className={sourceClass(ed)}>{sourceLabel(ed)}</span>
                  <span className="ws-item-nums">{sceneCount(ed)} 幕 · {clueCount(ed)} 线索</span>
                </div>
                <div className="row-gap">
                  {readOnly ? (
                    <button className="btn primary" onClick={dup}><Icon name="copy" /> 复制为副本并编辑</button>
                  ) : (
                    <>
                      <button className="btn" onClick={dup}><Icon name="copy" /> 复制</button>
                      <button className="btn" onClick={exportOne}><Icon name="save" /> 导出 .cocmod</button>
                      <button className="btn danger ghost" onClick={del}><Icon name="trash" /> 删除</button>
                      <button className="btn primary" onClick={save} disabled={saving}><Icon name="save" /> {saving ? '保存中…' : '保存剧本'}</button>
                    </>
                  )}
                </div>
              </div>
              {readOnly && <div className="banner info">内置示例 · 只读</div>}

              <fieldset className="editor-body" disabled={readOnly}>
                <label className="field">
                  <span className="field-label">剧本标题</span>
                  <input className="input title-input" value={ed.title} onChange={(e) => mut((d) => { d.title = e.target.value; })} placeholder="给这个团起个名字" />
                </label>

                <div className="section-title">基本信息</div>
                <div className="grid-3">
                  <label className="field"><span className="field-label">规则版本</span><input className="input" value={ed.meta?.rule || ''} onChange={(e) => mut((d) => { d.meta.rule = e.target.value; })} /></label>
                  <label className="field"><span className="field-label">建议人数</span><input className="input" value={ed.meta?.players || ''} onChange={(e) => mut((d) => { d.meta.players = e.target.value; })} /></label>
                  <label className="field"><span className="field-label">时长</span><input className="input" value={ed.meta?.duration || ''} onChange={(e) => mut((d) => { d.meta.duration = e.target.value; })} /></label>
                  <label className="field"><span className="field-label">难度</span>
                    <select className="input" value={ed.meta?.difficulty || '普通'} onChange={(e) => mut((d) => { d.meta.difficulty = e.target.value; })}>
                      {DIFFS.map((v) => <option key={v} value={v}>{v}</option>)}
                      {!DIFFS.includes(ed.meta?.difficulty) && ed.meta?.difficulty && <option value={ed.meta.difficulty}>{ed.meta.difficulty}</option>}
                    </select>
                  </label>
                  <label className="field"><span className="field-label">年代</span><input className="input" value={ed.meta?.era || ''} onChange={(e) => mut((d) => { d.meta.era = e.target.value; })} /></label>
                  <label className="field"><span className="field-label">地域背景</span><input className="input" value={ed.meta?.region || ''} onChange={(e) => mut((d) => { d.meta.region = e.target.value; })} /></label>
                  <label className="field"><span className="field-label">作者</span><input className="input" value={ed.meta?.author || ''} onChange={(e) => mut((d) => { d.meta.author = e.target.value; })} /></label>
                  <label className="field span-2"><span className="field-label">原帖链接（可选）</span><input className="input" value={ed.meta?.sourceUrl || ''} onChange={(e) => mut((d) => { d.meta.sourceUrl = e.target.value; })} placeholder="https://…" /></label>
                </div>

                <div className="section-title">开团导语</div>
                <textarea className="input" rows={3} value={ed.intro || ''} placeholder="开局时念给调查员听的第一段话（第二人称）" onChange={(e) => mut((d) => { d.intro = e.target.value; })} />

                <div className="section-title">真相与禁区（仅守密人可见）</div>
                <textarea className="input" rows={4} value={ed.synopsis || ''} placeholder="把真正的答案写在这里：发生了什么、谁在说谎、结局的真相。AI 守密人不会向玩家透露这里的内容。" onChange={(e) => mut((d) => { d.synopsis = e.target.value; })} />

                <div className="section-head">
                  <div className="section-title">场景（{(ed.scenes || []).length} 幕）</div>
                  <button className="btn sm" onClick={() => mut((d) => { d.scenes.push({ id: uid('s'), name: `第 ${d.scenes.length + 1} 幕`, description: '', atmosphere: '', clues: [], sanCheck: null }); })}><Icon name="plus" size={14} /> 添加一幕</button>
                </div>

                {(ed.scenes || []).map((sc: any, si: number) => (
                  <div className="scene-card" key={sc.id}>
                    <div className="scene-head">
                      <span className="scene-index">第 {si + 1} 幕</span>
                      <input className="input scene-name" value={sc.name} onChange={(e) => mut((d) => { d.scenes[si].name = e.target.value; })} placeholder="场景名，如：第一幕 · 雾中的礁石码头" />
                      <button className="btn icon ghost danger" title="删除本幕" disabled={(ed.scenes || []).length <= 1} onClick={() => mut((d) => { d.scenes.splice(si, 1); })}><Icon name="trash" size={14} /></button>
                    </div>
                    <div className="grid-2">
                      <label className="field"><span className="field-label">场景描述</span><textarea className="input" rows={3} value={sc.description || ''} placeholder="玩家进入时看到、听到、闻到的细节" onChange={(e) => mut((d) => { d.scenes[si].description = e.target.value; })} /></label>
                      <div>
                        <label className="field"><span className="field-label">氛围</span><input className="input" value={sc.atmosphere || ''} placeholder="一句话氛围" onChange={(e) => mut((d) => { d.scenes[si].atmosphere = e.target.value; })} /></label>
                        <label className="check-line">
                          <input type="checkbox" checked={!!(sc.sanCheck && sc.sanCheck.enter)} onChange={(e) => mut((d) => { d.scenes[si].sanCheck = e.target.checked ? { enter: true, successLoss: '0', failLoss: '1' } : null; })} />
                          进入本幕时触发 SAN 检定
                        </label>
                        {sc.sanCheck && sc.sanCheck.enter && (
                          <div className="grid-2 tight">
                            <label className="field"><span className="field-label">成功损失</span><input className="input" value={sc.sanCheck.successLoss || '0'} onChange={(e) => mut((d) => { d.scenes[si].sanCheck.successLoss = e.target.value; })} placeholder="0 或 1" /></label>
                            <label className="field"><span className="field-label">失败损失</span><input className="input" value={sc.sanCheck.failLoss || '1'} onChange={(e) => mut((d) => { d.scenes[si].sanCheck.failLoss = e.target.value; })} placeholder="1d3、1d6…" /></label>
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="clue-head">
                      <span className="field-label">本幕线索（{(sc.clues || []).length}）</span>
                      <button className="btn sm ghost" onClick={() => mut((d) => { d.scenes[si].clues.push({ id: uid('c'), name: '', hint: '', text: '', skill: '侦查', difficulty: 'regular' }); })}><Icon name="plus" size={13} /> 添加线索</button>
                    </div>
                    {(sc.clues || []).map((cl: any, ci: number) => (
                      <div className="clue-card" key={cl.id}>
                        <div className="clue-row">
                          <input className="input" value={cl.name} placeholder="线索名（如：木桩上的抓痕）" onChange={(e) => mut((d) => { d.scenes[si].clues[ci].name = e.target.value; })} />
                          <select className="input" value={cl.skill || '侦查'} onChange={(e) => mut((d) => { d.scenes[si].clues[ci].skill = e.target.value; })}>
                            {(rules.skills || []).map((s: string) => <option key={s} value={s}>{s}</option>)}
                            {cl.skill && !(rules.skills || []).includes(cl.skill) && <option value={cl.skill}>{cl.skill}</option>}
                          </select>
                          <select className="input narrow" value={cl.difficulty || 'regular'} onChange={(e) => mut((d) => { d.scenes[si].clues[ci].difficulty = e.target.value; })}>
                            {CLUE_DIFFS.map((o) => <option key={o.v} value={o.v}>{o.l}</option>)}
                          </select>
                          <button className="btn icon ghost danger" title="删除线索" onClick={() => mut((d) => { d.scenes[si].clues.splice(ci, 1); })}><Icon name="trash" size={14} /></button>
                        </div>
                        <input className="input" value={cl.hint || ''} placeholder="玩家可尝试的动作（如：查看码头的木桩）—— 会变成建议行动按钮" onChange={(e) => mut((d) => { d.scenes[si].clues[ci].hint = e.target.value; })} />
                        <textarea className="input" rows={2} value={cl.text || ''} placeholder="发现后展示给玩家的线索内容" onChange={(e) => mut((d) => { d.scenes[si].clues[ci].text = e.target.value; })} />
                      </div>
                    ))}
                  </div>
                ))}

                <div className="section-head">
                  <div className="section-title">NPC（{(ed.npcs || []).length}）</div>
                  <button className="btn sm" onClick={() => mut((d) => { d.npcs = d.npcs || []; d.npcs.push({ id: uid('npc'), name: '', role: '', description: '', style: '', secret: '' }); })}><Icon name="plus" size={14} /> 添加 NPC</button>
                </div>
                {(ed.npcs || []).map((n: any, ni: number) => (
                  <div className="npc-card" key={n.id}>
                    <div className="clue-row">
                      <input className="input" value={n.name} placeholder="姓名" onChange={(e) => mut((d) => { d.npcs[ni].name = e.target.value; })} />
                      <input className="input" value={n.role || ''} placeholder="身份（如：灯塔看守人）" onChange={(e) => mut((d) => { d.npcs[ni].role = e.target.value; })} />
                      <button className="btn icon ghost danger" title="删除 NPC" onClick={() => mut((d) => { d.npcs.splice(ni, 1); })}><Icon name="trash" size={14} /></button>
                    </div>
                    <input className="input" value={n.description || ''} placeholder="一句话公开描述（玩家可能看到的）" onChange={(e) => mut((d) => { d.npcs[ni].description = e.target.value; })} />
                    <div className="grid-2 tight">
                      <input className="input" value={n.style || ''} placeholder="说话风格 / 语气" onChange={(e) => mut((d) => { d.npcs[ni].style = e.target.value; })} />
                      <input className="input" value={n.secret || ''} placeholder="秘密（仅守密人知道）" onChange={(e) => mut((d) => { d.npcs[ni].secret = e.target.value; })} />
                    </div>
                  </div>
                ))}

                <div className="section-head">
                  <div className="section-title">结局（{(ed.endings || []).length}）</div>
                  <button className="btn sm" onClick={() => mut((d) => { d.endings = d.endings || []; d.endings.push({ id: uid('end'), title: '结局', text: '' }); })}><Icon name="plus" size={14} /> 添加结局</button>
                </div>
                {(ed.endings || []).map((en: any, ei: number) => (
                  <div className="ending-edit" key={en.id}>
                    <div className="clue-row">
                      <input className="input" value={en.title} placeholder="结局标题" onChange={(e) => mut((d) => { d.endings[ei].title = e.target.value; })} />
                      <button className="btn icon ghost danger" title="删除结局" onClick={() => mut((d) => { d.endings.splice(ei, 1); })}><Icon name="trash" size={14} /></button>
                    </div>
                    <textarea className="input" rows={2} value={en.text || ''} placeholder="结局旁白；离线模板守秘在玩家走到最后一幕末尾时使用第一个结局" onChange={(e) => mut((d) => { d.endings[ei].text = e.target.value; })} />
                  </div>
                ))}
              </fieldset>

              {!readOnly && (
                <div className="form-foot">
                  <button className="btn primary lg" onClick={save} disabled={saving}><Icon name="save" /> {saving ? '保存中…' : '保存剧本'}</button>
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
