import { useEffect, useRef, useState } from 'react';
import { call, errMsg, fmtTime, type Nav } from '../api';
import { Icon } from '../components/Icon';
import { HeroArt } from '../components/HeroArt';

export default function Home({ nav }: { nav: Nav }) {
  const [scenarios, setScenarios] = useState<any[]>([]);
  const [characters, setCharacters] = useState<any[]>([]);
  const [games, setGames] = useState<any[]>([]);
  const [modules, setModules] = useState<any[]>([]);
  const [settings, setSettings] = useState<any>(null);
  const [scenarioId, setScenarioId] = useState('');
  const [characterId, setCharacterId] = useState('');
  const [starting, setStarting] = useState(false);
  const [err, setErr] = useState('');
  const [idea, setIdea] = useState('');
  const [genBusy, setGenBusy] = useState(false);
  const quickRef = useRef<HTMLDivElement>(null);

  const load = async () => {
    try {
      const [sc, ch, gm, md, st] = await Promise.all([
        call('scenarios:list'), call('characters:list'), call('games:list'), call('modules:list'), call('settings:get'),
      ]);
      setScenarios(sc || []);
      setCharacters(ch || []);
      setGames(gm || []);
      setModules(md || []);
      setSettings(st);
      setScenarioId((prev) => prev || (sc || []).find((s: any) => s.builtin)?.id || (sc || [])[0]?.id || '');
      setCharacterId((prev) => prev || (ch || []).find((c: any) => c.builtin)?.id || (ch || [])[0]?.id || '');
    } catch (e) {
      setErr(errMsg(e));
    }
  };
  useEffect(() => { load(); }, []);

  const startGame = async () => {
    if (!scenarioId || !characterId) { setErr('请先选择剧本和角色卡'); return; }
    setStarting(true); setErr('');
    try {
      const g = await call('games:create', { scenarioId, characterId });
      nav('play', g.id);
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setStarting(false);
    }
  };

  const genScenario = async () => {
    const text = idea.trim();
    if (!text) { setErr('先写一句灵感'); return; }
    setGenBusy(true); setErr('');
    try {
      const r = await call('scenarios:generate', { idea: text });
      nav('workshop', r.scenario.id);
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setGenBusy(false);
    }
  };

  const deleteGame = async (id: string, title: string) => {
    if (!window.confirm(`删除存档《${title}》？此操作不可恢复。`)) return;
    try {
      await call('games:delete', id);
      load();
    } catch (e) {
      setErr(errMsg(e));
    }
  };

  const aiReady = settings && settings.hasKey && settings.useAI;
  const builtinSc = scenarios.filter((s) => s.builtin);
  const libSc = scenarios.filter((s) => !s.builtin && s.source && s.source.type === 'crawl');
  const mySc = scenarios.filter((s) => !s.builtin && !(s.source && s.source.type === 'crawl'));

  return (
    <div className="page home">
      <section className="hero">
        <div className="hero-copy">
          <h1 className="hero-title">把灯点上，<br />故事就开始了。</h1>
          <p className="hero-desc">
            选一个剧本，带上一张角色卡。AI 守密人把雾、潮声和不该被看见的东西一一铺开，骰子与规则交给引擎，它只负责把真相藏好。
          </p>
          <div className="hero-actions">
            <button className="btn primary lg" onClick={() => quickRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}>
              <Icon name="play" /> 立即单人开局
            </button>
            <button className="btn lg" onClick={() => nav('library')}>
              <Icon name="book" /> 浏览剧本库（{modules.length}）
            </button>
          </div>
          <div className={'ai-status' + (aiReady ? ' ok' : '')}>
            <span className="dot" />
            {aiReady ? `AI 守密人已就绪 · ${settings.model}` : '离线模板守秘 · 可在设置接入 AI'}
          </div>
        </div>
        <div className="hero-art" aria-hidden="true">
          <HeroArt />
        </div>
      </section>

      {err && <div className="banner error">{err}</div>}

      <section className="quickstart panel" ref={quickRef}>
        <div className="panel-title"><Icon name="dice" /> 快速开团</div>
        <div className="qs-grid">
          <label className="field">
            <span className="field-label">剧本</span>
            <select className="input" value={scenarioId} onChange={(e) => setScenarioId(e.target.value)}>
              {mySc.length > 0 && (
                <optgroup label="我的剧本">
                  {mySc.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}
                </optgroup>
              )}
              {builtinSc.length > 0 && (
                <optgroup label="内置示例">
                  {builtinSc.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}
                </optgroup>
              )}
              {libSc.length > 0 && (
                <optgroup label={`模组库 · 简介（${libSc.length}）`}>
                  {libSc.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}
                </optgroup>
              )}
            </select>
          </label>
          <label className="field">
            <span className="field-label">调查员</span>
            <select className="input" value={characterId} onChange={(e) => setCharacterId(e.target.value)}>
              {characters.map((c) => (
                <option key={c.id} value={c.id}>{c.name} · {c.occupation}</option>
              ))}
            </select>
          </label>
          <div className="qs-go">
            <button className="btn primary lg" onClick={startGame} disabled={starting}>
              <Icon name="play" /> {starting ? '正在铺开雾…' : '开始单人团'}
            </button>
          </div>
        </div>
        <div className="qs-multi">
          <button className="btn" onClick={() => nav('multi')}><Icon name="users" /> 联机开团</button>
          <span className="field-hint">创建房间或输入邀请地址加入，最多 8 人共享同一场团。</span>
        </div>
      </section>

      <div className="home-cols">
        <section className="panel gen-panel">
          <div className="panel-title"><Icon name="sparkle" /> 一句话生成剧本</div>
          <div className="gen-row">
            <input
              className="input"
              placeholder="例如：雨夜里一座会移动的灯塔"
              value={idea}
              maxLength={60}
              onChange={(e) => setIdea(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter' && !genBusy) genScenario(); }}
            />
            <button className="btn" onClick={genScenario} disabled={genBusy}>
              {genBusy ? '正在落笔…' : '生成'}
            </button>
          </div>
          <div className="gen-tips">
            {['雾港来的最后一班渡轮', '旧公寓里多出来的第四层', '每到凌晨三点就会响起的电话'].map((t) => (
              <button key={t} className="chip" onClick={() => setIdea(t)}>{t}</button>
            ))}
          </div>
        </section>

        <section className="panel recent-panel">
          <div className="panel-title"><Icon name="book" /> 进行中的团</div>
          {games.length === 0 ? (
            <div className="empty-inline">还没有存档，选好剧本和调查员就能开第一局。</div>
          ) : (
            <div className="recent-list">
              {games.slice(0, 4).map((g) => (
                <div key={g.id} className="recent-item">
                  <div className="recent-main">
                    <div className="recent-title">
                      {g.title}
                      {g.finished && <span className="tag">已结束</span>}
                    </div>
                    <div className="recent-sub">
                      {g.characterName} · 第 {Math.min(g.sceneIndex + 1, g.scenesTotal || 1)}/{g.scenesTotal || 1} 幕 · 第 {g.turn} 回合 · 线索 {g.cluesFound}/{g.cluesTotal} · {fmtTime(g.updatedAt)}
                    </div>
                  </div>
                  <div className="recent-actions">
                    <button className="btn sm" onClick={() => nav('play', g.id)}>{g.finished ? '回顾' : '继续'}</button>
                    <button className="btn icon ghost" title="删除存档" onClick={() => deleteGame(g.id, g.title)}><Icon name="trash" size={14} /></button>
                  </div>
                </div>
              ))}
            </div>
          )}
          <div className="stats-row">
            <button className="stat" onClick={() => nav('library')}><b>{modules.length}</b><span>剧本库模组</span></button>
            <button className="stat" onClick={() => nav('workshop')}><b>{scenarios.length}</b><span>可玩剧本</span></button>
            <button className="stat" onClick={() => nav('characters')}><b>{characters.length}</b><span>调查员</span></button>
            <div className="stat"><b>{games.length}</b><span>本地存档</span></div>
          </div>
        </section>
      </div>
    </div>
  );
}
