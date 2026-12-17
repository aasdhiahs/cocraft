/** 联机房间客户端：WebSocket 收发、seq 去重、指数退避重连与 lastSeq 补发（渲染层唯一网络封装） */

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

  private seen = new Set<number>();
  private retry = 0;
  private closedByUser = false;
  private pingTimer: any = null;
  private reconnectTimer: any = null;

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
      const base = { ...this.joinPayload };
      if (this.shouldResume()) {
        base.playerId = this.you.playerId;
        base.resumeToken = this.you.resumeToken;
        base.lastSeq = this.lastSeq;
      }
      try { ws.send(JSON.stringify({ t: 'room:join', ...base })); } catch (_) { /* ignore */ }
    };
    ws.onmessage = (ev) => {
      let m: any;
      try { m = JSON.parse(String(ev.data)); } catch (_) { return; }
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
      this.stopPing();
      if (this.closedByUser) { this.setStatus('closed'); return; }
      this.scheduleReconnect();
    };
    ws.onerror = () => { /* onclose 会接管重连 */ };
  }

  private scheduleReconnect() {
    const delays = [500, 1000, 2000, 4000, 8000];
    const d = delays[Math.min(this.retry, delays.length - 1)];
    this.retry += 1;
    this.setStatus('reconnecting');
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => { if (!this.closedByUser) this.open(); }, d);
  }

  private startPing() {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      try { this.send({ t: 'ping', t0: Date.now() }); } catch (_) { /* ignore */ }
    }, 20000);
  }

  private stopPing() {
    if (this.pingTimer) { clearInterval(this.pingTimer); this.pingTimer = null; }
  }

  private stopTimers() {
    this.stopPing();
    clearTimeout(this.reconnectTimer);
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
      try { ws.onclose = null; ws.close(); } catch (_) { /* ignore */ }
    }
    this.setStatus('idle');
  }

  private setStatus(s: RoomStatus) {
    this.status = s;
    this.onStatus?.(s);
  }
}

/** 把玩家填写的地址规范成 WebSocket URL（ip:port → ws://ip:port；http(s) → ws(s)） */
export function toWsUrl(raw: string): string {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (/^wss?:\/\//i.test(s)) return s.replace(/\/+$/, '');
  if (/^https:\/\//i.test(s)) s = s.replace(/^https/i, 'wss');
  else if (/^http:\/\//i.test(s)) s = s.replace(/^http/i, 'ws');
  else s = 'ws://' + s.replace(/^\/+/, '');
  return s.replace(/\/+$/, '');
}
