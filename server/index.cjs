'use strict';
/**
 * CoCraft 中继服务器（可选部署）：
 * 只做「房间码分配 + 成员管理 + 消息路由 + 事件序号广播」，不跑 GM、不存 API Key。
 * 复用 ../shared/room-hub.cjs 与 ../shared/protocol.cjs。
 * 启动：node index.cjs   （或 docker compose up -d）
 */
const http = require('node:http');
const { LiteWebSocketServer } = require('../shared/ws-lite.cjs');
const { RoomHub } = require('../shared/room-hub.cjs');
const P = require('../shared/protocol.cjs');

const PORT = Number(process.env.PORT || 8799);
const clients = new Map(); // clientId -> ws
const agentTimers = new Map();

function sendTo(clientId, msg) {
  const ws = clients.get(clientId);
  if (ws && ws.readyState === 1) {
    try { ws.send(JSON.stringify(msg)); } catch (_) { /* ignore */ }
  }
}

const hub = new RoomHub({
  relay: true,
  send: (clientId, msg) => sendTo(clientId, msg),
  onGameIntent: (roomCode, clientId, playerId, msg) => {
    const room = hub.getRoom(roomCode);
    if (!room || !room.agentClientId) {
      const member = room && room.members.find((m) => m.playerId === playerId);
      if (member && member.clientId) hub.send(member.clientId, { t: 'room:error', code: 'HOST_UNREACHABLE', message: P.errText('HOST_UNREACHABLE') });
      return;
    }
    sendTo(room.agentClientId, { t: 'host:intent', roomCode, playerId, msg, members: hub.getMembers(roomCode), phase: room.phase });
  },
  onRoomClosed: (room) => {
    const t = agentTimers.get(room.code);
    if (t) { clearTimeout(t); agentTimers.delete(room.code); }
  },
  agentGraceNoticeMs: Number(process.env.COCRAFT_AGENT_NOTICE_MS || P.LIMITS.agentGraceNoticeMs),
  onPresence: (room) => {
    if (room.agentClientId) {
      sendTo(room.agentClientId, { t: 'host:presence', roomCode: room.code, phase: room.phase, members: hub.getMembers(room.code) });
    }
  },
  onAgentGone: (room, offlineAt) => {
    // 房主掉线：从真正离线起算 60 秒等待同一 hostToken 重连，否则解散（重复调用不重置/不叠加）
    const old = agentTimers.get(room.code);
    if (old) { clearTimeout(old); agentTimers.delete(room.code); }
    const since = Math.max(0, Date.now() - (offlineAt || Date.now()));
    const remaining = Math.max(0, P.LIMITS.graceMs - since);
    const timer = setTimeout(() => {
      agentTimers.delete(room.code);
      const r = hub.getRoom(room.code);
      if (r && !r.closed && !r.agentClientId && r.agentOfflineAt && Date.now() - r.agentOfflineAt >= P.LIMITS.graceMs - 1000) {
        hub.publishEvent(r.code, { type: 'system', text: '房主离线超时，房间已解散。' });
        hub.closeRoom(r.code, 'HOST_LEFT');
      }
    }, remaining);
    if (timer.unref) timer.unref();
    agentTimers.set(room.code, timer);
  },
});

const server = http.createServer((req, res) => {
  const pathname = String(req.url || '/').split('?')[0];
  if (pathname === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
    res.end(JSON.stringify({ ok: true, rooms: hub.rooms.size, uptime: Math.round(process.uptime()) }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end(
    'CoCraft 中继服务器\n\n'
    + '在 CoCraft 客户端的「设置 → 中继服务器地址」填写 ws://<本机地址>:' + PORT + '（或反代后的 wss:// 地址），\n'
    + '房主创建房间时选择「中继服务器」，其他玩家在「联机 → 加入房间」填写同一地址 + 6 位房间码。\n'
    + '健康检查：GET /healthz\n'
  );
});

const wss = new LiteWebSocketServer({ server, maxPayload: P.LIMITS.msgBytes });

wss.on('connection', (ws, req) => {
  const clientId = P.genId('c', 5);
  clients.set(clientId, ws);
  const ip = (req && req.socket && req.socket.remoteAddress) || 'local';

  ws.on('message', (data) => {
    let msg;
    try { msg = JSON.parse(String(data)); } catch (_) {
      sendTo(clientId, { t: 'room:error', code: 'BAD_MESSAGE', message: P.errText('BAD_MESSAGE') });
      return;
    }
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;

    if (msg.t === 'relay:hostCreate') {
      if (typeof msg.hostToken !== 'string' || msg.hostToken.length < 16) {
        sendTo(clientId, { t: 'room:error', code: 'BAD_MESSAGE', message: '缺少有效的房主令牌' });
        return;
      }
      const room = hub.createRoom({ hostToken: msg.hostToken, mode: msg.mode, scenario: msg.scenario, options: msg.options, relay: true });
      hub.attachHostAgent(room.code, clientId);
      sendTo(clientId, { t: 'relay:hostCreated', roomCode: room.code, capabilities: { directedEvents: true, hostResume: true, heartbeat: true, version: '0.5.0' } });
      return;
    }
    if (msg.t === 'relay:hostResume') {
      const room = hub.getRoom(msg.roomCode);
      if (!room || room.hostToken !== msg.hostToken) {
        sendTo(clientId, { t: 'room:error', code: 'ROOM_NOT_FOUND', message: P.errText('ROOM_NOT_FOUND') });
        return;
      }
      const t = agentTimers.get(room.code);
      if (t) { clearTimeout(t); agentTimers.delete(room.code); }
      hub.attachHostAgent(room.code, clientId);
      sendTo(clientId, { t: 'relay:hostResumed', roomCode: room.code });
      return;
    }
    if (msg.t === 'host:ping') {
      const room = hub.getRoom(msg.roomCode);
      if (room && room.agentClientId === clientId) sendTo(clientId, { t: 'host:pong', t0: msg.t0 || 0 });
      return;
    }
    if (msg.t === 'host:event' || msg.t === 'host:state' || msg.t === 'host:error' || msg.t === 'host:close') {
      const room = hub.getRoom(msg.roomCode);
      if (!room || room.agentClientId !== clientId) return;
      if (msg.t === 'host:event') hub.publishEvent(room.code, msg.event || {}, msg.to ? { toPlayerId: String(msg.to) } : {});
      else if (msg.t === 'host:state') hub.setGameState(room.code, msg.state || {});
      else if (msg.t === 'host:error') {
        const member = room.members.find((m) => m.playerId === msg.playerId);
        if (member && member.clientId) hub.send(member.clientId, { t: 'room:error', code: msg.code || 'BAD_STATE', message: msg.message || '操作失败' });
      } else if (msg.t === 'host:close') hub.closeRoom(room.code, 'HOST_CLOSED');
      return;
    }
    hub.handleClient(clientId, msg, { ip });
  });

  ws.on('close', () => {
    clients.delete(clientId);
    try { hub.disconnect(clientId); } catch (_) { /* ignore */ }
  });
  ws.on('error', () => { /* ignore */ });
});

const sweepTimer = setInterval(() => hub.sweep(), 15000);
if (sweepTimer.unref) sweepTimer.unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[relay] CoCraft relay listening on :${PORT}`);
});
