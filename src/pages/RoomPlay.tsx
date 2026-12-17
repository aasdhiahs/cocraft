import { useEffect, useMemo, useRef, useState } from 'react';
import { call, errMsg } from '../api';
import { Icon } from '../components/Icon';
import EntryView from '../components/play/EntryView';
import CharacterPanel from '../components/play/CharacterPanel';
import ClueBoard from '../components/play/ClueBoard';
import OptionChips from '../components/play/OptionChips';
import InterludePanel from '../components/play/InterludePanel';
import type { RoomClient, RoomStatus } from '../room-client';

const pct = (v: number, max: number) => Math.max(0, Math.min(100, max ? Math.round((Number(v) / max) * 100) : 0));

type Mode = 'action' | 'chat' | 'dice';

export default function RoomPlay({
  client, state, chats, you, thinking, connStatus, roomErr, onLeave, onEnd, onToast,
}: {
  client: RoomClient;
  state: any;
  chats: any[];
  you: any;
  thinking: boolean;
  connStatus: RoomStatus;
  roomErr: string;
  onLeave: () => void;
  onEnd: () => void;
  onToast: (s: string) => void;
}) {
  const isHost = !!(you && you.isHost);
  const isGM = !!(you && you.isGM);
  const [mode, setMode] = useState<Mode>('action');
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [gmOpen, setGmOpen] = useState(false);
  const [localErr, setLocalErr] = useState('');
  const [interludeResult, setInterludeResult] = useState<any>(null);
  const [closedIlId, setClosedIlId] = useState('');
  const streamRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const sendingRef = useRef(false);
  const settleLockRef = useRef(false);
  const lastSentRef = useRef('');
  const stickRef = useRef(true);
  const logLenRef = useRef(0);

  // GM 快捷面板字段
  const players = (state.members || []).filter((m: any) => !m.isGM && m.character);
  const [targetId, setTargetId] = useState('');
  const [gmBroadcast, setGmBroadcast] = useState(false);
  const [skill, setSkill] = useState('侦查');
  const [difficulty, setDifficulty] = useState('regular');
  const [hpDelta, setHpDelta] = useState('');
  const [sanDelta, setSanDelta] = useState('');
  const [statusText, setStatusText] = useState('');
  const [clueKey, setClueKey] = useState('');
  const [handoutTitle, setHandoutTitle] = useState('');
  const [handoutContent, setHandoutContent] = useState('');

  useEffect(() => {
    if (!targetId || !players.some((p: any) => p.playerId === targetId)) {
      const pref = state.gm && players.some((p: any) => p.playerId === state.gm.selectedPlayerId)
        ? state.gm.selectedPlayerId
        : (players[0] ? players[0].playerId : '');
      setTargetId(pref);
    }
  }, [players, targetId, state.gm]);

  // GM 切换视角对象：让快照展示/操作目标玩家的剧情线
  useEffect(() => {
    if (!isGM || !targetId) return;
    if (state.gm && state.gm.selectedPlayerId === targetId) return;
    client.send({ t: 'room:gmView', playerId: targetId });
  }, [isGM, targetId, state.gm && state.gm.selectedPlayerId]);

  // 只在停留在底部时跟随滚动
  const onStreamScroll = () => {
    const el = streamRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
  };
  useEffect(() => {
    const el = streamRef.current;
    const len = (state.log || []).length;
    // 仅当用户停留在底部（或自己刚提交行动）时跟随滚动；上翻阅读历史时不强制
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
    logLenRef.current = len;
  }, [(state.log || []).length, chats.length, thinking, sending]);

  const ilRaw = state.interlude || null;
  const ilPending = ilRaw && ilRaw.status === 'pending' ? ilRaw : null;
  const ilStatus = ilRaw ? ilRaw.status : '';
  const myLogLen = (state.log || []).length;
  const myTurn = Number(state.turn) || 0;

  // 行动提交后：收到本次行动对应的状态推进/幕间/错误时立即结束等待；15 秒超时温和提示并恢复输入，不丢文本
  useEffect(() => {
    if (!sending) return;
    const t = setTimeout(() => {
      if (!sendingRef.current) return;
      sendingRef.current = false;
      setSending(false);
      setLocalErr('守密人还在响应，可稍候或重试');
      setText((prev) => prev || lastSentRef.current);
    }, 15000);
    return () => clearTimeout(t);
  }, [sending]);
  useEffect(() => {
    if (!sendingRef.current) return;
    sendingRef.current = false;
    setSending(false);
  }, [myTurn, state.finished, myLogLen, ilStatus]);
  useEffect(() => {
    if (!roomErr || !sendingRef.current) return;
    sendingRef.current = false;
    setSending(false);
    setText((prev) => prev || lastSentRef.current);
  }, [roomErr]);

  const myChar = useMemo(() => {
    const me = (state.members || []).find((m: any) => m.playerId === (you && you.playerId));
    return me ? me.character : null;
  }, [state.members, you]);

  const clueMap = useMemo(() => {
    const m: Record<string, any> = {};
    for (const c of state.clues || []) m[c.id] = c;
    return m;
  }, [state.clues]);

  const myFinished = isGM ? state.phase === 'ended' : !!state.finished;
  const found: string[] = (state.clues || []).map((c: any) => c.id);
  const checks = (state.log || []).filter((e: any) => e.type === 'check' || e.type === 'dice');
  const suggestions: string[] = myFinished ? [] : (state.suggestions || []);
  const sceneFound = (state.clues || []).filter((c: any) => c.sceneName === state.sceneName).length;
  const busy = thinking || sending;
  const err = localErr || roomErr || '';
  const ilId = ilRaw ? String(ilRaw.id || '') : '';
  const myId = you ? String(you.playerId || '') : '';
  const ilMine = ilRaw
    ? (ilRaw.my || (ilRaw.byPlayer && myId ? { ticks: ((ilRaw.byPlayer[myId] || {}).skills || []), result: ((ilRaw.byPlayer[myId] || {}).result || null) } : null))
    : null;
  const myTicks = ilMine && Array.isArray(ilMine.ticks) ? ilMine.ticks : [];
  const liveResult = ilMine ? ilMine.result : null;
  const liveResultKey = liveResult ? JSON.stringify({ skills: liveResult.skills || [], recovery: liveResult.recovery || null, skipped: !!liveResult.skipped }) : '';
  useEffect(() => {
    if (!ilRaw) return;
    setInterludeResult((prev: any) => (prev && prev.interludeId && prev.interludeId !== ilRaw.id ? null : prev));
  }, [ilId]);
  useEffect(() => {
    if (!ilRaw || !liveResult) return;
    setInterludeResult((prev: any) => {
      if (prev && prev.interludeId === ilRaw.id) return prev;
      return {
        interludeId: ilRaw.id,
        result: liveResult,
        meta: { sceneName: ilRaw.sceneName || '', sceneIndex: Number(ilRaw.sceneIndex) || 0, final: !!ilRaw.final },
      };
    });
  }, [ilId, liveResultKey]);
  const activeResult = liveResult || (interludeResult ? interludeResult.result : null);
  const resultForId = ilId || (interludeResult ? interludeResult.interludeId : '');
  const showResult = !isGM && !!activeResult && closedIlId !== resultForId;
  const ilBlocking = !isGM && !!ilPending;
  const modalOpen = !isGM && (!!ilPending || showResult);
  const modalMeta = ilRaw
    ? { sceneName: ilRaw.sceneName || '', sceneIndex: Number(ilRaw.sceneIndex) || 0, final: !!ilRaw.final }
    : (interludeResult && interludeResult.meta) || { sceneName: '', sceneIndex: 0, final: false };
  const ilTotal = ilRaw ? (Number(ilRaw.total) || ((ilRaw.pending || []).length + (ilRaw.settled || []).length)) : 0;
  const ilSettled = ilRaw && Array.isArray(ilRaw.settled) ? ilRaw.settled : [];
  const ilPendingIds = ilRaw && Array.isArray(ilRaw.pending) ? ilRaw.pending : [];
  // 分线后幕间只属于本人这条线：成员进度只展示自己（不把他人标成“待结算”）
  const ilMembers = ilRaw
    ? (state.members || []).filter((m: any) => !m.isGM && m.character && m.playerId === myId).map((m: any) => ({ name: m.name, done: ilSettled.includes(m.playerId) }))
    : [];
  const canSettle = !!ilPending && !isGM && !!myId && !liveResult && ilPendingIds.includes(myId);
  const waitingOthers = !!ilPending && ilPendingIds.filter((id: string) => id !== myId).length > 0;
  const waitText = waitingOthers ? `等待其他调查员结算（已结算 ${ilSettled.length} / ${ilTotal}）` : '';
  const actionLocked = mode === 'action' && (ilBlocking || (!isGM && (busy || myFinished)));
  const modeInputLocked = mode === 'action' ? actionLocked : false;

  const items = useMemo(() => {
    const logItems = (state.log || []).map((e: any) => ({ k: 'log', e }));
    const chatItems = chats.map((c: any) => ({ k: 'chat', e: c }));
    return [...logItems, ...chatItems].sort((a, b) => (Number(a.e.t) || 0) - (Number(b.e.t) || 0));
  }, [state.log, chats]);

  const sendChat = (raw: string) => {
    const t = raw.trim();
    if (!t) return;
    if (Array.from(t).length > 500) { setLocalErr('聊天内容请控制在 500 字以内'); return; }
    if (!client.send({ t: 'room:chat', text: t })) setLocalErr('当前未连接，消息未发送');
    setText('');
  };

  const sendDice = (raw: string) => {
    const expr = raw.trim() || '1d100';
    if (!client.send({ t: 'room:dice', expr, reason: '' })) setLocalErr('当前未连接，消息未发送');
    setText('');
  };

  const beginSending = (payload: string) => {
    lastSentRef.current = payload;
    sendingRef.current = true;
    setSending(true);
    setText('');
  };

  const submit = () => {
    const t = text.trim();
    if (!t) return;
    setLocalErr('');
    if (mode === 'chat') { sendChat(t); return; }
    if (mode === 'dice') { sendDice(t); return; }
    if (isGM) {
      if (state.phase === 'ended') { setLocalErr('游戏已结束，可结束房间或导出记录'); return; }
      if (!client.send({ t: 'room:gmAction', kind: 'narrate', text: t, linePlayerId: targetId, broadcast: gmBroadcast })) { setLocalErr('当前未连接，消息未发送'); return; }
      setText('');
      return;
    }
    if (myFinished) return;
    if (ilPending) return;
    if (busy || sendingRef.current) return;
    if (t.length > 2000) { setLocalErr('行动描述请控制在 2000 字以内'); return; }
    if (!client.send({ t: 'room:act', text: t })) { setLocalErr('当前未连接，消息未发送'); return; }
    beginSending(t);
    stickRef.current = true;
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const pickOption = (opt: string) => {
    if (busy || sendingRef.current || isGM || state.finished || ilPending) return;
    setLocalErr('');
    if (!client.send({ t: 'room:act', text: opt })) { setLocalErr('当前未连接，消息未发送'); return; }
    beginSending(opt);
    stickRef.current = true;
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const fillInput = (opt: string) => {
    setText(opt);
    requestAnimationFrame(() => inputRef.current?.focus());
  };

  const settleInterlude = (mode: 'roll' | 'skip') => {
    if (settleLockRef.current) return;
    if (!client.send({ t: 'room:interlude', mode })) { setLocalErr('当前未连接，结算未发送'); return; }
    settleLockRef.current = true;
    setTimeout(() => { settleLockRef.current = false; }, 1200);
  };

  const gmAction = (payload: any) => {
    setLocalErr('');
    const body = { ...payload, linePlayerId: payload.linePlayerId || targetId };
    const ok = isGM && mode === 'action' && payload.kind === 'narrate' && gmBroadcast
      ? client.send({ t: 'room:gmAction', ...body, broadcast: true })
      : client.send({ t: 'room:gmAction', ...body });
    if (!ok) setLocalErr('当前未连接，操作未发送');
  };

  const exportLog = async () => {
    try {
      const md = await call('room:getMarkdown');
      if (!md) { setLocalErr('当前没有可导出的记录'); return; }
      const r = await call('room:exportMarkdown', { title: `${state.scenario.title}-${state.roomCode}`, markdown: md });
      if (r && r.ok) onToast('记录已导出：' + r.path);
    } catch (e) { setLocalErr(errMsg(e)); }
  };

  const playersBlock = (
    <div className="side-panel room-players">
      <div className="side-progress">玩家状态</div>
      {(state.members || []).map((m: any) => (
        <div className="member-mini" key={m.playerId}>
          <div className="member-mini-head">
            <b>{m.name}</b>
            <span className="member-flags">
              {m.isGM ? '守密人' : m.isHost ? '房主' : ''}
              {m.online === false ? (m.isGM || m.isHost ? ' · 离线' : '离线') : ''}
              {m.playerId === (you && you.playerId) ? ' · 你' : ''}
            </span>
          </div>
          {m.character && (
            <div className="member-mini-bars">
              <span className="mini-bar"><i className="mini-fill hp" style={{ width: pct(m.character.hp, m.character.hpMax) + '%' }} /><em>HP {m.character.hp}/{m.character.hpMax}</em></span>
              <span className="mini-bar"><i className="mini-fill san" style={{ width: pct(m.character.san, 99) + '%' }} /><em>SAN {m.character.san}</em></span>
            </div>
          )}
        </div>
      ))}
    </div>
  );

  const gmLines = (state.gm && state.gm.lines) || [];
  const targetLine = gmLines.find((x: any) => x.playerId === targetId);
  const actionTarget = targetId || '';

  return (
    <div className="play">
      <header className="play-top">
        <button className="btn ghost" onClick={isHost ? onEnd : onLeave}><Icon name="back" /> {isHost ? '结束房间' : '离开房间'}</button>
        <div className="play-title">
          <div className="play-scn">{state.scenario.title}</div>
          <div className="play-sub">
            {state.sceneName || '—'} · 第 {state.turn} 回合 · 线索 {found.length}/{state.cluesTotal || found.length} · {state.finished ? '已结束' : '进行中'} · 房间 {state.roomCode}
          </div>
        </div>
        <div className="play-actions">
          <div className={'ai-status' + (connStatus === 'open' ? ' ok' : '')} title="连接状态">
            <span className="dot" />
            {connStatus === 'open' ? '已连接' : connStatus === 'reconnecting' ? '重连中…' : connStatus === 'connecting' ? '连接中…' : '已断开'}
          </div>
          {isHost && <button className="btn ghost" onClick={exportLog}><Icon name="save" /> 导出记录</button>}
        </div>
      </header>

      <div className="play-body">
        {myChar ? (
          <CharacterPanel ch={myChar} />
        ) : (
          <aside className="play-left panel">
            <div className="pc-head">
              <div className="pc-name">守密人</div>
              <div className="pc-job">你正在主持这一场团</div>
            </div>
            <div className="pc-section">提示</div>
            <div className="pc-items">在输入框写下旁白与裁定，或打开「守密人面板」选择视角对象后发起检定、发放线索与物件、调整数值、推进或回退该玩家的剧情线。</div>
          </aside>
        )}

        <section className="play-center">
          <div className="stream" ref={streamRef} onScroll={onStreamScroll}>
            {items.map(({ k, e }: any) => <EntryView key={k + ':' + e.id} e={e} />)}
            {busy && !myFinished && (
              <div className="entry entry-gm thinking">
                <span className="dots">守密人正在思索<span className="dot1">.</span><span className="dot2">.</span><span className="dot3">.</span></span>
              </div>
            )}
          </div>

          {err && <div className="play-error" onClick={() => setLocalErr('')}>{err}</div>}

          {myFinished ? (
            <div className="ended-bar">
              <span>本局已结束。</span>
              {isHost && <button className="btn primary" onClick={exportLog}><Icon name="save" /> 导出记录</button>}
              <button className="btn ghost" onClick={isHost ? onEnd : onLeave}>{isHost ? '结束房间' : '离开房间'}</button>
            </div>
          ) : (
            <>
              {isGM && (
                <div className="gm-panel">
                  <div className="gm-panel-head">
                    <button className="chip sm" onClick={() => setGmOpen((v) => !v)}>{gmOpen ? '收起守密人面板' : '打开守密人面板'}</button>
                    <span className="field-hint">
                      {targetLine
                        ? `正在查看：${targetLine.name}（${targetLine.characterName}）· 第 ${Number(targetLine.sceneIndex) + 1} 幕${targetLine.finished ? ' · 已结束' : ''}${targetLine.pendingInterlude ? ' · 幕间待结算' : ''}`
                        : '快捷裁定按所选玩家线结算，只影响该玩家的剧情与角色。'}
                    </span>
                  </div>
                  {gmOpen && (
                    <div className="gm-panel-body">
                      <div className="gm-row">
                        <label className="field">
                          <span className="field-label">视角对象（操作的玩家线）</span>
                          <select className="input" value={targetId} onChange={(e) => setTargetId(e.target.value)}>
                            {players.length === 0 && <option value="">（暂无调查员）</option>}
                            {players.map((p: any) => {
                              const ln = gmLines.find((x: any) => x.playerId === p.playerId);
                              return (
                                <option key={p.playerId} value={p.playerId}>
                                  {p.name}（{p.character.name}）{ln ? ` · 第 ${Number(ln.sceneIndex) + 1} 幕` : ''}{ln && ln.finished ? ' · 已结束' : ''}{ln && ln.pendingInterlude ? ' · 待结算' : ''}
                                </option>
                              );
                            })}
                          </select>
                        </label>
                        <label className="field">
                          <span className="field-label">技能</span>
                          <input className="input" value={skill} onChange={(e) => setSkill(e.target.value)} placeholder="侦查 / 聆听 / 心理学…" />
                        </label>
                        <label className="field">
                          <span className="field-label">难度</span>
                          <select className="input" value={difficulty} onChange={(e) => setDifficulty(e.target.value)}>
                            <option value="regular">常规</option>
                            <option value="hard">困难</option>
                            <option value="extreme">极难</option>
                          </select>
                        </label>
                        <div className="gm-btns">
                          <button className="btn sm" disabled={!actionTarget} onClick={() => gmAction({ kind: 'check', playerId: targetId, linePlayerId: actionTarget, skill: skill.trim() || '侦查', difficulty })}>发起检定</button>
                          <button className="btn sm" disabled={!actionTarget} onClick={() => gmAction({ kind: 'san', playerId: targetId, linePlayerId: actionTarget, successLoss: '1', failLoss: '1d6' })}>SAN 检定</button>
                        </div>
                      </div>

                      <div className="gm-row">
                        <label className="field"><span className="field-label">HP 增减</span><input className="input" value={hpDelta} onChange={(e) => setHpDelta(e.target.value)} placeholder="-2" /></label>
                        <label className="field"><span className="field-label">SAN 增减</span><input className="input" value={sanDelta} onChange={(e) => setSanDelta(e.target.value)} placeholder="-3" /></label>
                        <label className="field"><span className="field-label">状态</span><input className="input" value={statusText} onChange={(e) => setStatusText(e.target.value)} placeholder="划伤 / 临时疯狂" /></label>
                        <div className="gm-btns">
                          <button
                            className="btn sm"
                            disabled={!actionTarget || (!hpDelta && !sanDelta && !statusText.trim())}
                            onClick={() => gmAction({
                              kind: 'effect', playerId: targetId, linePlayerId: actionTarget,
                              hp: hpDelta === '' ? undefined : Number(hpDelta),
                              san: sanDelta === '' ? undefined : Number(sanDelta),
                              status: statusText.trim() || undefined,
                            })}
                          >调整数值</button>
                        </div>
                      </div>

                      <div className="gm-row">
                        <label className="field"><span className="field-label">发放线索（名称或 ID）</span><input className="input" value={clueKey} onChange={(e) => setClueKey(e.target.value)} placeholder="木桩上的抓痕 / s1c1" /></label>
                        <div className="gm-btns">
                          <button className="btn sm" disabled={!actionTarget || !clueKey.trim()} onClick={() => gmAction({ kind: 'clue', linePlayerId: actionTarget, clueId: clueKey.trim() })}>发放线索</button>
                        </div>
                        <label className="field"><span className="field-label">物件标题</span><input className="input" value={handoutTitle} onChange={(e) => setHandoutTitle(e.target.value)} placeholder="船夫的字条" /></label>
                        <label className="field"><span className="field-label">物件内容</span><input className="input" value={handoutContent} onChange={(e) => setHandoutContent(e.target.value)} placeholder="别在午夜之后点灯。" /></label>
                        <div className="gm-btns">
                          <button className="btn sm" disabled={!actionTarget || !handoutContent.trim()} onClick={() => gmAction({ kind: 'handout', linePlayerId: actionTarget, title: handoutTitle.trim() || '手头物件', content: handoutContent.trim() })}>发放物件</button>
                        </div>
                      </div>

                      <div className="gm-row gm-row-actions">
                        <button className="btn sm" disabled={!actionTarget} onClick={() => gmAction({ kind: 'advance', linePlayerId: actionTarget })}>推进目标下一幕</button>
                        <button className="btn sm" disabled={!actionTarget} onClick={() => gmAction({ kind: 'rewind', linePlayerId: actionTarget })}>回退目标上一幕</button>
                        <button className="btn sm ghost danger" disabled={!actionTarget || !text.trim()} onClick={() => { gmAction({ kind: 'finish', linePlayerId: actionTarget, text: text.trim() || '故事在此落幕。' }); setText(''); }}>以输入框内容作目标结局</button>
                        <label className="check-line" style={{ margin: 0 }}>
                          <input type="checkbox" checked={gmBroadcast} onChange={(e) => setGmBroadcast(e.target.checked)} />
                          旁白发给全体
                        </label>
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div className="composer">
                {mode === 'action' && !isGM && suggestions.length > 0 && (
                  <OptionChips
                    options={suggestions}
                    disabled={busy || !!ilPending || myFinished}
                    onPick={pickOption}
                    onEdit={fillInput}
                  />
                )}
                <div className="chips room-mode-chips">
                  <button className={'chip sm' + (mode === 'action' ? ' active' : '')} onClick={() => setMode('action')}>{isGM ? '旁白' : '行动'}</button>
                  <button className={'chip sm' + (mode === 'chat' ? ' active' : '')} onClick={() => setMode('chat')}>聊天</button>
                  <button className={'chip sm' + (mode === 'dice' ? ' active' : '')} onClick={() => setMode('dice')}>掷骰</button>
                </div>
                <div className="composer-row">
                  <textarea
                    ref={inputRef}
                    className="input composer-input"
                    rows={2}
                    value={text}
                    disabled={modeInputLocked}
                    placeholder={
                      mode === 'chat' ? '输入聊天内容（所有玩家可见，最多 500 字），Enter 发送…'
                        : mode === 'dice' ? '输入骰子表达式，如 1d100、2d6+2，Enter 发送…'
                          : isGM ? `写下旁白或裁定${actionTarget ? '' : '（先选择视角对象）'}，Enter 发送…` : (ilBlocking ? '请先完成幕间成长结算…' : '描述你的行动，Enter 发送…')
                    }
                    onChange={(e) => setText(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        submit();
                      }
                    }}
                  />
                  <button className="btn primary send-btn" onClick={submit} disabled={!text.trim() || modeInputLocked}>
                    <Icon name="send" /> {mode === 'chat' ? '发送' : mode === 'dice' ? '掷骰' : isGM ? '旁白' : '行动'}
                  </button>
                </div>
              </div>
            </>
          )}
        </section>

        <ClueBoard
          clueMap={clueMap}
          found={found}
          handouts={state.handouts || []}
          npcs={state.scenario?.npcs || []}
          checks={checks}
          sceneFound={sceneFound}
          sceneCluesTotal={state.sceneCluesTotal || 0}
          totalClues={state.cluesTotal || found.length}
          playersBlock={playersBlock}
        />
      </div>

      {modalOpen && (
        <InterludePanel
          sceneName={modalMeta.sceneName}
          sceneNumber={(Number(modalMeta.sceneIndex) || 0) + 1}
          final={!!modalMeta.final}
          ticks={myTicks}
          characterName={myChar ? myChar.name : ''}
          playerName={you ? you.name : ''}
          result={showResult ? activeResult : null}
          busy={false}
          canSettle={canSettle}
          onSettle={settleInterlude}
          waiting={waitingOthers}
          waitText={waitText}
          canContinue={!waitingOthers}
          continueLabel={modalMeta.final ? '查看结局' : '继续'}
          onContinue={() => {
            setClosedIlId(resultForId);
            setInterludeResult(null);
          }}
          members={ilMembers}
          noCharacter={isGM || !myChar}
          hostNote={isGM ? '你以守密人身份主持本次幕间，等待调查员们各自完成成长结算。' : '你当前没有可结算的角色卡。'}
        />
      )}
    </div>
  );
}
