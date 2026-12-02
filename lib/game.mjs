/**
 * Server-authoritative game state machine.
 *
 *   lobby ──start──▶ countdown ──deadline──▶ locked ──host answer──▶ reveal ──▶ lobby
 *
 * All timing decisions use this.now() (injectable so tests can control the clock).
 * Round data is stored for the audit trail; the engine itself is transport-agnostic.
 */
export const PHASE = {
  LOBBY: 'lobby',
  COUNTDOWN: 'countdown',
  LOCKED: 'locked',
  REVEAL: 'reveal',
};

export const DEFAULT_ROUND_SECONDS = 25;
const HOST_GRACE_MS = 120_000;
const MIN_SECONDS = 3;
const MAX_SECONDS = 300;
const NAME_MAX = 24;
const MAX_ABS_GUESS = 1e12;

export function cleanName(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[<>&"'`]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NAME_MAX);
}

export function parseNumber(raw) {
  if (raw === null || raw === undefined) return { ok: false, error: 'Enter a number.' };
  const text = String(raw).trim().replace(/,/g, '').replace(/^\+/, '');
  if (!text) return { ok: false, error: 'Enter a number.' };
  if (!/^-?(\d+(\.\d*)?|\.\d+)$/.test(text)) return { ok: false, error: 'Numbers only, please.' };
  const value = Number(text);
  if (!Number.isFinite(value)) return { ok: false, error: 'Numbers only, please.' };
  if (Math.abs(value) > MAX_ABS_GUESS) return { ok: false, error: 'That number is too big.' };
  // keep displayed precision sane: 6 decimals is plenty for trivia
  return { ok: true, value: Math.round(value * 1e6) / 1e6 };
}

/** Rank submitted guesses by absolute distance from the answer (no penalty for going over). */
export function rankGuesses(guesses, answer) {
  const entries = guesses
    .map((g) => ({
      playerId: g.playerId,
      name: g.name,
      guess: g.value,
      distance: Math.round(Math.abs(g.value - answer) * 1e6) / 1e6,
    }))
    .sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name, 'en'));

  const ranked = [];
  let lastDistance = null;
  let lastRank = 0;
  entries.forEach((entry, index) => {
    const rank = lastDistance !== null && Math.abs(entry.distance - lastDistance) < 1e-9
      ? lastRank
      : index + 1;
    lastDistance = entry.distance;
    lastRank = rank;
    ranked.push({ ...entry, rank, exact: entry.distance < 1e-9 });
  });

  const best = ranked.length ? ranked[0].distance : null;
  const winners = ranked
    .filter((e) => best !== null && Math.abs(e.distance - best) < 1e-9)
    .map((e) => ({ playerId: e.playerId, name: e.name, guess: e.guess, distance: e.distance }));

  return { ranked, winners, tie: winners.length > 1 };
}

export class Game {
  constructor({ store, roundSeconds = DEFAULT_ROUND_SECONDS, now = () => Date.now(), onChange = () => {}, log = () => {} }) {
    this.store = store;
    this.roundSeconds = clampSeconds(roundSeconds);
    this.now = now;
    this.onChange = onChange;
    this.log = log;

    this.phase = PHASE.LOBBY;
    this.roundId = null;            // monotonic local round number
    this.roundNumber = 0;
    this.hostId = null;
    this.answer = null;
    this.question = '';
    this.startedAt = 0;
    this.deadline = 0;
    this.revealAt = 0;
    this.results = null;            // {ranked, winners, tie, answer}
    this.lastRound = null;          // suggestion + lobby banner
    this.players = new Map();       // id -> {id, name, key, online, connections, lastSeen}
    this.guesses = new Map();       // playerId -> {value, at, name}
    this.deadlineTimer = null;
    this.hostGraceTimer = null;
    this.completedRounds = 0;

    this.#restore();
  }

  /* ---------------------------------------------------------------- lifecycle */

  #restore() {
    const raw = this.store.getKv('live');
    this.completedRounds = this.store.rounds(1).length ? countRounds(this.store) : 0;
    if (!raw) return;
    let saved;
    try { saved = JSON.parse(raw); } catch { return; }
    this.roundNumber = saved.roundNumber || 0;
    this.lastRound = saved.lastRound || null;

    if (!saved.phase || saved.phase === PHASE.LOBBY) {
      // a lobby does not need to survive a restart: everyone re-joins on page load
      this.phase = PHASE.LOBBY;
      this.#persist();
      return;
    }
    this.phase = saved.phase;
    this.roundId = saved.roundId ?? null;
    this.hostId = saved.hostId ?? null;
    this.answer = saved.answer ?? null;
    this.question = saved.question ?? '';
    this.startedAt = saved.startedAt ?? 0;
    this.deadline = saved.deadline ?? 0;
    this.revealAt = saved.revealAt ?? 0;
    this.results = saved.results ?? null;
    this.guesses = new Map((saved.guesses || []).map((g) => [g.playerId, g]));
    this.players = new Map(
      (saved.players || []).map((p) => [p.id, { ...p, online: false, connections: new Set() }]),
    );
    for (const connList of []) connList; // players reconnect by id on load

    if (this.phase === PHASE.COUNTDOWN) {
      if (this.now() >= this.deadline) {
        this.#lock();
      } else {
        this.#scheduleDeadline(this.deadline - this.now());
      }
    }
    this.log(`restored phase=${this.phase} round=${this.roundId} guesses=${this.guesses.size}`);
  }

  /* ------------------------------------------------------------------- helpers */

  player(playerId) { return this.players.get(playerId) || null; }

  hostName() {
    const host = this.hostId ? this.players.get(this.hostId) : null;
    return host ? host.name : null;
  }

  isHost(playerId) { return Boolean(playerId) && this.hostId === playerId; }

  #persist() {
    const payload = {
      phase: this.phase,
      roundId: this.roundId,
      roundNumber: this.roundNumber,
      hostId: this.hostId,
      answer: this.phase === PHASE.REVEAL ? this.answer : null,
      question: this.question,
      startedAt: this.startedAt,
      deadline: this.deadline,
      revealAt: this.revealAt,
      results: this.phase === PHASE.REVEAL ? this.results : null,
      lastRound: this.lastRound,
      guesses: [...this.guesses.values()],
      players: [...this.players.values()].map((p) => ({
        id: p.id, name: p.name, key: p.key, online: p.online, lastSeen: p.lastSeen,
      })),
    };
    this.store.setKv('live', JSON.stringify(payload));
  }

  #changed() {
    this.#persist();
    this.onChange();
  }

  #scheduleDeadline(ms) {
    clearTimeout(this.deadlineTimer);
    this.deadlineTimer = setTimeout(() => {
      if (this.phase === PHASE.COUNTDOWN) this.#lock();
    }, Math.max(0, ms) + 5);
    if (this.deadlineTimer.unref) this.deadlineTimer.unref();
  }

  #lock() {
    clearTimeout(this.deadlineTimer);
    this.deadlineTimer = null;
    if (this.phase !== PHASE.COUNTDOWN) return;
    this.phase = PHASE.LOCKED;
    this.log(`round ${this.roundId} locked with ${this.guesses.size} guesses`);
    this.#changed();
  }

  /* ------------------------------------------------------------------ presence */

  attach(conn) { conn.data.playerId ||= null; }

  /** Called when a socket announces itself. Returns {ok, player}. */
  hello(playerId, name) {
    const p = this.players.get(playerId);
    if (!p) return { ok: false, error: 'not_joined' };
    p.online = true;
    p.lastSeen = this.now();
    if (name && cleanName(name) !== p.name) {
      const renamed = this.#rename(playerId, name);
      if (!renamed.ok) return renamed;
    }
    if (this.hostId === playerId) this.#clearHostGrace();
    this.#changed();
    return { ok: true };
  }

  #rename(playerId, rawName) {
    const name = cleanName(rawName);
    if (!name) return { ok: false, error: 'Enter a name.', code: 'bad_name' };
    const conflict = this.#nameConflict(name, playerId);
    if (conflict) return { ok: false, error: `"${name}" is already in this game.`, code: 'name_taken' };
    const p = this.players.get(playerId);
    p.name = name;
    p.key = name.toLowerCase();
    if (this.guesses.has(playerId)) this.guesses.get(playerId).name = name;
    return { ok: true };
  }

  #nameConflict(name, exceptId) {
    const key = name.toLowerCase();
    for (const p of this.players.values()) {
      if (p.id !== exceptId && p.key === key && p.online) return p;
    }
    return null;
  }

  /** Mark a player offline; start the host grace timer if the host dropped. */
  offline(playerId) {
    const p = this.players.get(playerId);
    if (!p) return;
    p.online = false;
    p.lastSeen = this.now();
    if (this.hostId === playerId) {
      this.log(`host ${p.name} disconnected — ${HOST_GRACE_MS / 1000}s grace`);
      this.#clearHostGrace();
      this.hostGraceTimer = setTimeout(() => {
        if (this.hostId === playerId && !this.players.get(playerId)?.online) {
          this.log(`host grace expired for ${p.name} — host is open`);
          this.hostId = null;
          this.#changed();
        }
      }, HOST_GRACE_MS);
      if (this.hostGraceTimer.unref) this.hostGraceTimer.unref();
    }
    this.#changed();
  }

  #clearHostGrace() {
    clearTimeout(this.hostGraceTimer);
    this.hostGraceTimer = null;
  }

  /** Drop long-gone non-host players so the lobby does not accumulate ghosts. */
  sweep() {
    const cutoff = this.now() - 30 * 60 * 1000;
    let changed = false;
    for (const [id, p] of this.players) {
      if (p.online || p.id === this.hostId) continue;
      if (p.lastSeen && p.lastSeen > cutoff) continue;
      this.players.delete(id);
      if (this.guesses.has(id) && this.phase !== PHASE.REVEAL) this.guesses.delete(id);
      changed = true;
    }
    if (changed) this.#changed();
  }

  /* ------------------------------------------------------------------ actions */

  join(playerId, rawName) {
    if (typeof playerId !== 'string' || !/^[A-Za-z0-9_-]{6,64}$/.test(playerId)) {
      return { ok: false, code: 'bad_id', error: 'Bad session id — reload the page.' };
    }
    const name = cleanName(rawName);
    if (!name) return { ok: false, code: 'bad_name', error: 'Enter a name to join.' };

    const existing = this.players.get(playerId);
    if (existing) {
      const renamed = this.#rename(playerId, name);
      if (!renamed.ok) return renamed;
      existing.online = true;
      existing.lastSeen = this.now();
      if (this.hostId === playerId) this.#clearHostGrace();
      this.#changed();
      return { ok: true, player: { id: existing.id, name: existing.name } };
    }

    const conflict = this.#nameConflict(name, playerId);
    if (conflict) {
      if (!conflict.online && conflict.id !== this.hostId) {
        this.players.delete(conflict.id);        // stale record: hand the name over
      } else {
        return {
          ok: false,
          code: 'name_taken',
          error: `"${name}" is already taken. Add a last initial.`,
        };
      }
    }

    const p = {
      id: playerId, name, key: name.toLowerCase(), online: true,
      lastSeen: this.now(), connections: new Set(),
    };
    this.players.set(playerId, p);
    this.log(`join ${name} (${playerId.slice(0, 6)})`);
    this.#changed();
    return { ok: true, player: { id: playerId, name } };
  }

  claimHost(playerId) {
    if (!this.players.has(playerId)) return { ok: false, error: 'Join first, then host.', code: 'not_joined' };
    if (this.hostId && this.hostId !== playerId) {
      const host = this.players.get(this.hostId);
      if (host?.online) {
        return { ok: false, code: 'host_active', error: `${host.name} is already hosting.` };
      }
      this.#clearHostGrace();
    }
    this.hostId = playerId;
    this.#clearHostGrace();
    this.log(`host claimed by ${this.players.get(playerId).name}`);
    this.#changed();
    return { ok: true };
  }

  releaseHost(playerId) {
    if (!this.isHost(playerId)) return { ok: false, code: 'not_host', error: 'Only the host can do that.' };
    this.hostId = null;
    this.#changed();
    return { ok: true };
  }

  startRound(playerId, opts = {}) {
    if (!this.isHost(playerId)) return { ok: false, code: 'not_host', error: 'Only the host can start a round.' };
    if (this.phase === PHASE.COUNTDOWN || this.phase === PHASE.LOCKED) {
      return { ok: false, code: 'round_active', error: 'A round is already running.' };
    }
    const seconds = opts.seconds ? clampSeconds(Number(opts.seconds)) : this.roundSeconds;
    this.roundNumber += 1;
    this.roundId = this.roundNumber;
    this.phase = PHASE.COUNTDOWN;
    this.guesses = new Map();
    this.answer = null;
    this.question = '';
    this.results = null;
    this.startedAt = this.now();
    this.deadline = this.startedAt + seconds * 1000;
    this.revealAt = 0;
    this.#scheduleDeadline(seconds * 1000);
    this.log(`round ${this.roundId} started (${seconds}s, host ${this.hostName()})`);
    this.#changed();
    return { ok: true, deadline: this.deadline };
  }

  submitGuess(playerId, rawValue) {
    if (!this.players.has(playerId)) return { ok: false, code: 'not_joined', error: 'Join the game first.' };
    if (this.isHost(playerId)) {
      return { ok: false, code: 'host_cannot_guess', error: 'The host does not guess — you ask the question.' };
    }
    if (this.phase !== PHASE.COUNTDOWN) {
      return { ok: false, code: 'closed', error: 'Guesses are locked.' };
    }
    if (this.now() >= this.deadline) {
      this.#lock();
      return { ok: false, code: 'late', error: 'Time is up — that guess was too late.' };
    }
    const n = parseNumber(rawValue);
    if (!n.ok) return { ok: false, code: 'bad_number', error: n.error };

    const player = this.players.get(playerId);
    this.guesses.set(playerId, { playerId, name: player.name, value: n.value, at: this.now() });
    this.#changed();
    return { ok: true, value: n.value };
  }

  submitAnswer(playerId, rawValue) {
    if (!this.isHost(playerId)) return { ok: false, code: 'not_host', error: 'Only the host can submit the answer.' };
    if (this.phase !== PHASE.LOCKED) {
      return {
        ok: false,
        code: 'wrong_phase',
        error: this.phase === PHASE.COUNTDOWN ? 'Wait for guesses to lock first.' : 'No round is waiting for an answer.',
      };
    }
    const n = parseNumber(rawValue);
    if (!n.ok) return { ok: false, code: 'bad_number', error: n.error };

    const { ranked, winners, tie } = rankGuesses([...this.guesses.values()], n.value);
    this.answer = n.value;
    this.results = { answer: n.value, ranked, winners, tie };
    this.revealAt = this.now();
    const previousPhase = this.phase;
    this.phase = PHASE.REVEAL;

    const playedAt = new Date(this.revealAt).toISOString();
    const hostName = this.hostName() || 'Host';
    let storedId = this.roundId;
    try {
      storedId = this.store.addRound({
        playedAt,
        hostName,
        question: this.question,
        answer: n.value,
        durationS: Math.round((this.deadline - this.startedAt) / 1000),
        participants: ranked.length,
        guesses: ranked.map((r) => ({ name: r.name, guess: r.guess, distance: r.distance })),
        rankings: ranked,
        winners: winners.map((w) => ({ name: w.name, guess: w.guess })),
      });
      this.completedRounds = countRounds(this.store);
    } catch (err) {
      this.log(`failed to store round: ${err.message}`);
    }
    this.lastRound = {
      id: storedId,
      playedAt,
      hostName,
      question: this.question,
      answer: n.value,
      winners: winners.map((w) => w.name),
      tie,
      participants: ranked.length,
    };
    this.log(`round ${this.roundId} revealed: answer=${n.value} winners=${this.lastRound.winners.join(', ') || 'none'} (${previousPhase}->reveal)`);
    this.#changed();
    return { ok: true, results: this.results };
  }

  setQuestion(playerId, rawText) {
    if (!this.isHost(playerId)) return { ok: false, code: 'not_host', error: 'Only the host can add the question.' };
    if (this.phase !== PHASE.REVEAL) return { ok: false, code: 'wrong_phase', error: 'Add the question after the reveal.' };
    const text = String(rawText ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300);
    this.question = text;
    if (this.results) this.results.question = text;
    if (this.lastRound) this.lastRound.question = text;
    if (this.lastRound?.id) {
      try { this.store.setQuestion(this.lastRound.id, text); } catch { /* ignore */ }
    }
    this.#changed();
    return { ok: true };
  }

  nextRound(playerId) {
    if (!this.isHost(playerId)) return { ok: false, code: 'not_host', error: 'Only the host can do that.' };
    if (this.phase === PHASE.COUNTDOWN || this.phase === PHASE.LOCKED) {
      return { ok: false, code: 'round_active', error: 'Finish this round first.' };
    }
    this.#resetToLobby();
    this.log('back to lobby');
    this.#changed();
    return { ok: true };
  }

  /** Hand the host badge to another player (e.g. the winner, for next week). */
  handoff(playerId, targetId) {
    if (!this.isHost(playerId)) return { ok: false, code: 'not_host', error: 'Only the host can pass the host badge.' };
    const target = this.players.get(targetId);
    if (!target) return { ok: false, code: 'no_player', error: 'That player is not here.' };
    if (target.id === playerId) return { ok: false, code: 'self', error: 'You are already the host.' };
    this.hostId = target.id;
    this.#clearHostGrace();
    this.log(`host handed off to ${target.name}`);
    this.#changed();
    return { ok: true };
  }

  /** Host abandons an unfinished round. */
  cancelRound(playerId) {
    if (!this.isHost(playerId)) return { ok: false, code: 'not_host', error: 'Only the host can cancel a round.' };
    if (this.phase === PHASE.LOBBY) return { ok: false, code: 'no_round', error: 'No round is running.' };
    clearTimeout(this.deadlineTimer);
    this.deadlineTimer = null;
    this.#resetToLobby();
    this.log('round cancelled');
    this.#changed();
    return { ok: true };
  }

  #resetToLobby() {
    clearTimeout(this.deadlineTimer);
    this.deadlineTimer = null;
    this.phase = PHASE.LOBBY;
    this.roundId = null;
    this.answer = null;
    this.question = '';
    this.deadline = 0;
    this.startedAt = 0;
    this.revealAt = 0;
    this.results = null;
    this.guesses = new Map();
  }

  /* ------------------------------------------------------------------ snapshot */

  /**
   * State for one viewer. Guesses are never included for anyone but the owner and,
   * after the reveal, the whole ranking is public.
   */
  snapshot(viewerId = null) {
    const RECENT_MS = 15 * 60 * 1000;
    const players = [...this.players.values()]
      // a phone that closed the app 20 minutes ago should not haunt the lobby
      .filter((p) => p.online || p.id === this.hostId || (p.lastSeen || 0) > this.now() - RECENT_MS || p.id === viewerId)
      .sort((a, b) => a.name.localeCompare(b.name, 'en'))
      .map((p) => ({
        id: p.id,
        name: p.name,
        isHost: p.id === this.hostId,
        online: p.online,
        submitted: this.guesses.has(p.id),
      }));
    const me = viewerId && this.players.has(viewerId) ? this.players.get(viewerId) : null;
    const myGuess = me ? this.guesses.get(me.id) : null;
    const host = this.hostId ? this.players.get(this.hostId) : null;

    return {
      serverNow: this.now(),
      phase: this.phase,
      roundId: this.roundId,
      duration: this.roundSeconds,
      hostId: this.hostId,
      hostName: host?.name ?? null,
      hostOnline: host?.online ?? false,
      deadline: this.phase === PHASE.COUNTDOWN ? this.deadline : 0,
      startedAt: this.startedAt,
      revealAt: this.revealAt,
      answer: this.phase === PHASE.REVEAL ? this.answer : null,
      results: this.phase === PHASE.REVEAL ? this.results : null,
      players,
      playerCount: players.length,
      onlineCount: players.filter((p) => p.online).length,
      submittedCount: this.guesses.size,
      submittedIds: [...this.guesses.keys()],
      me: me
        ? {
            id: me.id,
            name: me.name,
            isHost: me.id === this.hostId,
            guess: myGuess ? myGuess.value : null,
            submitted: Boolean(myGuess),
            online: me.online,
          }
        : null,
      lastRound: this.lastRound,
      completedRounds: this.completedRounds,
      question: this.phase === PHASE.REVEAL ? this.question : '',
    };
  }
}

function clampSeconds(v) {
  if (!Number.isFinite(v) || v <= 0) return DEFAULT_ROUND_SECONDS;
  return Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, Math.round(v)));
}

function countRounds(store) {
  const rows = store.db.prepare('SELECT COUNT(*) AS n FROM rounds').get();
  return rows?.n ?? 0;
}
