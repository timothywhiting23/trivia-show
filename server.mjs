#!/usr/bin/env node
/**
 * Trivia Game — HTTP + WebSocket server (no npm dependencies).
 *
 *   node server.mjs          # reads PORT / TRIVIA_PORT, TRIVIA_DATA_DIR, TRIVIA_ROUND_SECONDS
 *
 * HTTP:
 *   GET  /                game (mobile-first single page)
 *   GET  /stats           statistics page (separate from gameplay)
 *   GET  /api/state       current state for one viewer
 *   GET  /api/stats       leaderboard / history / awards
 *   POST /api/join        { playerId, name }
 *   POST /api/host        claim host { playerId }
 *   POST /api/host/release, /api/host/start, /api/cancel-round
 *   POST /api/guess       { playerId, value }
 *   POST /api/answer      { playerId, value }
 *   POST /api/question    { playerId, text }
 *   POST /api/next-round  { playerId }
 *   POST /api/handoff     { playerId, targetId }
 * WS:   /ws               server -> client: {type:'state', state}  (actions go over HTTP)
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './lib/db.mjs';
import { Game, DEFAULT_ROUND_SECONDS } from './lib/game.mjs';
import { computeStats } from './lib/stats.mjs';
import { attachWebSocket } from './lib/ws.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');

const PORT = Number(process.env.TRIVIA_PORT || process.env.PORT || 8970);
const DATA_DIR = process.env.TRIVIA_DATA_DIR || path.join(__dirname, 'data');
const ROUND_SECONDS = Number(process.env.TRIVIA_ROUND_SECONDS || DEFAULT_ROUND_SECONDS);
const DB_PATH = process.env.TRIVIA_DB || path.join(DATA_DIR, 'trivia.db');

const store = new Store(DB_PATH);
const startedAt = Date.now();

let broadcastQueued = false;
const sockets = new Set();

const game = new Game({
  store,
  roundSeconds: ROUND_SECONDS,
  onChange: () => queueBroadcast(),
  log: (msg) => console.log(`[game] ${msg}`),
});

function queueBroadcast() {
  if (broadcastQueued) return;
  broadcastQueued = true;
  setImmediate(() => {
    broadcastQueued = false;
    for (const conn of sockets) {
      if (conn.closed) continue;
      try {
        conn.sendJSON({ type: 'state', state: game.snapshot(conn.data.playerId) });
      } catch { /* socket went away */ }
    }
  });
}

/* ---------------------------------------------------------------------- helpers */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function sendJSON(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(data),
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        reject(Object.assign(new Error('invalid JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  if (rel.includes('..')) return sendJSON(res, 400, { ok: false, error: 'bad path' });
  const candidates = [rel];
  if (!path.extname(rel)) candidates.push(`${rel}.html`);
  for (const candidate of candidates) {
    const full = path.join(PUBLIC_DIR, candidate);
    if (!full.startsWith(PUBLIC_DIR)) break;
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile()) continue;
      res.writeHead(200, {
        'content-type': MIME[path.extname(full).toLowerCase()] || 'application/octet-stream',
        'cache-control': 'no-store',
        'content-length': stat.size,
        'x-content-type-options': 'nosniff',
      });
      fs.createReadStream(full).pipe(res);
      return true;
    } catch { /* try next */ }
  }
  return false;
}

function fail(res, status, code, error) {
  sendJSON(res, status, { ok: false, code, error });
}

const ACTIONS = {
  '/api/join': async (body) => game.join(body.playerId, body.name),
  '/api/host': async (body) => game.claimHost(body.playerId),
  '/api/host/release': async (body) => game.releaseHost(body.playerId),
  '/api/host/start': async (body) => game.startRound(body.playerId, { seconds: body.seconds }),
  '/api/host/claim': async (body) => game.claimHost(body.playerId),
  '/api/cancel-round': async (body) => game.cancelRound(body.playerId),
  '/api/guess': async (body) => game.submitGuess(body.playerId, body.value),
  '/api/answer': async (body) => game.submitAnswer(body.playerId, body.value),
  '/api/question': async (body) => game.setQuestion(body.playerId, body.text),
  '/api/next-round': async (body) => game.nextRound(body.playerId),
  '/api/handoff': async (body) => game.handoff(body.playerId, body.targetId),
};

const CODE_STATUS = {
  not_joined: 403,
  not_host: 409,
  host_active: 409,
  round_active: 409,
  wrong_phase: 409,
  name_taken: 409,
  closed: 409,
  late: 409,
  bad_name: 400,
  bad_id: 400,
  bad_number: 400,
  no_player: 404,
};

/* ------------------------------------------------------------------------ server */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = decodeURIComponent(url.pathname);

  res.setHeader('access-control-allow-origin', '*');

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-allow-headers': 'content-type' });
    return res.end();
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    return sendJSON(res, 200, { ok: true, state: game.snapshot(url.searchParams.get('playerId')) });
  }

  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJSON(res, 200, {
      ok: true,
      phase: game.phase,
      round: game.roundId,
      players: game.players.size,
      sockets: sockets.size,
      rounds: game.completedRounds,
      uptime: Math.round((Date.now() - startedAt) / 1000),
    });
  }

  if (req.method === 'GET' && pathname === '/api/stats') {
    const stats = computeStats(store.rounds(2000));
    stats.live = {
      phase: game.phase,
      hostName: game.hostName(),
      nextHostSuggestion: game.lastRound?.winners?.join(' & ') || null,
      players: game.players.size,
    };
    return sendJSON(res, 200, { ok: true, ...stats });
  }

  if (req.method === 'POST' && ACTIONS[pathname]) {
    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return fail(res, err.status || 400, 'bad_request', err.message);
    }
    let result;
    try {
      result = await ACTIONS[pathname](body);
    } catch (err) {
      console.error(`[api] ${pathname} threw:`, err);
      return fail(res, 500, 'server_error', 'Something went wrong on the server.');
    }
    if (!result.ok) return fail(res, CODE_STATUS[result.code] || 400, result.code || 'error', result.error);
    // include the caller's fresh view so a client with no socket still moves forward
    return sendJSON(res, 200, {
      ok: true,
      ...('value' in result ? { value: result.value } : {}),
      state: game.snapshot(body.playerId || null),
    });
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (serveStatic(req, res, pathname)) return;
    // unknown path: hand the game shell to the browser only for non-API GETs
    if (!pathname.startsWith('/api/')) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      return res.end('Not found');
    }
  }

  return fail(res, 404, 'not_found', 'Unknown endpoint');
});

/* --------------------------------------------------------------------- websocket */

attachWebSocket(server, {
  path: '/ws',
  onConnection(conn) {
    sockets.add(conn);
    conn.sendJSON({
      type: 'hello',
      serverNow: Date.now(),
      state: game.snapshot(null),
    });

    conn.onMessage = (text) => {
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'hello') {
        const playerId = String(msg.playerId || '');
        const result = game.hello(playerId, msg.name);
        if (result.ok) {
          const player = game.players.get(playerId);
          if (player) {
            if (!player.connections) player.connections = new Set();
            player.connections.add(conn);
            conn.data.playerId = playerId;
          }
          conn.sendJSON({ type: 'state', state: game.snapshot(playerId) });
        } else {
          conn.sendJSON({ type: 'error', code: result.code || 'error', error: result.error || 'Could not join.' });
        }
        return;
      }
      if (msg.type === 'ping') {
        conn.sendJSON({ type: 'pong', serverNow: Date.now() });
        return;
      }
      // actions over the socket are supported too (same engine as HTTP)
      if (msg.type === 'action' && typeof msg.action === 'string') {
        const routes = {
          guess: (b) => game.submitGuess(conn.data.playerId, b.value),
          start: () => game.startRound(conn.data.playerId, {}),
          answer: (b) => game.submitAnswer(conn.data.playerId, b.value),
          host: () => game.claimHost(conn.data.playerId),
          next: () => game.nextRound(conn.data.playerId),
          release: () => game.releaseHost(conn.data.playerId),
        };
        const fn = routes[msg.action];
        if (!fn) return;
        const result = fn(msg);
        if (!result.ok) conn.sendJSON({ type: 'action_error', code: result.code, error: result.error });
      }
    };

    conn.onClose = () => {
      sockets.delete(conn);
      const id = conn.data.playerId;
      if (id) {
        const player = game.players.get(id);
        if (player) {
          player.connections?.delete(conn);
          if (!player.connections || player.connections.size === 0) game.offline(id);
        }
      }
    };
  },
});

/* presence bookkeeping: track sockets per player so one tab closing does not
   mark a player offline. hello() marks online; offline() only when the last
   socket for that player goes away (handled in onClose above). */

setInterval(() => {
  for (const conn of sockets) {
    if (conn.closed) { sockets.delete(conn); continue; }
    if (conn.alive === false) { conn.terminate(); sockets.delete(conn); continue; }
    conn.alive = false;
    conn.ping();
  }
}, 25_000).unref();

setInterval(() => game.sweep(), 10 * 60 * 1000).unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`[trivia] listening on 0.0.0.0:${PORT} — round ${game.roundSeconds}s — db ${DB_PATH}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`[trivia] ${sig} — shutting down`);
    server.close(() => { store.close(); process.exit(0); });
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
