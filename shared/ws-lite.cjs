'use strict';
/**
 * 极简 RFC6455 WebSocket 服务端（零依赖，纯 Node）：
 * 只实现中继所需子集：文本帧、分片重组、ping/pong、close、单帧载荷上限（超出以 1009 断开）。
 * 客户端仍使用标准 WebSocket（浏览器 / Electron 渲染层 / ws 库）。
 */
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function acceptKey(key) {
  return crypto.createHash('sha1').update(String(key) + GUID).digest('base64');
}

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

class LiteWebSocket extends EventEmitter {
  constructor(socket, { maxPayload = 16 * 1024 } = {}) {
    super();
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.readyState = 1;
    this.buf = Buffer.alloc(0);
    this.frags = [];
    this.fragSize = 0;
    this.lastPongAt = Date.now();
    this.lastPingAt = 0;
    socket.on('data', (d) => this._onData(d));
    socket.on('close', () => this._closed());
    socket.on('error', () => { try { socket.destroy(); } catch (_) { /* ignore */ } });
    if (typeof socket.setNoDelay === 'function') socket.setNoDelay(true);
    if (typeof socket.setKeepAlive === 'function') socket.setKeepAlive(true, 15000);
    if (typeof socket.setTimeout === 'function') socket.setTimeout(0);
  }

  send(data) {
    if (this.readyState !== 1) return false;
    this.lastPongAt = Date.now();
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    try { this.socket.write(encodeFrame(0x1, payload)); return true; } catch (_) { return false; }
  }

  ping() {
    if (this.readyState === 1) { this.lastPingAt = Date.now(); try { this.socket.write(encodeFrame(0x9, Buffer.alloc(0))); } catch (_) { /* ignore */ } }
  }

  pong() {
    if (this.readyState === 1) { try { this.socket.write(encodeFrame(0xA, Buffer.alloc(0))); } catch (_) { /* ignore */ } }
  }

  close(code = 1000, reason = '') {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    try {
      const rb = Buffer.from(String(reason).slice(0, 100), 'utf8');
      const b = Buffer.alloc(2 + rb.length);
      b.writeUInt16BE(code, 0);
      rb.copy(b, 2);
      this.socket.write(encodeFrame(0x8, b));
      this.socket.end();
    } catch (_) { /* ignore */ }
    this._closed();
  }

  terminate() {
    this.readyState = 2;
    try { this.socket.destroy(); } catch (_) { /* ignore */ }
    this._closed();
  }

  _closed() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit('close');
  }
}

LiteWebSocket.prototype._onData = function onData(chunk) {
  if (this.readyState === 3) return;
  this.lastPongAt = Date.now();
  this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
  while (this.buf.length >= 2) {
    const b0 = this.buf[0];
    const b1 = this.buf[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let off = 2;
    if (len === 126) {
      if (this.buf.length < 4) return;
      len = this.buf.readUInt16BE(2);
      off = 4;
    } else if (len === 127) {
      if (this.buf.length < 10) return;
      len = Number(this.buf.readBigUInt64BE(2));
      off = 10;
    }
    if (!masked) { this.close(1002, 'unmasked'); return; }
    if (len > this.maxPayload) { this.close(1009, 'too large'); return; }
    if (this.buf.length < off + 4 + len) return;
    const mask = this.buf.subarray(off, off + 4);
    off += 4;
    const payload = Buffer.from(this.buf.subarray(off, off + len));
    for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
    this.buf = this.buf.subarray(off + len);

    if (opcode === 0x8) {
      try { this.socket.write(encodeFrame(0x8, payload.subarray(0, 2))); } catch (_) { /* ignore */ }
      try { this.socket.end(); } catch (_) { /* ignore */ }
      this._closed();
      return;
    }
    if (opcode === 0x9) {
      this.lastPongAt = Date.now();
      try { this.socket.write(encodeFrame(0xA, payload)); } catch (_) { /* ignore */ }
      continue;
    }
    if (opcode === 0xA) {
      this.lastPongAt = Date.now();
      this.emit('pong');
      continue;
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (fin) {
        this.emit('message', payload.toString('utf8'));
      } else {
        this.frags = [payload];
        this.fragSize = payload.length;
      }
      continue;
    }
    if (opcode === 0x0) {
      this.fragSize += payload.length;
      if (this.fragSize > this.maxPayload) { this.close(1009, 'too large'); return; }
      this.frags.push(payload);
      if (fin) {
        const full = Buffer.concat(this.frags);
        this.frags = [];
        this.fragSize = 0;
        this.emit('message', full.toString('utf8'));
      }
    }
  }
};

class LiteWebSocketServer extends EventEmitter {
  constructor({ server, maxPayload, heartbeatMs = 15000, deadMs = 45000 } = {}) {
    super();
    this.maxPayload = maxPayload || 16 * 1024;
    this.clients = new Set();
    this.heartbeatMs = heartbeatMs;
    this.deadMs = deadMs;
    if (server) {
      server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));
      if (typeof server.on === 'function' && typeof server.address === 'function') {
        // 连接建立后由 connection 事件的 ws 接入心跳
      }
    }
    this._hb = setInterval(() => this._heartbeat(), Math.max(20, Math.min(heartbeatMs, 5000)));
    if (this._hb && typeof this._hb.unref === 'function') this._hb.unref();
  }

  _heartbeat() {
    const now = Date.now();
    for (const ws of [...this.clients]) {
      if (ws.readyState !== 1) { this.clients.delete(ws); continue; }
      if (now - (ws.lastPongAt || now) > this.deadMs) {
        try { ws.terminate(); } catch (_) { /* ignore */ }
        continue;
      }
      if (now - (ws.lastPingAt || 0) >= this.heartbeatMs) ws.ping();
    }
  }

  handleUpgrade(req, socket, head) {
    const key = req.headers['sec-websocket-key'];
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    if (!key || upgrade !== 'websocket') { try { socket.destroy(); } catch (_) { /* ignore */ } return; }
    try {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + 'Sec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n'
      );
    } catch (_) { try { socket.destroy(); } catch (__) { /* ignore */ } return; }
    const ws = new LiteWebSocket(socket, { maxPayload: this.maxPayload });
    this.clients.add(ws);
    ws.on('close', () => this.clients.delete(ws));
    this.emit('connection', ws, req);
    if (head && head.length) ws._onData(head);
  }

  close(cb) {
    if (this._hb) { clearInterval(this._hb); this._hb = null; }
    for (const c of [...this.clients]) { try { c.terminate(); } catch (_) { /* ignore */ } }
    if (typeof cb === 'function') cb();
  }
}

module.exports = { LiteWebSocketServer, LiteWebSocket, encodeFrame, acceptKey };
