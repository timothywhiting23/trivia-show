/**
 * Minimal RFC 6455 WebSocket server for node:http — no npm dependencies.
 *
 * Only what this app needs: text frames, fragmentation, ping/pong, close.
 * Server->client frames are unmasked, client->server frames are unmasked in place.
 */
import crypto from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 256 * 1024;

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

function parseFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const b0 = buf[offset];
    const b1 = buf[offset + 1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let p = offset + 2;
    if (len === 126) {
      if (p + 2 > buf.length) break;
      len = buf.readUInt16BE(p);
      p += 2;
    } else if (len === 127) {
      if (p + 8 > buf.length) break;
      const big = buf.readBigUInt64BE(p);
      if (big > BigInt(MAX_MESSAGE)) throw new Error('frame too large');
      len = Number(big);
      p += 8;
    }
    let mask = null;
    if (masked) {
      if (p + 4 > buf.length) break;
      mask = buf.subarray(p, p + 4);
      p += 4;
    }
    if (p + len > buf.length) break;
    const payload = Buffer.from(buf.subarray(p, p + len));
    if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    frames.push({ fin, opcode, payload });
    offset = p + len;
  }
  return { frames, rest: buf.subarray(offset) };
}

export class WSConnection {
  constructor(socket, req) {
    this.socket = socket;
    this.req = req;
    this.alive = true;
    this.closed = false;
    this.data = {};        // app-level attachment (playerId etc.)
    this.fragOpcode = 0;
    this.fragParts = [];
    this.fragLen = 0;
    this.onMessage = null;
    this.onClose = null;
    this.buf = Buffer.alloc(0);

    socket.on('data', (chunk) => this.#onData(chunk));
    socket.on('error', () => this.terminate());
    socket.on('close', () => this.#finish());
    socket.setTimeout(0);
    socket.setNoDelay(true);
  }

  #onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    let parsed;
    try {
      parsed = parseFrames(this.buf);
    } catch {
      return this.terminate();
    }
    this.buf = parsed.rest;
    for (const f of parsed.frames) this.#onFrame(f);
  }

  #onFrame({ fin, opcode, payload }) {
    if (opcode === 0x8) return this.terminate();
    if (opcode === 0x9) return this.#send(0xa, payload); // ping -> pong
    if (opcode === 0xa) { this.alive = true; return; }   // pong
    if (opcode === 0x0) {
      this.fragParts.push(payload);
      this.fragLen += payload.length;
      if (this.fragLen > MAX_MESSAGE) return this.terminate();
      if (fin) {
        const full = Buffer.concat(this.fragParts).toString('utf8');
        this.fragParts = [];
        this.fragLen = 0;
        this.#deliver(full);
      }
      return;
    }
    if (opcode === 0x1 || opcode === 0x2) {
      if (!fin) {
        this.fragParts = [payload];
        this.fragLen = payload.length;
        return;
      }
      this.#deliver(payload.toString('utf8'));
    }
  }

  #deliver(text) {
    if (!this.onMessage) return;
    try {
      this.onMessage(text, this);
    } catch (err) {
      console.error('[ws] handler error:', err?.message);
    }
  }

  #send(opcode, payload) {
    if (this.closed || this.socket.destroyed) return;
    try { this.socket.write(encodeFrame(opcode, payload)); } catch { this.terminate(); }
  }

  sendJSON(obj) {
    this.#send(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
  }

  ping() {
    this.#send(0x9, Buffer.alloc(0));
  }

  #finish() {
    if (this.closed) return;
    this.closed = true;
    if (this.onClose) {
      try { this.onClose(this); } catch (err) { console.error('[ws] close handler:', err?.message); }
    }
  }

  terminate() {
    if (this.closed) return;
    try { this.socket.destroy(); } catch { /* ignore */ }
    this.#finish();
  }
}

/**
 * Attach a WebSocket endpoint to an existing http.Server.
 * `onConnection(conn)` is called for each accepted upgrade.
 */
export function attachWebSocket(server, { onConnection, path = '/ws' }) {
  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== path) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      return socket.destroy();
    }
    const key = req.headers['sec-websocket-key'];
    if (!key || req.headers.upgrade?.toLowerCase() !== 'websocket') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      return socket.destroy();
    }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    const conn = new WSConnection(socket, req);
    onConnection(conn);
  });
}
