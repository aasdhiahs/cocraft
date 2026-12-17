const ATTRS = [
  { key: 'STR', label: '力量' }, { key: 'DEX', label: '敏捷' }, { key: 'INT', label: '智力' }, { key: 'CON', label: '体质' },
  { key: 'APP', label: '外貌' }, { key: 'POW', label: '意志' }, { key: 'SIZ', label: '体型' }, { key: 'EDU', label: '教育' },
];

/** 缺失/NaN 统一显示 —，避免旧角色卡或联机投影缺字段时出现空白或 NaN */
function val(v: any): any {
  if (v === undefined || v === null || v === '') return '—';
  if (typeof v === 'number' && !Number.isFinite(v)) return '—';
  return v;
}

export default function CharacterPanel({ ch }: { ch: any }) {
  const c = ch || {};
  const num = (v: any) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? NaN : Number(v));
  const pct = (v: any, max: any) => {
    const n = num(v);
    const m = num(max);
    if (!Number.isFinite(n) || !Number.isFinite(m) || m <= 0) return 0;
    return Math.max(0, Math.min(100, Math.round((n / m) * 100)));
  };
  const skills = [...(c.skills || [])].sort((a: any, b: any) => Number(b.value) - Number(a.value));
  const age = val(c.age);
  return (
    <aside className="play-left panel">
      <div className="pc-head">
        <div className="pc-name">{c.name || '调查员'}</div>
        <div className="pc-job">{c.occupation || '调查员'} · {age === '—' ? '年龄 —' : `${age} 岁`}</div>
        {(c.gender || c.birthplace) && (
          <div className="pc-bio">{[c.gender, c.birthplace].filter(Boolean).join(' · ')}</div>
        )}
      </div>
      <div className="bars">
        <div className="bar-row">
          <div className="bar-label"><span>HP</span><b>{val(c.hp)}/{val(c.hpMax)}</b></div>
          <div className="bar"><div className="bar-fill hp" style={{ width: pct(c.hp, c.hpMax) + '%' }} /></div>
        </div>
        <div className="bar-row">
          <div className="bar-label"><span>SAN</span><b>{val(c.san)}/{val(c.sanMax) === '—' ? 99 : val(c.sanMax)}</b></div>
          <div className="bar"><div className="bar-fill san" style={{ width: pct(c.san, val(c.sanMax) === '—' ? 99 : c.sanMax) + '%' }} /></div>
        </div>
        <div className="bar-row">
          <div className="bar-label"><span>MP</span><b>{val(c.mp)}/{val(c.mpMax)}</b></div>
          <div className="bar"><div className="bar-fill mp" style={{ width: pct(c.mp, c.mpMax) + '%' }} /></div>
        </div>
      </div>
      {(c.statuses || []).length > 0 && (
        <div className="pc-statuses">
          {c.statuses.map((s: string) => <span key={s} className="tag red">{s}</span>)}
        </div>
      )}
      <div className="pc-attrs">
        {ATTRS.map((a) => (
          <div className="pc-attr" key={a.key}><span>{a.label}</span><b>{val((c as any)[a.key])}</b></div>
        ))}
      </div>
      <div className="pc-attrs pc-attrs-extra">
        <div className="pc-attr"><span>幸运</span><b>{val(c.luck)}</b></div>
        <div className="pc-attr"><span>神话</span><b>{val(c.mythos)}</b></div>
        <div className="pc-attr"><span>年龄</span><b>{age}</b></div>
        <div className="pc-attr"><span>移动</span><b>{val(c.mov)}</b></div>
      </div>
      <div className="pc-section">技能</div>
      <div className="pc-skills">
        {skills.length === 0 && <div className="pc-items">暂无技能数据</div>}
        {skills.map((s: any) => (
          <div className="pc-skill" key={s.name}><span>{s.name}</span><b>{val(s.value)}</b></div>
        ))}
      </div>
      {(c.weapons || []).length > 0 && (
        <>
          <div className="pc-section">武器</div>
          <div className="pc-items">
            {c.weapons.map((w: any, i: number) => (
              <div key={i}>{[w.name, w.damage, w.note].filter(Boolean).join(' · ')}</div>
            ))}
          </div>
        </>
      )}
      {(c.items || []).length > 0 && (
        <>
          <div className="pc-section">随身物品</div>
          <div className="pc-items">{c.items.join('、')}</div>
        </>
      )}
    </aside>
  );
}
