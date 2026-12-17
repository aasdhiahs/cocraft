const ATTRS = [
  { key: 'STR', label: '力量' }, { key: 'DEX', label: '敏捷' }, { key: 'INT', label: '智力' }, { key: 'CON', label: '体质' },
  { key: 'APP', label: '外貌' }, { key: 'POW', label: '意志' }, { key: 'SIZ', label: '体型' }, { key: 'EDU', label: '教育' },
];

export default function CharacterPanel({ ch }: { ch: any }) {
  const pct = (v: number, max: number) => Math.max(0, Math.min(100, max ? Math.round((Number(v) / max) * 100) : 0));
  const skills = [...(ch.skills || [])].sort((a: any, b: any) => b.value - a.value);
  return (
    <aside className="play-left panel">
      <div className="pc-head">
        <div className="pc-name">{ch.name}</div>
        <div className="pc-job">{ch.occupation || '调查员'} · {ch.age} 岁</div>
      </div>
      <div className="bars">
        <div className="bar-row">
          <div className="bar-label"><span>HP</span><b>{ch.hp}/{ch.hpMax}</b></div>
          <div className="bar"><div className="bar-fill hp" style={{ width: pct(ch.hp, ch.hpMax) + '%' }} /></div>
        </div>
        <div className="bar-row">
          <div className="bar-label"><span>SAN</span><b>{ch.san}/99</b></div>
          <div className="bar"><div className="bar-fill san" style={{ width: pct(ch.san, 99) + '%' }} /></div>
        </div>
        <div className="bar-row">
          <div className="bar-label"><span>MP</span><b>{ch.mp}/{ch.mpMax}</b></div>
          <div className="bar"><div className="bar-fill mp" style={{ width: pct(ch.mp, ch.mpMax) + '%' }} /></div>
        </div>
      </div>
      {(ch.statuses || []).length > 0 && (
        <div className="pc-statuses">
          {ch.statuses.map((s: string) => <span key={s} className="tag red">{s}</span>)}
        </div>
      )}
      <div className="pc-attrs">
        {ATTRS.map((a) => (
          <div className="pc-attr" key={a.key}><span>{a.label}</span><b>{(ch as any)[a.key]}</b></div>
        ))}
      </div>
      <div className="pc-section">技能</div>
      <div className="pc-skills">
        {skills.map((s: any) => (
          <div className="pc-skill" key={s.name}><span>{s.name}</span><b>{s.value}</b></div>
        ))}
      </div>
      {(ch.items || []).length > 0 && (
        <>
          <div className="pc-section">随身物品</div>
          <div className="pc-items">{ch.items.join('、')}</div>
        </>
      )}
    </aside>
  );
}
