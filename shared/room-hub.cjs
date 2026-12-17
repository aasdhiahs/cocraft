'use strict';
/**
 * 与传输无关的房间核心（纯 CJS）：
 * - 直连模式：跑在房主主进程，配合内嵌 ws 服务；
 * - 中继模式：跑在 server/index.cjs，负责房间码分配、成员管理、消息路由与事件广播。
 * 通过注入的 send(clientId, msg) 与 onGameIntent(roomCode, clientId, playerId, msg) 与上层交互。
 *
 * v0.5 分线：
 * - publishEvent(roomCode, event, { toPlayerId })：带收件人的定向事件只发给该玩家；缺省为公共广播。
 * - replayFor(room, lastSeq, playerId)：只补发公共事件 + 该玩家私人事件。
 * - 房主（中继 agent）离线宽限去抖：短暂断开不立即广播，超时后只提示一次；60s 后由上层超时散房。
 */
const crypto = require('node:crypto');
const P = require('./protocol.cjs');
const { LIMITS, ERR } = P;

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  if (x.length !== y.length || x.length === 0) return false;
  return crypto.timingSafeEqual(x, y);
}

function publicScenario(scenario) {
  const sc = scenario && typeof scenario === 'object' ? scenario : {};
  return {
    id: String(sc.id || ''),
    title: String(sc.title || '未命名剧本').slice(0, 80),
    meta: sc.meta && typeof sc.meta === 'object' ? P.clone(sc.meta) : {},
    intro: String(sc.intro || '').slice(0, 4000),
    scenes: (Array.isArray(sc.scenes) ? sc.scenes : []).map((s) => ({ name: String((s && s.name) || '').slice(0, 80) })),
    npcs: (Array.isArray(sc.npcs) ? sc.npcs : []).map((n) => ({
      id: n.id, name: String(n.name || '').slice(0, 40), role: String(n.role || 'NPC').slice(0, 30), description: String(n.description || '').slice(0, 400),
    })),
  };
}

function wireEvent(ev) {
  if (!ev || typeof ev !== 'object') return ev;
  const out = {};
  for (const k of Object.keys(ev)) if (k !== '_to') out[k] = ev[k];
  return out;
}

class RoomHub {
  constructor(opts = {}) {
    this.send = typeof opts.send === 'function' ? opts.send : () => {};
    this.onGameIntent = typeof opts.onGameIntent === 'function' ? opts.onGameIntent : () => {};
    this.onRoomClosed = typeof opts.onRoomClosed === 'function' ? opts.onRoomClosed : () => {};
    this.onAgentGone = typeof opts.onAgentGone === 'function' ? opts.onAgentGone : () => {};
    this.onPresence = typeof opts.onPresence === 'function' ? opts.onPresence : () => {};
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    this.relay = !!opts.relay;
    this.randInt = opts.randInt;
    this.agentGraceNoticeMs = Number.isFinite(Number(opts.agentGraceNoticeMs)) ? Math.max(0, Number(opts.agentGraceNoticeMs)) : LIMITS.agentGraceNoticeMs;
    this.rooms = new Map();
    this.conns = new Map(); // clientId -> { roomCode, playerId|null, agent? }
    this.joinFails = new Map(); // ip -> { count, firstAt, blockedUntil }
  }

  /* ------------------------------- 工具 ------------------------------- */

  err(clientId, code) {
    this.send(clientId, { t: 'room:error', code, message: P.errText(code) });
  }

  recordJoinFail(ip) {
    const now = this.now();
    const rec = this.joinFails.get(ip) || { count: 0, firstAt: now, blockedUntil: 0 };
    if (now - rec.firstAt > 60 * 1000) { rec.count = 0; rec.firstAt = now; }
    rec.count += 1;
    if (rec.count >= 5) { rec.blockedUntil = now + 30 * 1000; rec.count = 0; rec.firstAt = now; }
    this.joinFails.set(ip, rec);
  }

  /* ------------------------------ 房间生命周期 ------------------------------ */

  createRoom({ code, hostToken, mode, scenario, options, relay } = {}) {
    let roomCode = code && P.isRoomCode(code) ? String(code) : '';
    if (!roomCode) {
      for (let i = 0; i < 50; i += 1) {
        const c = P.genRoomCode(this.randInt);
        if (!this.rooms.has(c)) { roomCode = c; break; }
      }
    }
    if (!roomCode) throw new Error('无法分配房间码');
    const room = {
      code: roomCode,
      hostToken: hostToken || P.genToken(24),
      relay: relay == null ? this.relay : !!relay,
      phase: 'lobby',
      mode: mode === 'human' ? 'human' : 'ai',
      scenario: publicScenario(scenario),
      options: options && typeof options === 'object' ? P.clone(options) : {},
      members: [],
      seq: 0,
      events: [],
      gameState: null,
      agentClientId: null,
      agentOfflineAt: 0,
      agentOfflineAnnounced: false,
      agentNoticeTimer: null,
      gmView: {},
      closed: false,
      createdAt: this.now(),
      startedAt: 0,
    };
    this.rooms.set(roomCode, room);
    return room;
  }

  getRoom(code) {
    return this.rooms.get(String(code || '')) || null;
  }

  getMembers(code) {
    const room = this.getRoom(code);
    if (!room) return [];
    return room.members.map((m) => ({
      playerId: m.playerId, name: m.name, isHost: m.isHost, isGM: m.isGM, ready: m.ready, online: m.online, character: P.clone(m.character),
    }));
  }

  _clearAgentNotice(room) {
    if (room.agentNoticeTimer) {
      clearTimeout(room.agentNoticeTimer);
      room.agentNoticeTimer = null;
    }
  }

  attachHostAgent(code, clientId) {
    const room = this.getRoom(code);
    if (!room) return false;
    this._clearAgentNotice(room);
    const prev = room.agentClientId;
    const wasOffline = !!room.agentOfflineAt;
    const announced = !!room.agentOfflineAnnounced;
    room.agentClientId = clientId;
    room.agentOfflineAt = 0;
    room.agentOfflineAnnounced = false;
    this.conns.set(clientId, { roomCode: room.code, playerId: null, agent: true });
    // 宽限期内重连：不广播任何离线/上线噪声；已经提示过离线后才补一条“已重新连接”
    if (wasOffline && announced && prev !== clientId) {
      this.publishEvent(room.code, { type: 'system', text: '房主已重新连接。' });
    }
    return true;
  }

  closeRoom(code, reason = 'HOST_CLOSED') {
    const room = this.getRoom(code);
    if (!room || room.closed) return;
    room.closed = true;
    this._clearAgentNotice(room);
    const targets = [];
    for (const m of room.members) if (m.clientId) targets.push(m.clientId);
    if (room.agentClientId) targets.push(room.agentClientId);
    for (const cid of targets) {
      this.conns.delete(cid);
      this.send(cid, { t: 'room:closed', reason });
    }
    this.conns.forEach((v, k) => { if (v.roomCode === room.code) this.conns.delete(k); });
    this.rooms.delete(room.code);
    try { this.onRoomClosed(room, reason); } catch (_) { /* ignore */ }
  }

  /* -------------------------------- 加入 -------------------------------- */

  join(clientId, msg, meta = {}) {
    if (this.conns.has(clientId)) this.detach(clientId);
    const ip = meta.ip || 'local';
    const now = this.now();
    const fail = this.joinFails.get(ip);
    if (fail && fail.blockedUntil > now) { this.err(clientId, 'RATE_LIMITED'); return null; }

    const rawCode = String(msg.code == null ? '' : msg.code).trim();
    if (!P.isRoomCode(rawCode)) { this.recordJoinFail(ip); this.err(clientId, 'BAD_CODE'); return null; }
    const room = this.rooms.get(rawCode);
    if (!room || room.closed) { this.recordJoinFail(ip); this.err(clientId, 'ROOM_NOT_FOUND'); return null; }
    this.joinFails.delete(ip);

    const name = P.sanitizeName(msg.name);
    let ch = null;
    if (msg.character != null) {
      if (P.byteSize(msg.character) > LIMITS.character) { this.err(clientId, 'TOO_LARGE'); return null; }
      ch = P.normalizeRoomCharacter(msg.character);
      if (!ch) { this.err(clientId, 'BAD_MESSAGE'); return null; }
    }

    const lastSeq = Number.isFinite(Number(msg.lastSeq)) ? Number(msg.lastSeq) : null;
    const isHostToken = !!msg.hostToken && safeEqual(msg.hostToken, room.hostToken);
    let member = null;

    if (isHostToken) {
      member = room.members.find((m) => m.isHost && (m.playerId === msg.playerId || (msg.resumeToken && m.resumeToken === msg.resumeToken)));
    } else if (msg.playerId && msg.resumeToken) {
      const candidate = room.members.find((m) => m.playerId === msg.playerId && m.resumeToken === msg.resumeToken && !m.isHost);
      if (candidate) member = candidate;
    }

    if (member) {
      // 重连 / 房主回归：复用原座位
      if (member.clientId && member.clientId !== clientId) {
        const old = member.clientId;
        this.conns.delete(old);
        this.send(old, { t: 'room:closed', reason: 'REPLACED' });
      }
      member.clientId = clientId;
      member.online = true;
      if (ch && !member.isGM) member.character = ch;
    } else {
      if (isHostToken) {
        const isGM = room.mode === 'human';
        member = {
          playerId: P.genId('p'),
          name,
          isHost: true,
          isGM,
          ready: isGM,
          online: true,
          character: isGM ? null : ch,
          clientId,
          resumeToken: P.genToken(16),
          joinedAt: now,
        };
        room.members.unshift(member);
      } else {
        if (room.phase !== 'lobby') { this.err(clientId, 'ROOM_STARTED'); return null; }
        if (room.members.length >= LIMITS.maxPlayers) { this.err(clientId, 'ROOM_FULL'); return null; }
        if (!ch) { this.err(clientId, 'NEED_CHARACTER'); return null; }
        member = {
          playerId: P.genId('p'),
          name,
          isHost: false,
          isGM: false,
          ready: false,
          online: true,
          character: ch,
          clientId,
          resumeToken: P.genToken(16),
          joinedAt: now,
        };
        room.members.push(member);
      }
    }

    this.conns.set(clientId, { roomCode: room.code, playerId: member.playerId });
    const missed = this.replayFor(room, lastSeq, member.playerId);
    this.send(clientId, {
      t: 'room:joined',
      you: { playerId: member.playerId, name: member.name, isHost: member.isHost, isGM: member.isGM, resumeToken: member.resumeToken },
      state: P.buildSnapshot(room, member.playerId),
      events: missed,
    });
    this.broadcastPresence(room, member.playerId);
    return { roomCode: room.code, playerId: member.playerId, isHost: member.isHost };
  }

  /** 只补发公共事件 + 该玩家私人事件（且仅缓冲区内） */
  replayFor(room, lastSeq, playerId) {
    if (lastSeq == null) return [];
    if (lastSeq > room.seq) return [];
    if (room.seq - lastSeq > LIMITS.replay) return [];
    return room.events
      .filter((e) => e.seq > lastSeq && (!e._to || e._to === playerId))
      .map(wireEvent);
  }

  /* ------------------------------- 消息分发 ------------------------------- */

  handleClient(clientId, msg, meta = {}) {
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') { this.err(clientId, 'BAD_MESSAGE'); return; }
    if (msg.t === 'room:join') { this.join(clientId, msg, meta); return; }
    if (msg.t === 'ping') { this.send(clientId, { t: 'pong', t0: msg.t0 || 0 }); return; }

    const conn = this.conns.get(clientId);
    if (!conn || !conn.playerId) { this.err(clientId, 'BAD_MESSAGE'); return; }
    const room = this.rooms.get(conn.roomCode);
    if (!room || room.closed) { this.err(clientId, 'ROOM_CLOSED'); return; }
    const member = room.members.find((m) => m.playerId === conn.playerId);
    if (!member) { this.err(clientId, 'BAD_MESSAGE'); return; }

    switch (msg.t) {
      case 'room:ready': {
        if (room.phase !== 'lobby') return this.err(clientId, 'ROOM_STARTED');
        member.ready = !!msg.ready;
        this.broadcastPresence(room);
        return;
      }
      case 'room:chat': {
        const raw = String(msg.text == null ? '' : msg.text);
        const text = P.sanitizeText(raw, LIMITS.chat + 1);
        if (!text) return this.err(clientId, 'BAD_MESSAGE');
        if (Array.from(raw).length > LIMITS.chat) return this.err(clientId, 'TOO_LARGE');
        this.publishEvent(room.code, { type: 'chat', text: text.slice(0, LIMITS.chat), meta: { name: member.name, playerId: member.playerId } });
        return;
      }
      case 'room:act': {
        if (room.phase !== 'playing' && room.phase !== 'ended') return this.err(clientId, 'BAD_STATE');
        if (member.isGM) return this.err(clientId, 'BAD_STATE');
        const line = room.gameState && room.gameState.lines ? room.gameState.lines[member.playerId] : null;
        if (line && line.finished) return this.err(clientId, 'BAD_STATE');
        if (!line && room.gameState && room.gameState.finished) return this.err(clientId, 'BAD_STATE');
        const raw = String(msg.text == null ? '' : msg.text);
        const text = P.sanitizeText(raw, LIMITS.act + 1);
        if (!text) return this.err(clientId, 'BAD_MESSAGE');
        if (Array.from(raw.trim()).length > LIMITS.act) return this.err(clientId, 'TOO_LARGE');
        this.onGameIntent(room.code, clientId, member.playerId, { t: 'room:act', text });
        return;
      }
      case 'room:interlude': {
        if (room.phase !== 'playing') return this.err(clientId, 'BAD_STATE');
        if (member.isGM) return this.err(clientId, 'BAD_STATE');
        const mode = msg.mode === 'skip' ? 'skip' : 'roll';
        this.onGameIntent(room.code, clientId, member.playerId, { t: 'room:interlude', mode });
        return;
      }
      case 'room:dice': {
        if (room.phase !== 'playing') return this.err(clientId, 'BAD_STATE');
        if (member.isGM) return this.err(clientId, 'BAD_STATE');
        const expr = P.sanitizeText(msg.expr || '1d100', 40).replace(/\n/g, ' ') || '1d100';
        const reason = P.sanitizeText(msg.reason || '', 80).replace(/\n/g, ' ');
        this.onGameIntent(room.code, clientId, member.playerId, { t: 'room:dice', expr, reason });
        return;
      }
      case 'room:start': {
        if (!member.isHost) return this.err(clientId, 'NOT_HOST');
        if (room.phase !== 'lobby') return this.err(clientId, 'ROOM_STARTED');
        const humans = room.members.filter((m) => !m.isGM);
        const onlineHumans = humans.filter((m) => m.online);
        if (!humans.length || !onlineHumans.length) return this.err(clientId, 'NOT_READY');
        for (const m of onlineHumans) {
          if (!m.character) return this.err(clientId, 'NEED_CHARACTER');
          if (!m.ready) return this.err(clientId, 'NOT_READY');
        }
        room.phase = 'playing';
        room.startedAt = this.now();
        try { this.onGameIntent(room.code, clientId, member.playerId, { t: 'room:start' }); } catch (e) { console.warn('[hub] start intent failed:', e && e.message); }
        this.broadcastState(room);
        return;
      }
      case 'room:kick': {
        if (!member.isHost) return this.err(clientId, 'NOT_HOST');
        const idx = room.members.findIndex((m) => m.playerId === msg.playerId);
        if (idx < 0 || room.members[idx].isHost) return this.err(clientId, 'BAD_MESSAGE');
        const target = room.members[idx];
        room.members.splice(idx, 1);
        if (target.clientId) {
          this.conns.delete(target.clientId);
          this.send(target.clientId, { t: 'room:closed', reason: 'KICKED' });
        }
        this.broadcastPresence(room);
        return;
      }
      case 'room:transferHost': {
        if (!member.isHost) return this.err(clientId, 'NOT_HOST');
        const target = room.members.find((m) => m.playerId === msg.playerId);
        if (!target || target.playerId === member.playerId) return this.err(clientId, 'BAD_MESSAGE');
        member.isHost = false;
        if (room.mode === 'human') member.isGM = false;
        target.isHost = true;
        target.isGM = room.mode === 'human';
        if (target.isGM) target.ready = true;
        this.broadcastPresence(room);
        return;
      }
      case 'room:leave': {
        if (room.phase === 'lobby') {
          const idx = room.members.findIndex((m) => m.playerId === member.playerId);
          if (idx >= 0) room.members.splice(idx, 1);
          this.conns.delete(clientId);
          this.send(clientId, { t: 'room:closed', reason: 'LEFT' });
          this.broadcastPresence(room);
        } else {
          member.online = false;
          member.clientId = null;
          this.conns.delete(clientId);
          this.send(clientId, { t: 'room:closed', reason: 'LEFT' });
          this.broadcastPresence(room);
        }
        return;
      }
      case 'room:updateCharacter': {
        if (room.phase !== 'lobby') return this.err(clientId, 'ROOM_STARTED');
        if (member.isGM) return this.err(clientId, 'BAD_STATE');
        if (P.byteSize(msg.character) > LIMITS.character) return this.err(clientId, 'TOO_LARGE');
        const ch = P.normalizeRoomCharacter(msg.character);
        if (!ch) return this.err(clientId, 'BAD_MESSAGE');
        member.character = ch;
        this.broadcastPresence(room);
        return;
      }
      case 'room:gmView': {
        // 人类守密人 GM 切换查看/操作的玩家线（仅影响自己的快照）
        if (!member.isHost || room.mode !== 'human') return this.err(clientId, 'NOT_HOST');
        if (room.phase !== 'playing' && room.phase !== 'ended') return this.err(clientId, 'BAD_STATE');
        const target = room.members.find((m) => m.playerId === msg.playerId && !m.isGM);
        if (!target) return this.err(clientId, 'BAD_MESSAGE');
        room.gmView[member.playerId] = target.playerId;
        this.broadcastState(room);
        return;
      }
      case 'room:gmAction': {
        if (!member.isHost || room.mode !== 'human') return this.err(clientId, 'NOT_HOST');
        if (room.phase !== 'playing' && room.phase !== 'ended') return this.err(clientId, 'BAD_STATE');
        this.onGameIntent(room.code, clientId, member.playerId, Object.assign({}, msg));
        return;
      }
      case 'room:close': {
        if (!member.isHost) return this.err(clientId, 'NOT_HOST');
        this.closeRoom(room.code, 'HOST_CLOSED');
        return;
      }
      default:
        return this.err(clientId, 'BAD_MESSAGE');
    }
  }

  /* ------------------------------ 事件与状态 ------------------------------ */

  /**
   * 发布事件：缺省广播给所有在线成员；opts.toPlayerId 指定时只发给该玩家（私密叙事/检定/选项/幕间）。
   * 事件记录保留内部 _to 供重连补发过滤，发送前去除。
   */
  publishEvent(roomCode, event, opts = {}) {
    const room = this.getRoom(roomCode);
    if (!room) return null;
    room.seq += 1;
    const to = opts && opts.toPlayerId ? String(opts.toPlayerId) : null;
    const ev = Object.assign({}, P.clone(event || {}), { seq: room.seq, t: (event && event.t) || this.now() });
    if (ev.type === 'player') ev.type = 'action';
    const stored = Object.assign({}, ev, { _to: to });
    room.events.push(stored);
    if (room.events.length > LIMITS.replay) room.events.splice(0, room.events.length - LIMITS.replay);
    const wire = wireEvent(stored);
    if (to) {
      const m = room.members.find((x) => x.playerId === to);
      if (m && m.online && m.clientId) this.send(m.clientId, { t: 'room:event', seq: ev.seq, ts: ev.t, event: wire });
    } else {
      for (const m of room.members) {
        if (m.online && m.clientId) this.send(m.clientId, { t: 'room:event', seq: ev.seq, ts: ev.t, event: wire });
      }
    }
    return wire;
  }

  setGameState(roomCode, state) {
    const room = this.getRoom(roomCode);
    if (!room) return;
    room.gameState = P.clone(state || {});
    // 全部线结束（或多线房间由上层显式 ended）才切换房间 phase；单线结束不影响其他玩家
    if (room.gameState && (room.gameState.phase === 'ended' || (room.gameState.finished && !room.gameState.lines))) {
      if (room.phase !== 'ended') room.phase = 'ended';
    } else if (room.phase === 'ended' && room.gameState && room.gameState.phase === 'playing') {
      room.phase = 'playing';
    }
    this.broadcastState(room);
  }

  broadcastState(room) {
    if (!room || room.closed) return;
    for (const m of room.members) {
      if (m.online && m.clientId) this.send(m.clientId, { t: 'room:state', state: P.buildSnapshot(room, m.playerId) });
    }
  }

  broadcastPresence(room, joinedPlayerId) {
    if (!room || room.closed) return;
    this.publishEvent(room.code, {
      type: 'presence',
      phase: room.phase,
      members: room.members.map((m) => ({ playerId: m.playerId, name: m.name, isHost: m.isHost, isGM: m.isGM, ready: m.ready, online: m.online, hasCharacter: !!m.character })),
      joinedPlayerId: joinedPlayerId || undefined,
    });
    this.broadcastState(room);
    try { this.onPresence(room); } catch (_) { /* ignore */ }
  }

  /* ------------------------------ 断线与清理 ------------------------------ */

  detach(clientId) {
    const conn = this.conns.get(clientId);
    if (!conn) return;
    this.conns.delete(clientId);
    const room = this.getRoom(conn.roomCode);
    if (!room || room.closed) return;
    if (conn.agent || room.agentClientId === clientId) {
      // 旧连接/旧代际的 detach 一律忽略，避免把已重连的新 agent 顶掉并误报掉线
      if (room.agentClientId !== clientId) return;
      room.agentClientId = null;
      const now = this.now();
      if (!room.agentOfflineAt) room.agentOfflineAt = now;
      this._clearAgentNotice(room);
      // 宽限去抖：2.5 秒内重连不广播任何离线/上线噪声；仍离线才提示一次并启动最终散房计时
      const noticeMs = this.agentGraceNoticeMs;
      room.agentNoticeTimer = setTimeout(() => {
        room.agentNoticeTimer = null;
        if (room.closed || room.agentClientId) return;
        if (!room.agentOfflineAnnounced) {
          room.agentOfflineAnnounced = true;
          this.publishEvent(room.code, { type: 'system', text: '房主暂时离线，正在等待重新连接…' });
          try { this.onAgentGone(room, room.agentOfflineAt || now); } catch (_) { /* ignore */ }
        }
      }, noticeMs);
      if (room.agentNoticeTimer && typeof room.agentNoticeTimer.unref === 'function') room.agentNoticeTimer.unref();
      return;
    }
    const member = room.members.find((m) => m.clientId === clientId);
    if (member) {
      member.online = false;
      member.clientId = null;
      member.lastOnlineAt = this.now();
      this.broadcastPresence(room);
    }
  }

  disconnect(clientId) {
    this.detach(clientId);
  }

  /** 周期清理：超过 30 分钟未回来的离线成员移除；中继空房超时回收 */
  sweep(now = this.now()) {
    for (const [code, room] of [...this.rooms.entries()]) {
      if (room.closed) { this.rooms.delete(code); continue; }
      for (let i = room.members.length - 1; i >= 0; i -= 1) {
        const m = room.members[i];
        if (!m.online && room.phase !== 'lobby' && now - (m.lastOnlineAt || room.startedAt || room.createdAt) > LIMITS.offlineDropMs) {
          room.members.splice(i, 1);
        }
      }
      if (!room.members.length && room.agentClientId == null && now - (room.agentOfflineAt || room.createdAt) > 10 * 60 * 1000) {
        this.closeRoom(code, 'EMPTY_TIMEOUT');
        continue;
      }
      // 兜底：中继房主已离线超过最终宽限仍未散房（上层定时器异常时）
      if (this.relay && room.agentClientId == null && room.agentOfflineAt && now - room.agentOfflineAt > LIMITS.graceMs + 1000) {
        this.closeRoom(code, 'HOST_LEFT');
      }
    }
  }
}

module.exports = { RoomHub, publicScenario };
