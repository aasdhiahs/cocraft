import { useEffect, useMemo, useState } from 'react';
import { call, errMsg, onModulesProgress, shortRule, type Nav } from '../api';
import { Icon } from '../components/Icon';

const SORTS: { key: string; label: string }[] = [
  { key: 'rating', label: '评分优先' },
  { key: 'new', label: '最近收录' },
  { key: 'title', label: '按标题' },
];

export default function Library({ nav }: { nav: Nav }) {
  const [modules, setModules] = useState<any[]>([]);
  const [scenarios, setScenarios] = useState<any[]>([]);
  const [chars, setChars] = useState<any[]>([]);
  const [q, setQ] = useState('');
  const [difficulty, setDifficulty] = useState('');
  const [era, setEra] = useState('');
  const [players, setPlayers] = useState('');
  const [category, setCategory] = useState('');
  const [sort, setSort] = useState('rating');
  const [busyKind, setBusyKind] = useState<'' | 'refresh' | 'crawl'>('');
  const [progress, setProgress] = useState<{ done: number; total: number; title: string } | null>(null);
  const [err, setErr] = useState('');
  const [selected, setSelected] = useState<any>(null);
  const [drawerBusy, setDrawerBusy] = useState(false);
  const [drawerMsg, setDrawerMsg] = useState('');
  const [toast, setToast] = useState('');

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(''), 3000);
    return () => clearTimeout(t);
  }, [toast]);

  const load = async () => {
    try {
      const [md, sc, ch] = await Promise.all([call('modules:list'), call('scenarios:list'), call('characters:list')]);
      setModules(md || []);
      setScenarios(sc || []);
      setChars(ch || []);
    } catch (e) {
      setErr(errMsg(e));
    }
  };

  useEffect(() => {
    load();
    const off = onModulesProgress((p) => setProgress(p));
    return () => { try { off && off(); } catch (_) { /* ignore */ } };
  }, []);

  /** 模组 slug → 已爬取/已导入的剧本（可直接开团或在工坊编辑） */
  const crawlMap = useMemo(() => {
    const map: Record<string, any> = {};
    for (const s of scenarios) {
      const slug = s && s.source && s.source.moduleSlug;
      if (slug && s.source.type === 'crawl') map[slug] = s;
    }
    for (const s of scenarios) {
      const slug = s && s.source && s.source.moduleSlug;
      if (slug && s.source.type !== 'crawl' && !map[slug]) map[slug] = s;
    }
    return map;
  }, [scenarios]);

  const crawledCount = useMemo(() => modules.filter((m) => crawlMap[m.slug]).length, [modules, crawlMap]);

  const refresh = async () => {
    if (busyKind) return;
    setBusyKind('refresh'); setErr(''); setProgress({ done: 0, total: 0, title: '连接克苏鲁公社…' });
    try {
      await call('modules:refresh');
      await load();
    } catch (e) {
      setErr('刷新失败（已保留本地缓存）：' + errMsg(e));
    } finally {
      setBusyKind(''); setProgress(null);
    }
  };

  const crawlAll = async () => {
    if (busyKind) return;
    setBusyKind('crawl'); setErr(''); setProgress({ done: 0, total: modules.length, title: '准备爬取…' });
    try {
      const r = await call('modules:crawlAll');
      await load();
      setErr('');
      if (r) setToast(`已爬取 ${r.created + r.updated} 部模组简介`);
    } catch (e) {
      setErr('爬取失败：' + errMsg(e));
    } finally {
      setBusyKind(''); setProgress(null);
    }
  };

  const uniq = (key: string) => Array.from(new Set(modules.map((m) => m[key]).filter(Boolean))).sort();

  const list = useMemo(() => {
    const kw = q.trim().toLowerCase();
    let out = modules.filter((m) => {
      if (difficulty && m.difficulty !== difficulty) return false;
      if (era && m.era !== era) return false;
      if (players && m.players !== players) return false;
      if (category && m.category !== category) return false;
      if (kw) {
        const hay = [m.title, m.author, m.region, m.recommendedSkills, m.rule, m.category, m.difficulty, m.era].join(' ').toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
    out = out.slice().sort((a, b) => {
      if (sort === 'rating') return (b.rating || 0) - (a.rating || 0) || (b.ratingCount || 0) - (a.ratingCount || 0);
      if (sort === 'new') return (b.id || 0) - (a.id || 0);
      return String(a.title).localeCompare(String(b.title), 'zh-CN');
    });
    return out;
  }, [modules, q, difficulty, era, players, category, sort]);

  const hasFilter = q || difficulty || era || players || category;
  const clearFilter = () => { setQ(''); setDifficulty(''); setEra(''); setPlayers(''); setCategory(''); };

  const openExternal = async (url: string) => {
    try { await call('app:openExternal', url); } catch (e) { setDrawerMsg(errMsg(e)); }
  };

  const importBody = async (mod: any) => {
    setDrawerBusy(true); setDrawerMsg('');
    try {
      const r = await call('modules:importText', { slug: mod.slug });
      if (r && r.ok) {
        setSelected(null);
        nav('workshop', r.scenario.id);
      }
    } catch (e) {
      setDrawerMsg(errMsg(e));
    } finally {
      setDrawerBusy(false);
    }
  };

  const startModule = async (mod: any) => {
    const sc = crawlMap[mod.slug];
    if (!sc) return;
    const ch = chars.find((c) => c.builtin) || chars[0];
    if (!ch) { setDrawerMsg('请先在「角色卡」里创建一位调查员'); return; }
    setDrawerBusy(true); setDrawerMsg('');
    try {
      const g = await call('games:create', { scenarioId: sc.id, characterId: ch.id });
      setSelected(null);
      nav('play', g.id);
    } catch (e) {
      setDrawerMsg(errMsg(e));
    } finally {
      setDrawerBusy(false);
    }
  };

  const selectedSc = selected ? crawlMap[selected.slug] : null;
  const selectedIntro = selectedSc && selectedSc.scenes && selectedSc.scenes[0] ? String(selectedSc.scenes[0].description || '') : '';

  return (
    <div className="page library">
      <div className="page-head">
        <div>
          <h1 className="page-title"><Icon name="book" size={22} /> 剧本库</h1>
          <p className="page-desc">来自克苏鲁公社的 {modules.length} 部模组，简介已爬取 {crawledCount} 部，可直接开团或导入正文。</p>
        </div>
        <div className="page-actions">
          <button className="btn ghost" onClick={refresh} disabled={!!busyKind}>
            <Icon name="refresh" /> 刷新元数据
          </button>
          <button className="btn" onClick={crawlAll} disabled={!!busyKind}>
            <Icon name="refresh" /> {busyKind === 'crawl' ? '正在爬取…' : '重新爬取全部简介'}
          </button>
        </div>
      </div>

      {err && <div className="banner error">{err}</div>}
      {busyKind && (
        <div className="progress-line">
          <div className="progress-bar"><div className="progress-fill" style={{ width: `${progress && progress.total ? Math.round((progress.done / progress.total) * 100) : 4}%` }} /></div>
          <span>{progress?.title || '…'} {progress && progress.total ? `${progress.done}/${progress.total}` : ''}</span>
        </div>
      )}

      <div className="filter-bar panel">
        <input className="input filter-search" placeholder="搜索标题、作者、地区、推荐技能…" value={q} onChange={(e) => setQ(e.target.value)} />
        <select className="input" value={difficulty} onChange={(e) => setDifficulty(e.target.value)}>
          <option value="">全部难度</option>
          {uniq('difficulty').map((v) => <option key={v as string} value={v as string}>{v as string}</option>)}
        </select>
        <select className="input" value={era} onChange={(e) => setEra(e.target.value)}>
          <option value="">全部年代</option>
          {uniq('era').map((v) => <option key={v as string} value={v as string}>{v as string}</option>)}
        </select>
        <select className="input" value={players} onChange={(e) => setPlayers(e.target.value)}>
          <option value="">全部人数</option>
          {uniq('players').map((v) => <option key={v as string} value={v as string}>{v as string}</option>)}
        </select>
        <select className="input" value={category} onChange={(e) => setCategory(e.target.value)}>
          <option value="">全部类别</option>
          {uniq('category').map((v) => <option key={v as string} value={v as string}>{v as string}</option>)}
        </select>
        <select className="input" value={sort} onChange={(e) => setSort(e.target.value)}>
          {SORTS.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
        </select>
        {hasFilter && <button className="btn ghost sm" onClick={clearFilter}>清除筛选</button>}
      </div>

      {list.length === 0 ? (
        <div className="empty-state">
          <div className="empty-title">没有符合条件的剧本</div>
          <button className="btn sm" onClick={clearFilter}>清除筛选</button>
        </div>
      ) : (
        <div className="mod-grid">
          {list.map((m) => (
            <article key={m.id || m.slug} className="mod-card" onClick={() => { setSelected(m); setDrawerMsg(''); }}>
              <div className="mod-cover">
                {m.cover && <img src={m.cover} alt="" loading="lazy" onError={(e) => { (e.currentTarget as HTMLImageElement).style.display = 'none'; }} />}
                <span className="mod-cover-initial">{String(m.title || '?').slice(0, 1)}</span>
                <span className="mod-cat">{m.category || '模组'}</span>
                {crawlMap[m.slug] && <span className="mod-cat right">可开团</span>}
              </div>
              <div className="mod-body">
                <h3 className="mod-title">{m.title}</h3>
                <div className="mod-author">{m.author || '佚名'}</div>
                <div className="mod-tags">
                  <span className="tag gold">{shortRule(m.rule)}</span>
                  {m.difficulty && <span className="tag">{m.difficulty}</span>}
                  {m.era && <span className="tag">{m.era}</span>}
                  {m.players && <span className="tag">{m.players}</span>}
                </div>
                <div className="mod-meta-row">
                  <span className="mod-region">{m.region || '地域未标注'}</span>
                  {m.rating != null && <span className="mod-rating">★ {m.rating}{m.ratingCount ? `（${m.ratingCount}）` : ''}</span>}
                </div>
              </div>
            </article>
          ))}
        </div>
      )}

      {selected && (
        <div className="drawer-mask" onClick={() => !drawerBusy && setSelected(null)}>
          <aside className="drawer" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-head">
              <div>
                <div className="drawer-cat">{selected.category || '模组'} · {shortRule(selected.rule)}</div>
                <h2 className="drawer-title">{selected.title}</h2>
                <div className="drawer-author">{selected.author || '未署名'}
                  {selected.rating != null && <span className="mod-rating"> · ★ {selected.rating}</span>}
                </div>
              </div>
              <button className="btn icon ghost" onClick={() => setSelected(null)} title="关闭">✕</button>
            </div>

            <div className="drawer-grid">
              <div className="kv"><span>规则版本</span><b>{selected.rule || '—'}</b></div>
              <div className="kv"><span>建议人数</span><b>{selected.players || '—'}</b></div>
              <div className="kv"><span>模组难度</span><b>{selected.difficulty || '—'}</b></div>
              <div className="kv"><span>模组年代</span><b>{selected.era || '—'}</b></div>
              <div className="kv"><span>地域背景</span><b>{selected.region || '—'}</b></div>
              <div className="kv"><span>模组时长</span><b>{selected.duration || '—'}</b></div>
              <div className="kv span-2"><span>推荐技能</span><b>{selected.recommendedSkills || '未标注'}</b></div>
            </div>

            {selectedIntro && (
              <div className="drawer-section">
                <div className="drawer-label">公开简介</div>
                <div className="source-box"><p>{selectedIntro.length > 320 ? selectedIntro.slice(0, 320) + '…' : selectedIntro}</p></div>
              </div>
            )}

            <p className="drawer-note">简介与封面版权归原作者所有；完整模组请前往原帖下载。</p>

            {drawerMsg && <div className="banner error">{drawerMsg}</div>}

            <div className="drawer-actions">
              {selected.downloadUrl && (
                <button className="btn ghost link" onClick={() => openExternal(selected.downloadUrl)}><Icon name="external" /> 下载完整模组</button>
              )}
              <button className="btn ghost link" onClick={() => openExternal(selected.url)}><Icon name="external" /> 打开原帖</button>
              {selectedSc ? (
                <>
                  <button className="btn" onClick={() => { setSelected(null); nav('workshop', selectedSc.id); }}><Icon name="quill" /> 编辑剧本</button>
                  <button className="btn primary" onClick={() => startModule(selected)} disabled={drawerBusy}>
                    <Icon name="play" /> {drawerBusy ? '正在铺开雾…' : '开始这个团'}
                  </button>
                </>
              ) : (
                <>
                  <button className="btn" onClick={() => importBody(selected)} disabled={drawerBusy}>
                    <Icon name="quill" /> {drawerBusy ? '请选择文件…' : '导入正文并编辑'}
                  </button>
                  <button className="btn primary" onClick={crawlAll} disabled={!!busyKind}>
                    <Icon name="refresh" /> 爬取全部简介
                  </button>
                </>
              )}
            </div>
          </aside>
        </div>
      )}
      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
