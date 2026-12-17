import { useEffect, useMemo, useRef, useState } from 'react';
import { call, errMsg, type Nav } from '../api';
import { Icon } from '../components/Icon';
import EntryView from '../components/play/EntryView';
import CharacterPanel from '../components/play/CharacterPanel';
import ClueBoard from '../components/play/ClueBoard';
import OptionChips from '../components/play/OptionChips';
import InterludePanel from '../components/play/InterludePanel';

export default function Play({ gameId, nav }: { gameId: string; nav: Nav }) {
  const [session, setSession] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [loadErr, setLoadErr] = useState('');
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [toast, setToast] = useState('');
  const [typing, setTyping] = useState<{ id: string; full: string; shown: number } | null>(null);
  const [settleResult, setSettleResult] = useState<any>(null);
  const [settleBusy, setSettleBusy] = useState(false);
  const [saveToSheet, setSaveToSheet] = useState(true);
  const streamRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const busyRef = useRef(false);
  const stickRef = useRef(true);
  const typeStartRef = useRef(0);

  // 初次加载（gameId 为空时自动打开最近一局）
  useEffect(() => {
    let alive = true;
    (async () => {
      setLoading(true); setLoadErr(''); setSession(null); setTyping(null); setSettleResult(null); setSettleBusy(false);
      try {
        let id = gameId;
        if (!id) {
          const list = await call('games:list');
          id = list && list[0] ? list[0].id : '';
        }
        if (!id) { setLoading(false); return; }
        const s = await call('games:get', id);
        if (!alive) return;
        setSession(s);
        window.__cocraftRefreshPlay = () => { call('games:get', id).then((x) => { if (alive) setSession(x); }).catch(() => {}); };
      } catch (e) {
        if (alive) setLoadErr(errMsg(e));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [gameId]);

  // 打字机效果：基于起始时间推进（后台节流不会卡半截）；最长 8 秒自动补齐；窗口失焦/隐藏直接显示全文
  useEffect(() => {
    if (!typing) return;
    typeStartRef.current = typeStartRef.current || performance.now();
    if (typing.shown >= typing.full.length) {
      const t = setTimeout(() => setTyping(null), 300);
      return () => clearTimeout(t);
    }
    const tick = () => {
      setTyping((prev) => {
        if (!prev) return prev;
        const elapsed = performance.now() - (typeStartRef.current || performance.now());
        if (elapsed > 8000) return null;
        const target = Math.min(prev.full.length, Math.max(prev.shown + 3, Math.ceil((elapsed / 1200) * prev.full.length)));
        return { ...prev, shown: target };
      });
    };
    const t = setInterval(tick, 40);
    const revealAll = () => { if (document.hidden) setTyping(null); };
    const onBlur = () => { /* 失焦时放慢但不至于卡住：下一 tick 仍按时间推进 */ };
    document.addEventListener('visibilitychange', revealAll);
    window.addEventListener('blur', onBlur);
    return () => { clearInterval(t); document.removeEventListener('visibilitychange', revealAll); window.removeEventListener('blur', onBlur); };
  }, [typing && typing.id, typing && typing.full]);

  // 自动滚动：只有用户停留在底部时才跟随新内容；阅读历史时不打扰
  const onStreamScroll = () => {
    const el = streamRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  };
  useEffect(() => {
    const el = streamRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [session && session.log ? session.log.length : 0, typing && typing.shown, busy, settleResult]);

  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(''), 3200); return () => clearTimeout(t); }, [toast]);

  const clueMap = useMemo(() => {
    const m: Record<string, any> = {};
    (session?.scenario?.scenes || []).forEach((s: any) => (s.clues || []).forEach((c: any) => { m[c.id] = { ...c, sceneName: s.name }; }));
    return m;
  }, [session?.scenario]);

  const totalClues = Object.keys(clueMap).length;
  const found: string[] = session?.cluesFound || [];
  const scene = session?.scenario?.scenes?.[session.sceneIndex] || null;
  const sceneClues = scene?.clues || [];
  const sceneFound = sceneClues.filter((c: any) => found.includes(c.id)).length;

  if (loading) {
    return <div className="play play-center-msg"><div className="empty-state"><div className="empty-title">正在翻开剧本…</div></div></div>;
  }
  if (loadErr) {
    return (
      <div className="play play-center-msg">
        <div className="empty-state">
          <div className="empty-title">打不开这一局</div>
          <div className="empty-desc">{loadErr}</div>
          <button className="btn" onClick={() => nav('home')}>回到首页</button>
        </div>
      </div>
    );
  }
  if (!session) {
    return (
      <div className="play play-center-msg">
        <div className="empty-state">
          <div className="empty-title">还没有进行中的团</div>
          <div className="empty-desc">回到首页选一个剧本和调查员，马上就能开局。</div>
          <button className="btn primary" onClick={() => nav('home')}><Icon name="play" /> 回首页开局</button>
        </div>
      </div>
    );
  }

  const ch = session.character;
  const checks = (session.log || []).filter((e: any) => e.type === 'check');
  const il = session.interlude && session.interlude.status === 'pending' ? session.interlude : null;
  const pendingInterlude = !!il;
  const ilEntry = il && il.byPlayer ? Object.values(il.byPlayer)[0] as any : null;
  const ilTicks = ilEntry && Array.isArray(ilEntry.skills) ? ilEntry.skills : [];
  const suggestions: string[] = session.finished || pendingInterlude || settleResult ? [] : (session.suggestions || []);

  const send = async (raw?: string) => {
    const text = (raw != null ? raw : input).trim();
    if (!text || busyRef.current || busy || !session || session.finished || pendingInterlude || settleResult) return;
    busyRef.current = true;
    stickRef.current = true;
    setBusy(true); setErr(''); setTyping(null);
    const prevLen = session.log.length;
    setSession((prev: any) => (prev ? { ...prev, log: [...prev.log, { id: 'tmp_' + Date.now(), t: Date.now(), type: 'player', text }] } : prev));
    setInput('');
    try {
      const s = await call('games:act', { gameId: session.id, text });
      const added: any[] = (s.log || []).slice(prevLen);
      const gm = [...added].reverse().find((e: any) => e.type === 'gm' && String(e.text || '').trim());
      typeStartRef.current = 0;
      if (gm && !gm.meta?.ending && String(gm.text).length > 20) setTyping({ id: gm.id, full: gm.text, shown: 0 });
      if (Array.isArray(added) && !added.length) setErr('守密人没有返回新内容，请重试或检查模型配置');
      setSession(s);
    } catch (e) {
      setErr(errMsg(e));
      setInput(text);
      setTyping(null);
      try { const s2 = await call('games:get', session.id); setSession(s2); } catch (_) { /* ignore */ }
    } finally {
      busyRef.current = false;
      setBusy(false);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  };

  const rewind = async () => {
    if (!session || busyRef.current || busy || settleBusy) return;
    if (!session.snapshots || session.snapshots.length === 0) { setErr('已经是本局最初的状态，无法继续回退'); return; }
    if (!window.confirm('回退到上一次行动之前？这之后发生的对话、检定与线索都会被丢弃。')) return;
    try {
      const r = await call('games:rewind', session.id);
      if (r && r.session) { setSession(r.session); setTyping(null); setSettleResult(null); typeStartRef.current = 0; setToast(r.message || '已回退'); setErr(''); }
    } catch (e) { setErr(errMsg(e)); }
  };

  const exportLog = async () => {
    try {
      const r = await call('games:exportLog', session.id);
      if (r && r.ok) setToast('记录已导出：' + r.path);
    } catch (e) { setErr(errMsg(e)); }
  };

  const fillInput = (s: string) => {
    if (busyRef.current || busy) return;
    setInput(s);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const settleInterlude = async (mode: 'roll' | 'skip') => {
    if (!session || settleBusy) return;
    setSettleBusy(true); setErr('');
    try {
      const r = await call('games:interlude', { gameId: session.id, mode, saveToSheet });
      if (r && r.session) setSession(r.session);
      setSettleResult((r && r.summary) || { players: [] });
      setTyping(null);
    } catch (e) {
      setErr(errMsg(e));
    } finally {
      setSettleBusy(false);
    }
  };

  return (
    <div className="play">
      <header className="play-top">
        <button className="btn ghost" onClick={() => nav('home')}><Icon name="back" /> 返回</button>
        <div className="play-title">
          <div className="play-scn">{session.title}</div>
          <div className="play-sub">
            {scene ? scene.name : '—'} · 第 {session.turn} 回合 · 线索 {found.length}/{totalClues} · {session.finished ? '已结束' : '进行中'}
          </div>
        </div>
        <div className="play-actions">
          <button className="btn ghost" onClick={rewind} disabled={busy || !(session.snapshots || []).length} title="回退到上一次行动之前">
            <Icon name="rewind" /> 回溯上一轮
          </button>
          <button className="btn ghost" onClick={exportLog}><Icon name="save" /> 导出记录</button>
        </div>
      </header>

      <div className="play-body">
        {/* 左：角色卡 */}
        <CharacterPanel ch={ch} />

        {/* 中：叙事流 */}
        <section className="play-center">
          <div className="stream" ref={streamRef} onScroll={onStreamScroll}>
            {(session.log || []).map((e: any) => <EntryView key={e.id} e={e} typing={typing} />)}
            {busy && (
              <div className="entry entry-gm thinking">
                <span className="dots">守密人正在思索<span className="dot1">.</span><span className="dot2">.</span><span className="dot3">.</span></span>
              </div>
            )}
          </div>

          {err && <div className="play-error" onClick={() => setErr('')}>{err}</div>}

          {session.finished ? (
            <div className="ended-bar">
              <span>本局已结束。</span>
              <button className="btn primary" onClick={() => nav('home')}><Icon name="play" /> 再开一局</button>
              <button className="btn ghost" onClick={() => nav('workshop')}><Icon name="quill" /> 查看剧本</button>
            </div>
          ) : (
            <div className="composer">
              {suggestions.length > 0 && (
                <OptionChips
                  options={suggestions}
                  disabled={busy || pendingInterlude || !!settleResult}
                  onPick={(txt) => send(txt)}
                  onEdit={fillInput}
                />
              )}
              <div className="composer-row">
                <textarea
                  ref={inputRef}
                  className="input composer-input"
                  rows={2}
                  value={input}
                  disabled={busy || pendingInterlude || !!settleResult}
                  placeholder={pendingInterlude ? '请先完成幕间成长结算…' : (settleResult ? '请先完成幕间成长结算…' : '描述你的行动，Enter 发送…')}
                  onChange={(e) => setInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault();
                      send();
                    }
                  }}
                />
                <button className="btn primary send-btn" onClick={() => send()} disabled={busy || pendingInterlude || !!settleResult || !input.trim()}>
                  <Icon name="send" /> 行动
                </button>
              </div>
            </div>
          )}
        </section>

        {/* 右：线索板 */}
        <ClueBoard
          clueMap={clueMap}
          found={found}
          handouts={session.handouts || []}
          npcs={session.scenario?.npcs || []}
          checks={checks}
          sceneFound={sceneFound}
          sceneCluesTotal={sceneClues.length}
          totalClues={totalClues}
        />
      </div>

      {(pendingInterlude || settleResult) && (
        <InterludePanel
          sceneName={(il && il.sceneName) || (settleResult && settleResult.sceneName) || ''}
          sceneNumber={((il && il.sceneIndex) || (settleResult && settleResult.sceneIndex) || 0) + 1}
          final={!!((il && il.final) || (settleResult && settleResult.final))}
          ticks={ilTicks}
          characterName={ch.name}
          playerName={ch.name}
          result={settleResult ? (settleResult.players && settleResult.players[0]) : null}
          busy={settleBusy}
          canSettle={pendingInterlude && !settleResult}
          saveToSheet={saveToSheet}
          onSaveToSheet={setSaveToSheet}
          onSettle={settleInterlude}
          onContinue={() => {
            const wasFinal = !!((settleResult && settleResult.final) || (il && il.final));
            setSettleResult(null);
            if (wasFinal) setToast('本局已结束');
          }}
          continueLabel={session.finished ? '查看结局' : '继续'}
        />
      )}

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
