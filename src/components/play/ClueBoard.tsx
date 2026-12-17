import { useState, type ReactNode } from 'react';

type Tab = 'clues' | 'items' | 'npcs' | 'checks';

export default function ClueBoard({
  clueMap, found, handouts, npcs, checks, sceneFound, sceneCluesTotal, totalClues, playersBlock,
}: {
  clueMap: Record<string, any>;
  found: string[];
  handouts: any[];
  npcs: any[];
  checks: any[];
  sceneFound: number;
  sceneCluesTotal: number;
  totalClues: number;
  playersBlock?: ReactNode;
}) {
  const [tab, setTab] = useState<Tab>('clues');
  return (
    <aside className="play-right panel">
      {playersBlock}
      <div className="side-tabs">
        {([
          ['clues', `线索 ${found.length}`],
          ['items', `物件 ${handouts.length}`],
          ['npcs', `人物 ${npcs.length}`],
          ['checks', `检定 ${checks.length}`],
        ] as [Tab, string][]).map(([k, label]) => (
          <button key={k} className={'side-tab' + (tab === k ? ' active' : '')} onClick={() => setTab(k)}>{label}</button>
        ))}
      </div>

      {tab === 'clues' && (
        <div className="side-panel">
          <div className="side-progress">本幕 {sceneFound}/{sceneCluesTotal || '—'} · 全剧 {found.length}/{totalClues || found.length}</div>
          {found.length === 0 && <div className="empty-inline">还没有发现任何线索。试着调查四周。</div>}
          {found.map((id) => {
            const c = clueMap[id];
            if (!c) return null;
            return (
              <div className="clue-item" key={id}>
                <div className="clue-item-head"><b>{c.name}</b><span className="tag gold">{c.skill}</span></div>
                <p>{c.text}</p>
                <div className="clue-item-src">{c.sceneName}</div>
              </div>
            );
          })}
        </div>
      )}

      {tab === 'items' && (
        <div className="side-panel">
          {handouts.length === 0 && <div className="empty-inline">还没有获得信件、物件或 handout。</div>}
          {handouts.map((h: any) => (
            <div className="clue-item" key={h.id}>
              <div className="clue-item-head"><b>{h.title}</b></div>
              <p style={{ whiteSpace: 'pre-wrap' }}>{h.content}</p>
            </div>
          ))}
        </div>
      )}

      {tab === 'npcs' && (
        <div className="side-panel">
          {npcs.length === 0 && <div className="empty-inline">这个剧本没有登记 NPC。</div>}
          {npcs.map((n: any) => (
            <div className="clue-item" key={n.id}>
              <div className="clue-item-head"><b>{n.name}</b><span className="tag">{n.role || 'NPC'}</span></div>
              <p>{n.description}</p>
            </div>
          ))}
        </div>
      )}

      {tab === 'checks' && (
        <div className="side-panel">
          {checks.length === 0 && <div className="empty-inline">还没有进行过检定。</div>}
          {checks.slice().reverse().map((c: any) => (
            <div className={'check-line lv-' + (c.meta?.level || 'dice')} key={c.id}>
              <span className="check-dot" />
              <span>{c.text}</span>
            </div>
          ))}
        </div>
      )}
    </aside>
  );
}
