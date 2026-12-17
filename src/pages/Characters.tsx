import { useEffect, useMemo, useState } from 'react';
import { call, deriveLocal, errMsg } from '../api';
import { Icon } from '../components/Icon';

const ATTRS = [
  { key: 'STR', label: '力量' }, { key: 'DEX', label: '敏捷' }, { key: 'INT', label: '智力' }, { key: 'CON', label: '体质' },
  { key: 'APP', label: '外貌' }, { key: 'POW', label: '意志' }, { key: 'SIZ', label: '体型' }, { key: 'EDU', label: '教育' },
];

function emptyCharacter() {
  return {
    id: '', name: '', occupation: '', age: 28, gender: '', birthplace: '',
    STR: 50, DEX: 50, INT: 50, CON: 50, APP: 50, POW: 50, SIZ: 50, EDU: 50,
    luck: 50, mythos: 0, hp: 0, mp: 0, san: 0,
    skills: [], items: [], background: '', notes: '', statuses: [],
  };
}

export default function Characters() {
  const [list, setList] = useState<any[]>([]);
  const [rules, setRules] = useState<any>({ skills: [], bases: {} });
  const [ed, setEd] = useState<any>(null);
  const [isNew, setIsNew] = useState(false);
  const [err, setErr] = useState('');
  const [toast, setToast] = useState('');
  const [saving, setSaving] = useState(false);
  const [rolling, setRolling] = useState(false);

  const reload = async (selectId?: string) => {
    try {
      const data = await call('characters:list');
      setList(data || []);
      if (selectId) {
        const hit = (data || []).find((c: any) => c.id === selectId);
        if (hit) { setEd(JSON.parse(JSON.stringify(hit))); setIsNew(false); }
      }
    } catch (e) {
      setErr(errMsg(e));
    }
  };

  useEffect(() => {
    (async () => {
      try {
        const data = (await call('characters:list')) || [];
        setList(data);
        // 首次进入自动展示第一张角色卡，避免右侧空着
        setEd((prev: any) => prev || (data[0] ? JSON.parse(JSON.stringify(data[0])) : null));
      } catch (e) { setErr(errMsg(e)); }
    })();
    call('rules:meta').then(setRules).catch(() => {});
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(''), 3200);
    return () => clearTimeout(t);
  }, [toast]);

  const readOnly = !!(ed && ed.builtin);
  const dv = useMemo(() => deriveLocal(ed || { CON: 50, SIZ: 50, POW: 50 }), [ed && ed.CON, ed && ed.SIZ, ed && ed.POW]);

  const pick = (c: any) => { setEd(JSON.parse(JSON.stringify(c))); setIsNew(false); setErr(''); setToast(''); };
  const startNew = () => { setEd(emptyCharacter()); setIsNew(true); setErr(''); setToast(''); };

  const patch = (p: any) => setEd((prev: any) => ({ ...prev, ...p }));

  const numField = (key: string, v: string) => {
    const n = v === '' ? 0 : Number(v);
    patch({ [key]: Number.isFinite(n) ? n : 0 });
  };

  const rollAttrs = async () => {
    setRolling(true);
    try {
      const r = await call('characters:roll');
      patch(r.attrs);
      setToast('已掷出八项属性，可继续手动微调');
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setRolling(false);
    }
  };

  const addSkill = () => {
    const skills = [...(ed.skills || []), { name: '', value: 20 }];
    patch({ skills });
  };

  const addCommonSkills = () => {
    const have = new Set((ed.skills || []).map((s: any) => s.name));
    const add: any[] = [];
    for (const name of rules.skills || []) {
      if (have.has(name)) continue;
      let base = rules.bases[name];
      if (name === '闪避') base = Math.floor((Number(ed.DEX) || 0) / 2);
      if (name === '母语') base = Number(ed.EDU) || 0;
      if (base == null) continue;
      add.push({ name, value: base });
    }
    patch({ skills: [...(ed.skills || []), ...add] });
    setToast(`已按基础值补齐 ${add.length} 项常见技能`);
  };

  const save = async () => {
    if (!ed) return;
    if (!String(ed.name || '').trim()) { setErr('请先填写调查员姓名'); return; }
    setSaving(true); setErr('');
    try {
      const payload: any = { ...ed };
      if (isNew) {
        delete payload.id; delete payload.hp; delete payload.mp; delete payload.san; delete payload.builtin;
      }
      payload.items = (ed.items || []).map((x: string) => String(x).trim()).filter(Boolean);
      payload.skills = (ed.skills || []).filter((s: any) => String(s.name || '').trim()).map((s: any) => ({ name: s.name.trim(), value: Number(s.value) || 0 }));
      const saved = await call('characters:save', payload);
      await reload(saved.id);
      setToast('角色卡已保存到本机');
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setSaving(false);
    }
  };

  const del = async (c: any, e: any) => {
    e.stopPropagation();
    if (!window.confirm(`删除角色卡「${c.name}」？`)) return;
    try {
      await call('characters:delete', c.id);
      if (ed && ed.id === c.id) { setEd(null); setIsNew(false); }
      await reload();
    } catch (er) { setErr(errMsg(er)); }
  };

  const dup = async (c: any, e: any) => {
    e.stopPropagation();
    try {
      const copy = await call('characters:duplicate', c.id);
      await reload(copy.id);
      setToast('已复制为副本，可直接编辑');
    } catch (er) { setErr(errMsg(er)); }
  };

  const exportOne = async (c: any, e: any) => {
    e.stopPropagation();
    try {
      const r = await call('characters:export', c.id);
      if (r && r.ok) setToast('已导出到：' + r.path);
    } catch (er) { setErr(errMsg(er)); }
  };

  const importFile = async () => {
    try {
      const r = await call('characters:importFile');
      if (r && r.ok) { await reload(r.character.id); setToast(`已导入角色卡「${r.character.name}」`); }
    } catch (er) { setErr(errMsg(er)); }
  };

  const copyCurrentToNew = async () => {
    if (!ed || !ed.id) return;
    try {
      const copy = await call('characters:duplicate', ed.id);
      await reload(copy.id);
      setToast('已复制为副本，可直接编辑');
    } catch (er) { setErr(errMsg(er)); }
  };

  return (
    <div className="page characters">
      <div className="page-head">
        <div>
          <h1 className="page-title"><Icon name="user" size={22} /> 角色卡</h1>
          <p className="page-desc">属性自动算出 HP、MP、SAN 与闪避，支持 JSON 导入导出。</p>
        </div>
        <div className="page-actions">
          <button className="btn ghost" onClick={importFile}><Icon name="save" /> 导入 JSON</button>
          <button className="btn primary" onClick={startNew}><Icon name="plus" /> 新建角色卡</button>
        </div>
      </div>

      {err && <div className="banner error">{err}</div>}
      {toast && <div className="banner ok">{toast}</div>}

      <div className="split">
        <aside className="list-col panel">
          <div className="list-col-title">我的调查员（{list.length}）</div>
          <div className="char-list">
            {list.map((c) => (
              <div key={c.id} className={'char-card' + (ed && ed.id === c.id ? ' active' : '')} onClick={() => pick(c)}>
                <div className="char-card-top">
                  <div className="char-name">{c.name}{c.builtin && <span className="tag gold">示例</span>}</div>
                  <div className="char-job">{c.occupation || '调查员'} · {c.age} 岁</div>
                </div>
                <div className="char-pills">
                  <span className="pill hp">HP {c.hp}/{c.hpMax}</span>
                  <span className="pill san">SAN {c.san}</span>
                  <span className="pill mp">MP {c.mp}/{c.mpMax}</span>
                </div>
                <div className="char-card-actions">
                  <button className="btn icon ghost" title="复制为副本" onClick={(e) => dup(c, e)}><Icon name="copy" size={14} /></button>
                  <button className="btn icon ghost" title="导出 JSON" onClick={(e) => exportOne(c, e)}><Icon name="save" size={14} /></button>
                  {!c.builtin && <button className="btn icon ghost danger" title="删除" onClick={(e) => del(c, e)}><Icon name="trash" size={14} /></button>}
                </div>
              </div>
            ))}
          </div>
        </aside>

        <section className="form-col panel">
          {!ed ? (
            <div className="empty-state">
              <div className="empty-title">选择一张角色卡，或新建一位调查员</div>
              <button className="btn primary" onClick={startNew}><Icon name="plus" /> 新建角色卡</button>
            </div>
          ) : (
            <>
              <div className="form-head">
                <div>
                  <div className="form-title">{isNew ? '新建调查员' : readOnly ? '查看示例调查员' : '编辑调查员'}</div>
                </div>
                {readOnly && <button className="btn" onClick={copyCurrentToNew}><Icon name="copy" /> 复制为副本并编辑</button>}
              </div>

              {readOnly && <div className="banner info">内置示例 · 只读</div>}

              <div className="section-title">基本资料</div>
              <div className="grid-3">
                <label className="field"><span className="field-label">姓名 *</span><input className="input" value={ed.name} disabled={readOnly} onChange={(e) => patch({ name: e.target.value })} placeholder="如：林默" /></label>
                <label className="field"><span className="field-label">职业</span><input className="input" value={ed.occupation} disabled={readOnly} onChange={(e) => patch({ occupation: e.target.value })} placeholder="如：记者" /></label>
                <label className="field"><span className="field-label">年龄</span><input className="input" type="number" value={ed.age} disabled={readOnly} onChange={(e) => numField('age', e.target.value)} /></label>
                <label className="field"><span className="field-label">性别</span><input className="input" value={ed.gender} disabled={readOnly} onChange={(e) => patch({ gender: e.target.value })} /></label>
                <label className="field"><span className="field-label">出生地</span><input className="input" value={ed.birthplace} disabled={readOnly} onChange={(e) => patch({ birthplace: e.target.value })} /></label>
                <label className="field"><span className="field-label">幸运</span><input className="input" type="number" value={ed.luck} disabled={readOnly} onChange={(e) => numField('luck', e.target.value)} /></label>
              </div>

              <div className="section-head">
                <div className="section-title">属性（CoC 7th）</div>
                {!readOnly && <button className="btn sm ghost" onClick={rollAttrs} disabled={rolling}><Icon name="dice" size={14} /> {rolling ? '掷骰中…' : '随机生成属性'}</button>}
              </div>
              <div className="attr-grid">
                {ATTRS.map((a) => (
                  <label key={a.key} className="attr-field">
                    <span className="attr-label">{a.label}<b>{a.key}</b></span>
                    <input className="input" type="number" value={(ed as any)[a.key]} disabled={readOnly} onChange={(e) => numField(a.key, e.target.value)} />
                  </label>
                ))}
              </div>

              <div className="derived-panel">
                <div className="derived-item"><span>HP 上限</span><b>{dv.hpMax}</b></div>
                <div className="derived-item"><span>MP 上限</span><b>{dv.mpMax}</b></div>
                <div className="derived-item"><span>SAN 初始</span><b>{dv.sanStart}</b></div>
                <div className="derived-item"><span>闪避（敏捷/2）</span><b>{Math.floor((Number(ed.DEX) || 0) / 2)}</b></div>
                <div className="derived-item"><span>母语（教育）</span><b>{Number(ed.EDU) || 0}</b></div>
              </div>
              <div className="grid-4">
                <label className="field"><span className="field-label">当前 HP</span>
                  <input className="input" type="number" value={isNew ? dv.hpMax : ed.hp} disabled={readOnly || isNew} onChange={(e) => numField('hp', e.target.value)} />
                </label>
                <label className="field"><span className="field-label">当前 SAN</span>
                  <input className="input" type="number" value={isNew ? dv.sanStart : ed.san} disabled={readOnly || isNew} onChange={(e) => numField('san', e.target.value)} />
                </label>
                <label className="field"><span className="field-label">当前 MP</span>
                  <input className="input" type="number" value={isNew ? dv.mpMax : ed.mp} disabled={readOnly || isNew} onChange={(e) => numField('mp', e.target.value)} />
                </label>
                <label className="field"><span className="field-label">克苏鲁神话</span>
                  <input className="input" type="number" value={ed.mythos} disabled={readOnly} onChange={(e) => numField('mythos', e.target.value)} />
                </label>
              </div>
              {isNew && <div className="derived-note">新建时当前值取上限</div>}

              <div className="section-head">
                <div className="section-title">技能（{(ed.skills || []).length}）</div>
                {!readOnly && (
                  <div className="row-gap">
                    <button className="btn sm ghost" onClick={addCommonSkills}><Icon name="plus" size={14} /> 补齐常见技能</button>
                    <button className="btn sm" onClick={addSkill}><Icon name="plus" size={14} /> 添加技能</button>
                  </div>
                )}
              </div>
              <datalist id="skill-names">
                {(rules.skills || []).map((s: string) => <option key={s} value={s} />)}
              </datalist>
              <div className="skill-table">
                <div className="skill-head"><span>技能名</span><span>技能值</span><span /></div>
                <div className="skill-rows">
                  {(ed.skills || []).map((s: any, i: number) => (
                    <div className="skill-row" key={i}>
                      <input className="input" list="skill-names" value={s.name} disabled={readOnly} placeholder="如：侦查"
                        onChange={(e) => { const skills = [...ed.skills]; skills[i] = { ...s, name: e.target.value }; patch({ skills }); }} />
                      <input className="input" type="number" value={s.value} disabled={readOnly}
                        onChange={(e) => { const skills = [...ed.skills]; skills[i] = { ...s, value: e.target.value === '' ? 0 : Number(e.target.value) }; patch({ skills }); }} />
                      {!readOnly && <button className="btn icon ghost danger" title="移除" onClick={() => { const skills = ed.skills.filter((_: any, j: number) => j !== i); patch({ skills }); }}><Icon name="trash" size={14} /></button>}
                    </div>
                  ))}
                  {(ed.skills || []).length === 0 && <div className="empty-inline">还没有技能</div>}
                </div>
              </div>

              <div className="section-title">物品</div>
              <textarea className="input" rows={2} disabled={readOnly} placeholder="每行一件，例如：手电筒 / 笔记本 / 怀表" value={(ed.items || []).join('\n')}
                onChange={(e) => patch({ items: e.target.value.split('\n').map((x) => x.trim()).filter(Boolean) })} />

              <div className="section-title">背景故事</div>
              <textarea className="input" rows={3} disabled={readOnly} placeholder="外貌、思想、理念、羁绊、弱点……" value={ed.background || ''} onChange={(e) => patch({ background: e.target.value })} />

              {!readOnly && (
                <div className="form-foot">
                  <button className="btn primary lg" onClick={save} disabled={saving}><Icon name="save" /> {saving ? '保存中…' : '保存角色卡'}</button>
                  <button className="btn ghost" onClick={() => { if (isNew) { setEd(null); setIsNew(false); } else reload(ed.id); }}>放弃改动</button>
                </div>
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
