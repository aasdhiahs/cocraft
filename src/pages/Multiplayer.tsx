import { useEffect, useMemo, useRef, useState } from 'react';
import { call, errMsg, type Nav } from '../api';
import { Icon } from '../components/Icon';
import RoomPlay from './RoomPlay';
import { RoomClient, toWsUrl, type RoomStatus } from '../room-client';

const ROOM_CLOSED_TEXT: Record<string, string> = {
  HOST_CLOSED: '房主已结束房间，整场记录已保存在房主本机。',
  KICKED: '你已被房主移出房间。',
  LEFT: '已离开房间。',
  HOST_LEFT: '房主已离开，房间已解散。',
  REPLACED: '你的座位已在其他窗口重新连接。',
  EMPTY_TIMEOUT: '房间长时间无人，已自动关闭。',
  START_FAILED: '房间启动失败。',
};

function groupScenarios(list: any[]) {
  const mine = list.filter((s) => s && s.source && (s.source.type === 'custom' || s.source.type === 'builtin' || s.builtin));
  const builtin = mine.filter((s) => s.builtin || (s.source && s.source.type === 'builtin'));
  const custom = mine.filter((s) => !(s.builtin || (s.source && s.source.type === 'builtin')));
  const modules = list.filter((s) => s && s.source && (s.source.type === 'crawl' || s.source.type === 'import'));
  return { custom, builtin, modules };
}

export default function Multiplayer({ nav }: { nav: Nav }) {
  const [tab, setTab] = useState<'create' | 'join'>('create');
  const [screen, setScreen] = useState<'form' | 'room'>('form');
  const [scenarios, setScenarios] = useState<any[]>([]);
  const [characters, setCharacters] = useState<any[]>([]);
  const [settings, setSettings] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [infoMsg, setInfoMsg] = useState('');
  const [toast, setToast] = useState('');
  const [connStatus, setConnStatus] = useState<RoomStatus>('idle');
  const [hostInfo, setHostInfo] = useState<any>(null);
  const [you, setYou] = useState<any>(null);
  const [state, setState] = useState<any>(null);
  const [chats, setChats] = useState<any[]>([]);
  const [thinking, setThinking] = useState(false);

  const [createForm, setCreateForm] = useState({ scenarioId: '', mode: 'ai' as 'ai' | 'human', conn: 'direct' as 'direct' | 'relay', characterId: '', nickname: '' });
  const [joinForm, setJoinForm] = useState({ address: '', code: '', nickname: '', characterId: '' });

  const clientRef = useRef<RoomClient | null>(null);
  const hostInfoRef = useRef<any>(null);
  const youRef = useRef<any>(null);
  const lastPlayerRef = useRef<string>('');
  const stateRef = useRef<any>(null);

  useEffect(() => { youRef.current = you; }, [you]);
  useEffect(() => { stateRef.current = state; }, [state]);

  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const [sc, ch, st] = await Promise.all([call('scenarios:list'), call('characters:list'), call('settings:get')]);
        if (!alive) return;
        setScenarios(sc || []);
        setCharacters(ch || []);
        setSettings(st || {});
        const defScenario = (sc || []).find((s: any) => s.builtin) || (sc || [])[0] || {};
        const defChar = (ch || []).find((c: any) => c.builtin) || (ch || [])[0] || {};
        let lastAddr = '';
        try { lastAddr = localStorage.getItem('cocraft.lastRoomAddress') || ''; } catch (_) { lastAddr = ''; }
        const nick = (st && st.nickname) || '调查员';
        setCreateForm((f) => ({ ...f, scenarioId: defScenario.id || '', characterId: defChar.id || '', nickname: nick }));
        setJoinForm((f) => ({ ...f, address: lastAddr || (st && st.relayUrl) || '', nickname: nick, characterId: defChar.id || '' }));
      } catch (e) { if (alive) setErr(errMsg(e)); }
    })();
    return () => { alive = false; };
  }, []);

  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(''), 3200); return () => clearTimeout(t); }, [toast]);

  const groups = useMemo(() => groupScenarios(scenarios), [scenarios]);

  const resetRoom = () => {
    const c = clientRef.current;
    clientRef.current = null;
    if (c) { try { c.disconnect(); } catch (_) { /* ignore */ } }
    hostInfoRef.current = null;
    youRef.current = null;
    lastPlayerRef.current = '';
    setHostInfo(null);
    setYou(null);
    setState(null);
    setChats([]);
    setThinking(false);
    setConnStatus('idle');
    setScreen('form');
  };

  const handleClosed = (reason: string) => {
    const wasHost = !!(youRef.current && youRef.current.isHost) || !!hostInfoRef.current;
    setInfoMsg(ROOM_CLOSED_TEXT[reason] || '房间已关闭。');
    resetRoom();
    if (wasHost) call('room:hostStop').catch(() => {});
  };

  const wire = (client: RoomClient) => {
    client.onStatus = (s) => setConnStatus(s);
    client.onMessage = (m) => {
      if (!m || !m.t) return;
      if (m.t === 'room:joined') {
        const pid = m.you && m.you.playerId;
        if (lastPlayerRef.current && lastPlayerRef.current !== pid) setChats([]);
        lastPlayerRef.current = pid || '';
        youRef.current = m.you;
        setYou(m.you);
        setState(m.state);
        setErr('');
        setScreen('room');
        return;
      }
      if (m.t === 'room:state') { setState(m.state); return; }
      if (m.t === 'room:event') {
        const ev = m.event;
        if (!ev) return;
        if (ev.type === 'chat') {
          setChats((prev) => (prev.some((c) => c.seq === ev.seq) ? prev : [...prev, { ...ev, id: 'chat_' + ev.seq }].slice(-300)));
        } else if (ev.type === 'gm_thinking') {
          setThinking(!!ev.thinking);
        }
        return;
      }
      if (m.t === 'room:error') {
        setErr(m.message || '操作失败');
        return;
      }
      if (m.t === 'room:closed') {
        handleClosed(m.reason || 'CLOSED');
        return;
      }
      if (m.t === 'client:error') {
        setErr(m.message || '连接失败');
      }
    };
  };

  const createRoom = async () => {
    setErr(''); setInfoMsg('');
    const { mode, conn, scenarioId } = createForm;
    const name = (createForm.nickname || '').trim() || '房主';
    const ch = mode === 'ai' ? characters.find((c) => c.id === createForm.characterId) : null;
    if (!scenarioId) { setErr('请选择剧本'); return; }
    if (mode === 'ai' && !ch) { setErr('请选择你的角色卡'); return; }
    if (conn === 'relay' && !(settings && settings.relayUrl)) { setErr('请先在设置页填写中继服务器地址'); return; }
    setBusy(true);
    try {
      const r = await call('room:hostStart', { options: { mode, useRelay: conn === 'relay', scenarioId } });
      hostInfoRef.current = r;
      setHostInfo(r);
      const url = r.relay ? toWsUrl(r.relayUrl || r.localUrl) : r.localUrl;
      const client = new RoomClient();
      clientRef.current = client;
      wire(client);
      client.connect(url, { code: r.roomCode, name, character: ch || undefined, hostToken: r.hostToken });
      setScreen('room');
    } catch (e) { setErr(errMsg(e)); }
    finally { setBusy(false); }
  };

  const joinRoom = () => {
    setErr(''); setInfoMsg('');
    const url = toWsUrl(joinForm.address);
    const code = joinForm.code.trim();
    if (!url) { setErr('请填写服务器地址（例如 192.168.1.23:7799）'); return; }
    if (!/^\d{6}$/.test(code)) { setErr('房间码应为 6 位数字'); return; }
    const ch = characters.find((c) => c.id === joinForm.characterId);
    if (!ch) { setErr('请选择角色卡'); return; }
    const name = (joinForm.nickname || '').trim() || '调查员';
    try { localStorage.setItem('cocraft.lastRoomAddress', joinForm.address.trim()); } catch (_) { /* ignore */ }
    const client = new RoomClient();
    clientRef.current = client;
    wire(client);
    client.connect(url, { code, name, character: ch });
    setScreen('room');
  };

  const onEndRoom = async () => {
    if (!window.confirm('结束房间？所有玩家会被移出，整场记录将保存在本机（最多 20 场）。')) return;
    try { const c = clientRef.current; if (c) c.send({ t: 'room:close' }); } catch (_) { /* ignore */ }
    try { await call('room:hostStop'); } catch (_) { /* ignore */ }
    resetRoom();
    setInfoMsg('房间已结束，整场记录已保存在本地。');
  };

  const onLeaveRoom = () => {
    try { const c = clientRef.current; if (c) c.send({ t: 'room:leave' }); } catch (_) { /* ignore */ }
    resetRoom();
    setInfoMsg('已离开房间。');
  };

  const copyInvite = async () => {
    if (!state) return;
    const lines = ['【CoCraft 联机邀请】', `剧本：${state.scenario.title}`];
    const info = hostInfoRef.current || hostInfo;
    if (info && info.relay) lines.push(`中继地址：${info.relayUrl}`);
    else if (info && info.addresses && info.addresses.length) lines.push(`地址：${info.addresses.join(' / ')}`);
    lines.push(`房间码：${state.roomCode}`);
    lines.push('打开 CoCraft → 联机 → 加入房间，填写以上地址与房间码。');
    const text = lines.join('\n');
    try {
      await navigator.clipboard.writeText(text);
      setToast('邀请信息已复制');
    } catch (_) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
        setToast('邀请信息已复制');
      } catch (__) { setToast('复制失败，请手动记录房间码与地址'); }
    }
  };

  /* ------------------------------ 对局中 ------------------------------ */

  if (screen === 'room' && state && (state.phase === 'playing' || state.phase === 'ended') && clientRef.current) {
    return (
      <>
        <RoomPlay
          client={clientRef.current}
          state={state}
          chats={chats}
          you={you}
          thinking={thinking}
          connStatus={connStatus}
          roomErr={err}
          onLeave={onLeaveRoom}
          onEnd={onEndRoom}
          onToast={setToast}
        />
        {toast && <div className="toast">{toast}</div>}
      </>
    );
  }

  /* ------------------------------ 大厅 / 连接中 ------------------------------ */

  if (screen === 'room') {
    const isHost = !!(you && you.isHost);
    const isGM = !!(you && you.isGM);
    const members: any[] = (state && state.members) || [];
    const humans = members.filter((m) => !m.isGM && m.online !== false);
    const canStart = humans.length > 0 && humans.every((m) => m.ready && m.character);
    const info = hostInfo || hostInfoRef.current;

    return (
      <div className="page multi">
        <div className="page-head">
          <div>
            <h1 className="page-title"><Icon name="users" size={22} /> 联机大厅</h1>
            <p className="page-desc">{state ? `剧本《${state.scenario.title}》 · ${state.mode === 'human' ? '人类守密人' : 'AI 守密人'}` : '正在连接房间…'}</p>
          </div>
          <div className="page-head-actions">
            {state && <div className="ai-status"><span className="dot" />{connStatus === 'open' ? '已连接' : connStatus === 'reconnecting' ? '重连中…' : connStatus === 'connecting' ? '连接中…' : '已断开'}</div>}
          </div>
        </div>

        {err && <div className="banner error">{err}</div>}
        {infoMsg && <div className="banner ok">{infoMsg}</div>}

        {!state ? (
          <div className="panel">
            <div className="empty-inline">{connStatus === 'reconnecting' ? '连接失败，正在重试…请检查地址与房间码。' : '正在连接房间…'}</div>
            <div className="settings-actions">
              <button className="btn" onClick={() => { resetRoom(); }}>取消并返回</button>
            </div>
          </div>
        ) : (
          <>
            <section className="panel room-lobby-head">
              <div className="room-code-wrap">
                <div className="field-label">房间码</div>
                <div className="room-code">{state.roomCode}</div>
              </div>
              <div className="room-lobby-side">
                <div className="room-addr-list">
                  {info && info.relay && <div><span className="field-label">中继地址</span> <code>{info.relayUrl}</code></div>}
                  {info && !info.relay && (info.addresses || []).map((a: string) => (
                    <div key={a}><span className="field-label">局域网地址</span> <code>{a}</code></div>
                  ))}
                  {info && !info.relay && info.localUrl && <div><span className="field-label">本机测试</span> <code>{info.localUrl}</code></div>}
                  {!isHost && <div><span className="field-label">房主</span> {state.hostName || '—'}</div>}
                </div>
                <div className="settings-actions">
                  <button className="btn primary" onClick={copyInvite}><Icon name="copy" /> 复制邀请信息</button>
                  <button className="btn ghost" onClick={isHost ? onEndRoom : onLeaveRoom}>{isHost ? '解散房间' : '离开房间'}</button>
                </div>
              </div>
            </section>

            <section className="panel">
              <div className="panel-head">
                <div className="panel-title">玩家（{members.length}/8）</div>
                {isHost && (
                  <button className="btn primary" onClick={() => { setErr(''); clientRef.current?.send({ t: 'room:start' }); }} disabled={!canStart}>
                    <Icon name="play" /> 开始游戏
                  </button>
                )}
              </div>
              {isHost && !canStart && <div className="field-hint">所有在线玩家都准备好并选好角色卡后即可开始。</div>}
              <div className="member-list">
                {members.map((m) => {
                  const c = m.character;
                  const isMe = you && m.playerId === you.playerId;
                  return (
                    <div className={'member-row' + (m.online === false ? ' offline' : '')} key={m.playerId}>
                      <div className="member-main">
                        <div className="member-name">
                          {m.name}
                          <span className="member-tags">
                            {m.isHost && <span className="tag gold">房主</span>}
                            {m.isGM && <span className="tag gold">守密人</span>}
                            {!m.isGM && <span className={'tag' + (m.ready ? ' gold' : '')}>{m.ready ? '已准备' : '未准备'}</span>}
                            {m.online === false && <span className="tag red">离线</span>}
                            {isMe && <span className="tag">你</span>}
                          </span>
                        </div>
                        <div className="member-sub">
                          {c ? `${c.name} · ${c.occupation || '调查员'} · HP ${c.hp}/${c.hpMax} · SAN ${c.san}` : (m.isGM ? '主持本场游戏（不挂角色卡）' : '未选择角色卡')}
                        </div>
                      </div>
                      <div className="member-actions">
                        {isMe && !m.isGM && m.online !== false && (
                          <button className="btn sm" onClick={() => { setErr(''); clientRef.current?.send({ t: 'room:ready', ready: !m.ready }); }}>{m.ready ? '取消准备' : '准备'}</button>
                        )}
                        {isHost && !m.isHost && (
                          <>
                            <button className="btn sm" onClick={() => { setErr(''); clientRef.current?.send({ t: 'room:transferHost', playerId: m.playerId }); }}>移交房主</button>
                            <button className="btn sm ghost danger" onClick={() => { if (window.confirm(`把 ${m.name} 移出房间？`)) { setErr(''); clientRef.current?.send({ t: 'room:kick', playerId: m.playerId }); } }}>踢出</button>
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              {!isHost && <div className="field-hint">等待房主开始游戏。开局后所有人会同时进入同一场团。</div>}
            </section>
          </>
        )}
      </div>
    );
  }

  /* -------------------------------- 表单页 -------------------------------- */

  return (
    <div className="page multi">
      <div className="page-head">
        <div>
          <h1 className="page-title"><Icon name="users" size={22} /> 联机开团</h1>
          <p className="page-desc">房主直连零部署：同一 Wi-Fi 下输入地址与房间码即可加入；也可以使用中继服务器跨网络联机。AI 守密人只在房主端运行。</p>
        </div>
      </div>

      {err && <div className="banner error">{err}</div>}
      {infoMsg && <div className="banner ok">{infoMsg}</div>}

      <div className="panel multi-panel">
        <div className="multi-tabs">
          <button className={'chip' + (tab === 'create' ? ' active' : '')} onClick={() => { setTab('create'); setErr(''); }}>创建房间</button>
          <button className={'chip' + (tab === 'join' ? ' active' : '')} onClick={() => { setTab('join'); setErr(''); }}>加入房间</button>
        </div>

        {tab === 'create' ? (
          <div className="multi-form">
            <div className="grid-2">
              <label className="field">
                <span className="field-label">剧本</span>
                <select className="input" value={createForm.scenarioId} onChange={(e) => setCreateForm((f) => ({ ...f, scenarioId: e.target.value }))}>
                  {groups.custom.length > 0 && (
                    <optgroup label="我的剧本">
                      {groups.custom.map((s: any) => <option key={s.id} value={s.id}>{s.title}</option>)}
                    </optgroup>
                  )}
                  {groups.builtin.length > 0 && (
                    <optgroup label="内置示例">
                      {groups.builtin.map((s: any) => <option key={s.id} value={s.id}>{s.title}</option>)}
                    </optgroup>
                  )}
                  {groups.modules.length > 0 && (
                    <optgroup label="模组库 · 简介">
                      {groups.modules.map((s: any) => <option key={s.id} value={s.id}>{s.title}</option>)}
                    </optgroup>
                  )}
                </select>
              </label>
              <label className="field">
                <span className="field-label">守密人模式</span>
                <select className="input" value={createForm.mode} onChange={(e) => setCreateForm((f) => ({ ...f, mode: e.target.value as 'ai' | 'human' }))}>
                  <option value="ai">AI 守密人（房主端运行 LLM / 离线模板）</option>
                  <option value="human">人类守密人（房主当 GM，不挂角色卡）</option>
                </select>
              </label>
            </div>

            <div className="grid-2">
              <label className="field">
                <span className="field-label">联机方式</span>
                <select className="input" value={createForm.conn} onChange={(e) => setCreateForm((f) => ({ ...f, conn: e.target.value as 'direct' | 'relay' }))}>
                  <option value="direct">本机直连（房主模式 · 零部署）</option>
                  <option value="relay">中继服务器（需在设置页填写地址）</option>
                </select>
                {createForm.conn === 'relay' && (
                  <span className="field-hint">
                    {settings && settings.relayUrl ? `当前中继：${settings.relayUrl}` : '还没有填写中继地址，请先到设置页填写。'}
                  </span>
                )}
              </label>
              <label className="field">
                <span className="field-label">昵称</span>
                <input className="input" maxLength={12} value={createForm.nickname} onChange={(e) => setCreateForm((f) => ({ ...f, nickname: e.target.value }))} placeholder="最多 12 字" />
              </label>
            </div>

            <label className="field">
              <span className="field-label">我的角色卡{createForm.mode === 'human' ? '（人类守密人不需要角色卡）' : ''}</span>
              <select className="input" value={createForm.characterId} disabled={createForm.mode === 'human'} onChange={(e) => setCreateForm((f) => ({ ...f, characterId: e.target.value }))}>
                {characters.map((c: any) => <option key={c.id} value={c.id}>{c.name} · {c.occupation || '调查员'} · HP {c.hp}/{c.hpMax} · SAN {c.san}</option>)}
              </select>
            </label>

            <div className="settings-actions">
              <button className="btn primary" onClick={createRoom} disabled={busy}><Icon name="users" /> {busy ? '正在创建…' : '创建联机房间'}</button>
            </div>
            <div className="notice-box">
              <b>房主模式：</b>创建后会显示房间码与局域网地址（IP:端口），其他玩家在同一 Wi-Fi 下输入地址与房间码即可加入。AI 守密人与 API Key 只留在房主本机。
            </div>
          </div>
        ) : (
          <div className="multi-form">
            <div className="grid-2">
              <label className="field">
                <span className="field-label">服务器地址</span>
                <input className="input" value={joinForm.address} onChange={(e) => setJoinForm((f) => ({ ...f, address: e.target.value }))} placeholder="192.168.1.23:7799 或 中继地址 ws://…" spellCheck={false} />
                <span className="field-hint">房主模式填邀请里的地址；中继模式填中继服务器地址。</span>
              </label>
              <label className="field">
                <span className="field-label">房间码（6 位数字）</span>
                <input className="input room-code-input" maxLength={6} value={joinForm.code} onChange={(e) => setJoinForm((f) => ({ ...f, code: e.target.value.replace(/\D/g, '').slice(0, 6) }))} placeholder="000000" inputMode="numeric" />
              </label>
            </div>
            <div className="grid-2">
              <label className="field">
                <span className="field-label">昵称</span>
                <input className="input" maxLength={12} value={joinForm.nickname} onChange={(e) => setJoinForm((f) => ({ ...f, nickname: e.target.value }))} placeholder="最多 12 字" />
              </label>
              <label className="field">
                <span className="field-label">选择角色卡</span>
                <select className="input" value={joinForm.characterId} onChange={(e) => setJoinForm((f) => ({ ...f, characterId: e.target.value }))}>
                  {characters.map((c: any) => <option key={c.id} value={c.id}>{c.name} · {c.occupation || '调查员'} · HP {c.hp}/{c.hpMax} · SAN {c.san}</option>)}
                </select>
              </label>
            </div>
            <div className="settings-actions">
              <button className="btn primary" onClick={joinRoom}><Icon name="users" /> 加入房间</button>
              <button className="btn ghost" onClick={() => nav('settings')}>设置中继地址</button>
            </div>
            <div className="notice-box">
              <b>加入须知：</b>请使用房主发来的地址与 6 位房间码；大厅里先点「准备」，等房主开始游戏。掉线后会自动重连并恢复原座位。
            </div>
          </div>
        )}
      </div>

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
