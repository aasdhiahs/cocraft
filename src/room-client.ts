/** 联机房间客户端：WebSocket 收发、seq 去重、pong 超时检测、指数退避重连与 lastSeq 补发（渲染层唯一网络封装） */
// @ts-ignore 共享 CJS 工具（主进程 / 渲染层 / 测试共用）
import relayUtil from '../shared/relay-url.cjs';

export type RoomStatus = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

export class RoomClient {
  ws: WebSocket | null = null;
  url = '';
  status: RoomStatus = 'idle';
  lastSeq = 0;
  you: any = null;
  resumeToken = '';
  joinPayload: any = null;
  onStatus?: (s: RoomStatus) => void;
  onMessage?: (m: any) => void;

  pingIntervalMs = 15000;
  pongTimeoutMs = 35000;
  now: () => number = () => Date.now();
  setIntervalFn: (fn: () => void, ms: number) => any = (fn, ms) => setInterval(fn, ms);
  clearIntervalFn: (id: any) => void = (id) => clearInterval(id);
  setTimeoutFn: (fn: () => void, ms: number) => any = (fn, ms) => setTimeout(fn, ms);
  clearTimeoutFn: (id: any) => void = (id) => clearTimeout(id);

  private seen = new Set<number>();
  private retry = 0;
  private closedByUser = false;
  private pingTimer: any = null;
  private reconnectTimer: any = null;
  private lastPongAt = 0;

  constructor(opts: Partial<Pick<RoomClient, 'pingIntervalMs' | 'pongTimeoutMs' | 'now' | 'setIntervalFn' | 'clearIntervalFn' | 'setTimeoutFn' | 'clearTimeoutFn'>> = {}) {
    Object.assign(this, opts);
  }

  connect(url: string, joinMsg: any) {
    this.disconnect();
    this.url = url;
    this.joinPayload = joinMsg;
    this.closedByUser = false;
    this.retry = 0;
    this.lastSeq = 0;
    this.seen.clear();
    this.you = null;
    this.resumeToken = '';
    this.lastPongAt = 0;
    this.open();
  }

  private shouldResume() {
    return !!(this.you && this.you.playerId && this.you.resumeToken);
  }

  private open() {
    this.setStatus(this.retry > 0 ? 'reconnecting' : 'connecting');
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch (_) {
      this.closedByUser = true;
      this.setStatus('closed');
      this.onMessage?.({ t: 'client:error', message: '服务器地址无效' });
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.lastPongAt = this.now();
      const base = { ...this.joinPayload };
      if (this.shouldResume()) {
        base.playerId = this.you.playerId;
        base.resumeToken = this.you.resumeToken;
        base.lastSeq = this.lastSeq;
      }
      try { ws.send(JSON.stringify({ t: 'room:join', ...base })); } catch (_) { /* ignore */ }
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      let m: any;
      try { m = JSON.parse(String(ev.data)); } catch (_) { return; }
      this.lastPongAt = this.now();
      if (m.t === 'pong') {
        this.onMessage?.(m);
        return;
      }
      if (m.t === 'room:event') {
        if (typeof m.seq === 'number') {
          if (this.seen.has(m.seq)) return;
          this.seen.add(m.seq);
          this.lastSeq = Math.max(this.lastSeq, m.seq);
        }
        this.onMessage?.(m);
        return;
      }
      if (m.t === 'room:joined') {
        this.you = m.you;
        this.resumeToken = (m.you && m.you.resumeToken) || '';
        this.retry = 0;
        this.lastPongAt = this.now();
        this.setStatus('open');
        this.onMessage?.(m);
        // 断线期间缺失的事件（只含缓冲内缺失部分）：去重后补放
        const missed = Array.isArray(m.events) ? m.events : [];
        for (const e of missed) {
          if (typeof e.seq === 'number') {
            if (this.seen.has(e.seq)) continue;
            this.seen.add(e.seq);
            this.lastSeq = Math.max(this.lastSeq, e.seq);
          }
          this.onMessage?.({ t: 'room:event', seq: e.seq, ts: e.t, event: e });
        }
        this.startPing();
        return;
      }
      if (m.t === 'room:state') {
        if (m.state && typeof m.state.seq === 'number') this.lastSeq = Math.max(this.lastSeq, m.state.seq);
        this.onMessage?.(m);
        return;
      }
      if (m.t === 'room:closed') {
        this.closedByUser = true;
        this.stopTimers();
        this.setStatus('closed');
        this.onMessage?.(m);
        return;
      }
      this.onMessage?.(m);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopPing();
      if (this.closedByUser) { this.setStatus('closed'); return; }
      this.scheduleReconnect();
    };
    ws.onerror = () => { /* onclose 会接管重连 */ };
  }

  private scheduleReconnect() {
    const delays = [500, 1000, 2000, 4000, 8000];
    const base = delays[Math.min(this.retry, delays.length - 1)];
    const d = Math.max(200, Math.round(base * (0.8 + Math.random() * 0.4)));
    this.retry += 1;
    this.setStatus('reconnecting');
    if (this.reconnectTimer) this.clearTimeoutFn(this.reconnectTimer);
    this.reconnectTimer = this.setTimeoutFn(() => { if (!this.closedByUser) this.open(); }, d);
  }

  private startPing() {
    this.stopPing();
    this.lastPongAt = this.now();
    this.pingTimer = this.setIntervalFn(() => {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const now = this.now();
      if (this.lastPongAt && now - this.lastPongAt > this.pongTimeoutMs) {
        // 多个周期没收到 pong：判定半开连接，主动断开并重连
        this.forceReconnect();
        return;
      }
      try { ws.send(JSON.stringify({ t: 'ping', t0: now })); } catch (_) { /* ignore */ }
    }, this.pingIntervalMs);
  }

  /** 供测试/超时路径调用：主动放弃当前半开连接，触发 onclose → 重连；若 close 事件不触发则兜底 */
  forceReconnect() {
    const ws = this.ws;
    this.stopPing();
    if (!ws) { if (!this.closedByUser) this.scheduleReconnect(); return; }
    try { ws.close(); } catch (_) { /* ignore */ }
    this.setTimeoutFn(() => {
      if (this.ws !== ws || this.closedByUser) return;
      // 浏览器/环境中 close 未及时触发 onclose：手动收尾并重连
      try { ws.onclose = null; ws.close(); } catch (_) { /* ignore */ }
      this.ws = null;
      this.scheduleReconnect();
    }, 1200);
  }

  private stopPing() {
    if (this.pingTimer) { this.clearIntervalFn(this.pingTimer); this.pingTimer = null; }
  }

  private stopTimers() {
    this.stopPing();
    if (this.reconnectTimer) { this.clearTimeoutFn(this.reconnectTimer); this.reconnectTimer = null; }
  }

  send(msg: any): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try { this.ws.send(JSON.stringify(msg)); return true; } catch (_) { return false; }
    }
    return false;
  }

  disconnect() {
    this.closedByUser = true;
    this.stopTimers();
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try { ws.onclose = null; ws.onmessage = null; ws.onopen = null; ws.close(); } catch (_) { /* ignore */ }
    }
    this.setStatus('idle');
  }

  private setStatus(s: RoomStatus) {
    this.status = s;
    this.onStatus?.(s);
  }
}

/**
 * 把玩家填写的地址规范成 WebSocket URL（与主进程/中继测试共用 shared/relay-url.cjs）：
 * - ip:port → ws://ip:port/；http(s) → ws(s)；保留 ?sharecode=…；
 * - 空串 / 含空白 / 非法协议返回 ''（需要具体原因时用 normalizeRelayUrl）。
 */
export function toWsUrl(raw: string): string {
  const r = relayUtil.normalizeRelayUrl(raw);
  return r.ok ? r.url : '';
}

/** 校验并规范化中继/直连地址，返回 {ok,url,error} */
export function normalizeRelayInput(raw: string): { ok: boolean; url: string; error: string } {
  const r = relayUtil.normalizeRelayUrl(raw);
  return { ok: !!r.ok, url: r.url || '', error: r.error || '' };
}
