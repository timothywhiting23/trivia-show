#!/usr/bin/env node
/**
 * Test gate for Trivia Game.
 *
 *   node scripts/verify.mjs
 *
 * Unit tests drive the engine with a fake clock. Integration tests spawn the real
 * server on a throwaway port + database, drive it over HTTP and WebSocket, and
 * restart it once to prove history survives. No test touches production data.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { Game, PHASE, parseNumber, rankGuesses, cleanName } from '../lib/game.mjs';
import { Store } from '../lib/db.mjs';
import { computeStats } from '../lib/stats.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.VERIFY_PORT || 8971);
const BASE = `http://127.0.0.1:${PORT}`;

let passed = 0;
const failures = [];

async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failures.push({ name, err });
    console.log(`  FAIL ${name}`);
    console.log(`       ${err.message.split('\n')[0]}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'trivia-verify-'));

/* -------------------------------------------------------------------- unit tests */

function unitGame() {
  const store = new Store(path.join(tmpDir, `unit-${Math.random().toString(36).slice(2)}.db`));
  const clock = { t: 1_700_000_000_000 };
  const game = new Game({ store, now: () => clock.t, roundSeconds: 25 });
  return { store, clock, game };
}

async function unitTests() {
  console.log('\nunit: ranking + validation');

  await check('ranks by absolute distance with no penalty for going over', () => {
    const { ranked, winners } = rankGuesses(
      [
        { playerId: 'a', name: 'Over', value: 130 },
        { playerId: 'b', name: 'Under', value: 80 },
        { playerId: 'c', name: 'Near', value: 104 },
      ],
      100,
    );
    assert.deepEqual(ranked.map((r) => r.name), ['Near', 'Under', 'Over']);
    assert.deepEqual(ranked.map((r) => r.distance), [4, 20, 30]);
    assert.deepEqual(winners.map((w) => w.name), ['Near']);
  });

  await check('equal distances are co-winners and share a rank', () => {
    const { ranked, winners, tie } = rankGuesses(
      [
        { playerId: 'a', name: 'Alpha', value: 90 },
        { playerId: 'b', name: 'Bravo', value: 110 },
        { playerId: 'c', name: 'Charlie', value: 140 },
      ],
      100,
    );
    assert.equal(tie, true);
    assert.deepEqual(winners.map((w) => w.name).sort(), ['Alpha', 'Bravo']);
    assert.deepEqual(ranked.map((r) => r.rank), [1, 1, 3], 'shared rank then skip');
  });

  await check('negatives, decimals and exact hits rank correctly', () => {
    const { ranked, winners } = rankGuesses(
      [
        { playerId: 'a', name: 'Neg', value: -8.5 },
        { playerId: 'b', name: 'Zero', value: 0 },
        { playerId: 'c', name: 'Exact', value: 4.25 },
      ],
      4.25,
    );
    assert.equal(winners[0].name, 'Exact');
    assert.equal(ranked[0].distance, 0);
    assert.equal(ranked[1].distance, 4.25);
    assert.equal(ranked[2].distance, 12.75);
  });

  await check('numeric parsing accepts +/-/decimals and rejects junk', () => {
    assert.deepEqual(parseNumber('-12.5'), { ok: true, value: -12.5 });
    assert.deepEqual(parseNumber('1,250'), { ok: true, value: 1250 });
    assert.deepEqual(parseNumber('.5'), { ok: true, value: 0.5 });
    assert.equal(parseNumber('abc').ok, false);
    assert.equal(parseNumber('').ok, false);
    assert.equal(parseNumber('1e5').ok, false);
    assert.equal(parseNumber('--5').ok, false);
    assert.equal(cleanName('  <b>Tim</b>  '), 'bTim/b');
  });

  console.log('\nunit: game state machine');

  await check('lobby is open before a host arrives and anyone can claim host', () => {
    const { game } = unitGame();
    assert.equal(game.phase, PHASE.LOBBY);
    assert.equal(game.hostId, null);
    assert.equal(game.join('playerA1', 'Alice').ok, true);
    assert.equal(game.join('playerB1', 'Bob').ok, true);
    assert.equal(game.claimHost('playerB1').ok, true);
    assert.equal(game.hostId, 'playerB1');
    assert.equal(game.claimHost('playerA1').ok, false, 'second host is blocked');
    assert.equal(game.claimHost('playerA1').code, 'host_active');
  });

  await check('duplicate display names are refused while the other player is here', () => {
    const { game } = unitGame();
    game.join('playerA1', 'Alice');
    const dup = game.join('playerB1', 'alice');
    assert.equal(dup.ok, false);
    assert.equal(dup.code, 'name_taken');
    game.offline('playerA1');
    assert.equal(game.join('playerB1', 'Alice').ok, true, 'stale name is released');
  });

  await check('only the host starts a round, and the host cannot guess', () => {
    const { game } = unitGame();
    game.join('playerA1', 'Alice');
    game.join('playerB1', 'Bob');
    game.claimHost('playerA1');
    assert.equal(game.startRound('playerB1').ok, false);
    assert.equal(game.startRound('playerA1').ok, true);
    assert.equal(game.phase, PHASE.COUNTDOWN);
    const hostGuess = game.submitGuess('playerA1', 42);
    assert.equal(hostGuess.ok, false);
    assert.equal(hostGuess.code, 'host_cannot_guess');
    assert.equal(game.startRound('playerA1').code, 'round_active');
  });

  await check('guesses before the deadline can be revised', () => {
    const { game, clock } = unitGame();
    game.join('playerP', 'Pat');
    game.join('playerH', 'Host');
    game.claimHost('playerH');
    game.startRound('playerH');
    assert.equal(game.submitGuess('playerP', 10).ok, true);
    clock.t += 5000;
    assert.equal(game.submitGuess('playerP', -3.5).ok, true);
    const snap = game.snapshot('playerP');
    assert.equal(snap.me.guess, -3.5);
    assert.equal(snap.submittedCount, 1);
  });

  await check('a guess after the deadline is rejected and locks the round', () => {
    const { game, clock } = unitGame();
    game.join('playerP', 'Pat');
    game.join('playerH', 'Host');
    game.claimHost('playerH');
    game.startRound('playerH');
    clock.t += 25001;
    const late = game.submitGuess('playerP', 10);
    assert.equal(late.ok, false);
    assert.equal(late.code, 'late');
    assert.equal(game.phase, PHASE.LOCKED);
  });

  await check('the answer needs a locked round, and only the host can give it', () => {
    const { game, clock } = unitGame();
    game.join('playerP', 'Pat');
    game.join('playerH', 'Host');
    game.claimHost('playerH');
    game.startRound('playerH');
    assert.equal(game.submitAnswer('playerH', 5).code, 'wrong_phase');
    clock.t += 26000;
    game.submitGuess('playerP', -1); // late: triggers the lock
    assert.equal(game.phase, PHASE.LOCKED);
    assert.equal(game.submitAnswer('playerP', 5).code, 'not_host');
    assert.equal(game.submitAnswer('playerH', 'nope').code, 'bad_number');
    assert.equal(game.submitAnswer('playerH', 5).ok, true);
    assert.equal(game.phase, PHASE.REVEAL);
  });

  await check('a reveal does not auto-start another round', () => {
    const { game, clock } = unitGame();
    game.join('playerP', 'Pat');
    game.join('playerH', 'Host');
    game.claimHost('playerH');
    game.startRound('playerH');
    game.submitGuess('playerP', 7);
    clock.t += 26000;
    game.submitGuess('playerP', 7);
    game.submitAnswer('playerH', 7);
    assert.equal(game.phase, PHASE.REVEAL);
    assert.equal(game.roundId, 1);
    clock.t += 60_000;
    assert.equal(game.phase, PHASE.REVEAL, 'still showing the reveal after a minute');
    assert.equal(game.nextRound('playerH').ok, true);
    assert.equal(game.phase, PHASE.LOBBY);
  });

  await check('snapshots hide everyone else\'s guess', () => {
    const { game } = unitGame();
    game.join('playerA1', 'Alice');
    game.join('playerB1', 'Bob');
    game.claimHost('playerC1', 'Nobody');
    game.join('playerC1', 'Carol');
    game.claimHost('playerC1');
    game.startRound('playerC1');
    game.submitGuess('playerA1', 123.5);
    const bView = game.snapshot('playerB1');
    const serialized = JSON.stringify(bView);
    assert.ok(!serialized.includes('123.5'), 'other player\'s value never leaves the server');
    assert.equal(bView.me.guess, null);
    assert.equal(bView.submittedCount, 1);
    const aView = game.snapshot('playerA1');
    assert.equal(aView.me.guess, 123.5);
  });

  await check('host can pass the badge to the winner, and the old host loses control', () => {
    const { game } = unitGame();
    game.join('playerA1', 'Alice');
    game.join('playerB1', 'Bob');
    game.claimHost('playerA1');
    assert.equal(game.handoff('playerA1', 'playerB1').ok, true);
    assert.equal(game.hostId, 'playerB1');
    assert.equal(game.startRound('playerA1').code, 'not_host');
  });

  await check('completed rounds are stored with full rankings', () => {
    const { game, clock, store } = unitGame();
    game.join('playerP', 'Pat');
    game.join('playerQ', 'Quinn');
    game.join('playerH', 'Host');
    game.claimHost('playerH');
    game.startRound('playerH');
    game.submitGuess('playerP', 120);
    game.submitGuess('playerQ', 85);
    clock.t += 26000;
    game.submitGuess('playerP', 120);
    game.submitAnswer('playerH', 100);
    const rounds = store.rounds(10);
    assert.equal(rounds.length, 1);
    assert.equal(rounds[0].answer, 100);
    assert.equal(rounds[0].hostName, 'Host');
    assert.deepEqual(rounds[0].rankings.map((r) => r.name), ['Quinn', 'Pat']);
    assert.deepEqual(rounds[0].winners.map((w) => w.name), ['Quinn']);
  });

  console.log('\nunit: statistics');
  await check('leaderboard, streaks and awards derive from stored rounds', () => {
    const mk = (id, playedAt, hostName, answer, entries) => {
      const ranked = entries.map((e, i) => ({ rank: i + 1, ...e }));
      const best = Math.min(...entries.map((e) => Math.abs(e.guess - answer)));
      return {
        id, playedAt, hostName, answer, question: '', participants: entries.length,
        rankings: ranked,
        winners: entries.filter((e) => Math.abs(e.guess - answer) === best).map((e) => ({ name: e.name, guess: e.guess })),
      };
    };
    const rounds = [
      mk(1, '2026-01-06T19:00:00Z', 'Tim', 100, [
        { name: 'Ann', guess: 99, distance: 1 }, { name: 'Ben', guess: 500, distance: 400 },
      ]),
      mk(2, '2026-01-13T19:00:00Z', 'Ann', 50, [
        { name: 'Ann', guess: 90, distance: 40 }, { name: 'Ben', guess: 50, distance: 0 },
      ]),
      mk(3, '2026-01-20T19:00:00Z', 'Ben', 10, [
        { name: 'Ann', guess: 11, distance: 1 }, { name: 'Ben', guess: 12, distance: 2 },
      ]),
      mk(4, '2026-01-27T19:00:00Z', 'Ann', 7, [
        { name: 'Ann', guess: 7, distance: 0 }, { name: 'Ben', guess: 20, distance: 13 },
      ]),
    ];
    const stats = computeStats(rounds);
    const ann = stats.leaderboard.find((p) => p.name === 'Ann');
    const ben = stats.leaderboard.find((p) => p.name === 'Ben');
    assert.equal(ann.wins, 3);
    assert.equal(ann.games, 4);
    assert.equal(ann.winPct, 75);
    assert.equal(ann.currentStreak, 2, 'won the last two rounds');
    assert.equal(ann.bestStreak, 2);
    assert.equal(ben.wins, 1);
    assert.equal(ben.exacts, 1);
    assert.equal(stats.leaderboard[0].name, 'Ann', 'sorted by wins');
    assert.equal(stats.awards.biggestMiss.name, 'Ben');
    assert.equal(stats.awards.biggestMiss.distance, 400);
    assert.equal(stats.awards.exactGuesses.length, 2);
    assert.equal(stats.awards.longestStreak.name, 'Ann');
    assert.equal(stats.awards.mostHosted.name, 'Ann');
    assert.equal(stats.history[0].id, 4, 'newest first');
    assert.equal(stats.totals.rounds, 4);
  });
}

/* ------------------------------------------------------------ integration helpers */

let child = null;

function startServer() {
  const env = {
    ...process.env,
    TRIVIA_PORT: String(PORT),
    TRIVIA_DATA_DIR: path.join(tmpDir, 'data'),
    TRIVIA_ROUND_SECONDS: '3',
  };
  child = spawn(process.execPath, ['server.mjs'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', (d) => { if (process.env.VERBOSE) process.stdout.write(`  [srv] ${d}`); });
  child.stderr.on('data', (d) => process.stdout.write(`  [srv:err] ${d}`));
  return waitForHealth();
}

async function stopServer() {
  if (!child) return;
  const dying = child;
  child = null;
  await new Promise((resolve) => {
    dying.once('exit', resolve);
    dying.kill('SIGTERM');
    setTimeout(resolve, 3000);
  });
  await sleep(200);
}

async function waitForHealth(timeout = 8000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/api/health`);
      if (res.ok) return true;
    } catch { /* not up yet */ }
    await sleep(100);
  }
  throw new Error(`server did not become healthy on ${BASE}`);
}

async function post(pathname, body) {
  const res = await fetch(`${BASE}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function state(playerId) {
  const res = await fetch(`${BASE}/api/state?playerId=${encodeURIComponent(playerId || '')}`);
  return (await res.json()).state;
}

function openSocket(playerId, name) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    const messages = [];
    const waiters = [];
    const api = {
      ws,
      messages,
      send: (obj) => ws.send(JSON.stringify(obj)),
      close: () => ws.close(),
      /**
       * Wait for a message. By default only messages that arrive AFTER the call
       * are considered, so a second round never matches a stale frame from the
       * first. Pass from = 0 to also look at history.
       */
      waitFor(predicate, timeout = 5000, label = 'message', from = messages.length) {
        const existing = messages.slice(from).find(predicate);
        if (existing) return Promise.resolve(existing);
        return new Promise((res, rej) => {
          const timer = setTimeout(() => rej(new Error(`timed out waiting for ${label}`)), timeout);
          waiters.push({ predicate, res, timer });
        });
      },
    };
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'hello', playerId, name }));
      resolve(api);
    });
    ws.addEventListener('error', reject);
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      messages.push(msg);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].predicate(msg)) {
          clearTimeout(waiters[i].timer);
          waiters[i].res(msg);
          waiters.splice(i, 1);
        }
      }
    });
  });
}

/* ---------------------------------------------------------------- integration tests */

async function integrationTests() {
  console.log('\nintegration: lobby, countdown, reveal over HTTP + WebSocket');

  await startServer();

  const ids = { host: 'hostAAA111', ann: 'annBBB222', ben: 'benCCC333', cal: 'calDDD444' };
  let hostSock;
  let annSock;

  await check('a player can join before any host exists', async () => {
    const res = await post('/api/join', { playerId: ids.ann, name: 'Ann' });
    assert.equal(res.status, 200);
    assert.equal(res.body.state.phase, 'lobby');
    assert.equal(res.body.state.hostId, null);
    assert.equal(res.body.state.me.name, 'Ann');
    assert.equal(res.body.state.players.length, 1);
  });

  await check('the lobby is visible to a viewer with no identity', async () => {
    const snap = await state(null);
    assert.equal(snap.phase, 'lobby');
    assert.equal(snap.me, null);
    assert.equal(snap.players.length, 1);
  });

  await check('duplicate names are rejected with a helpful error', async () => {
    const res = await post('/api/join', { playerId: ids.ben, name: 'ann' });
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'name_taken');
    const ok = await post('/api/join', { playerId: ids.ben, name: 'Ben' });
    assert.equal(ok.status, 200);
  });

  await check('host claim works and blocks a competing host', async () => {
    await post('/api/join', { playerId: ids.host, name: 'Host' });
    const claim = await post('/api/host', { playerId: ids.host });
    assert.equal(claim.status, 200);
    assert.equal(claim.body.state.hostId, ids.host);
    const second = await post('/api/host', { playerId: ids.ben });
    assert.equal(second.status, 409);
    assert.equal(second.body.code, 'host_active');
  });

  await check('websocket clients get live state, including the host starting a round', async () => {
    annSock = await openSocket(ids.ann, 'Ann');
    hostSock = await openSocket(ids.host, 'Host');
    await annSock.waitFor((m) => m.type === 'state' && m.state.me?.name === 'Ann', 4000, 'initial state', 0);

    const started = Date.now();
    const start = await post('/api/host/start', { playerId: ids.host });
    assert.equal(start.status, 200);
    const pushed = await annSock.waitFor(
      (m) => m.type === 'state' && m.state.phase === 'countdown',
      4000,
      'countdown push',
    );
    const latency = Date.now() - started;
    assert.ok(latency < 1500, `push latency ${latency}ms should be well under 1.5s`);
    const deadlineIn = pushed.state.deadline - pushed.state.serverNow;
    assert.ok(deadlineIn > 2200 && deadlineIn <= 3100, `deadline ${deadlineIn}ms should match the 3s test round`);
  });

  await check('the host is excluded from guessing and from the submitted count', async () => {
    const snap = await state(ids.host);
    assert.equal(snap.me.isHost, true);
    const rejected = await post('/api/guess', { playerId: ids.host, value: 5 });
    assert.equal(rejected.body.code, 'host_cannot_guess');
    assert.equal(snap.submittedIds.includes(ids.host), false);
  });

  await check('guesses are hidden from other players but visible to their owner', async () => {
    const guess = await post('/api/guess', { playerId: ids.ann, value: '123.5' });
    assert.equal(guess.status, 200);
    assert.equal(guess.body.state.me.guess, 123.5);
    const benView = await state(ids.ben);
    assert.equal(benView.me.guess, null);
    assert.ok(!JSON.stringify(benView).includes('123.5'));
    assert.equal(benView.submittedCount, 1);
  });

  await check('a guess can be revised before the deadline', async () => {
    const revised = await post('/api/guess', { playerId: ids.ann, value: '130' });
    assert.equal(revised.body.state.me.guess, 130);
    const hostView = await state(ids.host);
    assert.equal(hostView.submittedCount, 1, 'still one guesser, not two');
  });

  await check('the countdown locks by itself and the reveal reaches every device', async () => {
    await post('/api/join', { playerId: ids.cal, name: 'Cal' });
    const calSock = await openSocket(ids.cal, 'Cal');
    await post('/api/guess', { playerId: ids.ben, value: '90' });
    await post('/api/guess', { playerId: ids.cal, value: '200' });

    const lockedAnn = await annSock.waitFor((m) => m.type === 'state' && m.state.phase === 'locked', 5000, 'lock push');
    assert.equal(lockedAnn.state.submittedCount, 3);
    const lockedCal = await calSock.waitFor((m) => m.type === 'state' && m.state.phase === 'locked', 2000, 'lock push to cal');
    assert.equal(lockedCal.state.phase, 'locked');

    const late = await post('/api/guess', { playerId: ids.ann, value: '101' });
    assert.equal(late.status, 409);
    assert.equal(late.body.code, 'closed');

    const early = await post('/api/answer', { playerId: ids.host, value: 100 });
    assert.equal(early.status, 200, 'answer after lock is accepted');

    const revealAnn = await annSock.waitFor((m) => m.type === 'state' && m.state.phase === 'reveal', 3000, 'reveal to ann');
    const revealCal = await calSock.waitFor((m) => m.type === 'state' && m.state.phase === 'reveal', 3000, 'reveal to cal');
    for (const snap of [revealAnn.state, revealCal.state]) {
      assert.equal(snap.answer, 100);
      assert.equal(snap.results.ranked.length, 3);
      assert.deepEqual(snap.results.ranked.map((r) => r.name), ['Ben', 'Ann', 'Cal']);
      assert.deepEqual(snap.results.ranked.map((r) => r.distance), [10, 30, 100]);
      assert.deepEqual(snap.results.winners.map((w) => w.name), ['Ben']);
      assert.equal(snap.results.tie, false);
    }
    calSock.close();
  });

  await check('a reconnecting client recovers the exact state it left', async () => {
    const snap = await state(ids.ann);
    assert.equal(snap.phase, 'reveal');
    assert.equal(snap.me.guess, 130);
    const reconnect = await openSocket(ids.ann, 'Ann');
    const pushed = await reconnect.waitFor((m) => m.type === 'state' && m.state.phase === 'reveal', 3000, 'state on reconnect');
    assert.equal(pushed.state.me.guess, 130);
    reconnect.close();
  });

  await check('the host logs the question and statistics pick the round up', async () => {
    const q = await post('/api/question', { playerId: ids.host, text: 'How many jelly beans in the jar?' });
    assert.equal(q.status, 200);
    const res = await fetch(`${BASE}/api/stats`);
    const stats = await res.json();
    assert.equal(stats.totals.rounds, 1);
    assert.equal(stats.history[0].question, 'How many jelly beans in the jar?');
    assert.equal(stats.history[0].winners[0], 'Ben');
    const ben = stats.leaderboard.find((p) => p.name === 'Ben');
    assert.equal(ben.wins, 1);
    assert.equal(ben.games, 1);
    assert.equal(ben.winPct, 100);
    assert.equal(stats.awards.biggestMiss.name, 'Cal');
  });

  await check('the next round starts fresh and keeps the previous winner as the suggestion', async () => {
    const next = await post('/api/next-round', { playerId: ids.host });
    assert.equal(next.status, 200);
    assert.equal(next.body.state.phase, 'lobby');
    assert.equal(next.body.state.lastRound.winners[0], 'Ben');
    assert.equal(next.body.state.me.guess, null);
  });

  await check('a tie is recorded as co-winners with a tiebreaker flag', async () => {
    await post('/api/host/start', { playerId: ids.host });
    await post('/api/guess', { playerId: ids.ann, value: '90' });
    await post('/api/guess', { playerId: ids.ben, value: '110' });
    await annSock.waitFor((m) => m.type === 'state' && m.state.phase === 'locked', 5000, 'lock');
    const answer = await post('/api/answer', { playerId: ids.host, value: '100' });
    assert.equal(answer.body.state.results.tie, true);
    assert.deepEqual(answer.body.state.results.winners.map((w) => w.name).sort(), ['Ann', 'Ben']);
    assert.deepEqual(answer.body.state.results.ranked.map((r) => r.rank), [1, 1]);
    const stats = await (await fetch(`${BASE}/api/stats`)).json();
    const ann = stats.leaderboard.find((p) => p.name === 'Ann');
    assert.equal(ann.wins, 1, 'co-winner still counts a win');
  });

  await check('history survives a server restart', async () => {
    annSock?.close();
    hostSock?.close();
    await stopServer();
    await startServer();
    const stats = await (await fetch(`${BASE}/api/stats`)).json();
    assert.equal(stats.totals.rounds, 2, 'both rounds still in the database');
    assert.equal(stats.history[0].answer, 100);
    const snap = await state(null);
    assert.equal(snap.phase, 'reveal', 'live phase recovered from disk');
    assert.equal(snap.answer, 100);
    assert.equal(snap.completedRounds, 2);
  });

  await check('a reloaded page recovers its guess and its host badge', async () => {
    await stopServer();
    // rebuild a mid-countdown game from a fresh server, then rejoin after "refresh"
    await startServer();
    await post('/api/next-round', { playerId: ids.host });
    await post('/api/host/start', { playerId: ids.host });
    await post('/api/guess', { playerId: ids.ann, value: '-42.5' });
    const before = await state(ids.ann);
    assert.equal(before.phase, 'countdown');
    assert.equal(before.me.guess, -42.5);
    const rejoin = await post('/api/join', { playerId: ids.ann, name: 'Ann' });
    assert.equal(rejoin.body.state.me.guess, -42.5, 'guess survives a page refresh');
    const hostView = await state(ids.host);
    assert.equal(hostView.me.isHost, true, 'host badge survives a refresh');
  });

  await check('the stats page and game shell are served over HTTP', async () => {
    const home = await fetch(`${BASE}/`);
    assert.equal(home.status, 200);
    const html = await home.text();
    assert.ok(html.includes('Lunchtime Showdown'));
    const statsPage = await fetch(`${BASE}/stats`);
    assert.equal(statsPage.status, 200);
    assert.ok((await statsPage.text()).includes('Hall of Fame'));
    const css = await fetch(`${BASE}/styles.css`);
    assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
  });

  annSock?.close();
  hostSock?.close();
  await stopServer();
}

/* --------------------------------------------------------------------------- main */

try {
  await unitTests();
  await integrationTests();
} catch (err) {
  failures.push({ name: 'suite crashed', err });
  console.error(err);
  await stopServer();
}

fs.rmSync(tmpDir, { recursive: true, force: true });

console.log('');
if (failures.length) {
  console.log(`${passed} passed, ${failures.length} FAILED`);
  for (const f of failures) console.log(` - ${f.name}: ${f.err.stack?.split('\n').slice(0, 4).join('\n   ')}`);
  process.exit(1);
}
console.log(`ALL CHECKS PASSED — ${passed} passed, 0 failed`);
process.exit(0);
