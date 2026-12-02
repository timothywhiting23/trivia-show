/** SQLite persistence: completed rounds + a tiny key/value store for live state. */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class Store {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS rounds (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        played_at     TEXT    NOT NULL,
        host_name     TEXT    NOT NULL,
        question      TEXT    NOT NULL DEFAULT '',
        answer        REAL    NOT NULL,
        duration_s    INTEGER NOT NULL,
        participants  INTEGER NOT NULL,
        guesses_json  TEXT    NOT NULL,
        rankings_json TEXT    NOT NULL,
        winners_json  TEXT    NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
    `);
    this.insertRound = this.db.prepare(`
      INSERT INTO rounds (played_at, host_name, question, answer, duration_s,
                          participants, guesses_json, rankings_json, winners_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.selectRounds = this.db.prepare('SELECT * FROM rounds ORDER BY id DESC LIMIT ?');
    this.upsertKv = this.db.prepare(
      'INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
    );
    this.selectKv = this.db.prepare('SELECT v FROM kv WHERE k = ?');
    this.deleteKvStmt = this.db.prepare('DELETE FROM kv WHERE k = ?');
  }

  addRound(r) {
    this.insertRound.run(
      r.playedAt, r.hostName, r.question ?? '', r.answer, r.durationS,
      r.participants, JSON.stringify(r.guesses), JSON.stringify(r.rankings),
      JSON.stringify(r.winners),
    );
    return this.db.prepare('SELECT last_insert_rowid() AS id').get().id;
  }

  setQuestion(roundId, question) {
    this.db.prepare('UPDATE rounds SET question = ? WHERE id = ?').run(question, roundId);
  }

  rounds(limit = 500) {
    return this.selectRounds.all(limit).map(rowToRound);
  }

  getKv(key) {
    const row = this.selectKv.get(key);
    return row ? row.v : null;
  }

  setKv(key, value) {
    this.upsertKv.run(key, value);
  }

  delKv(key) {
    this.deleteKvStmt.run(key);
  }

  close() {
    try { this.db.close(); } catch { /* ignore */ }
  }
}

function rowToRound(r) {
  return {
    id: r.id,
    playedAt: r.played_at,
    hostName: r.host_name,
    question: r.question || '',
    answer: r.answer,
    durationS: r.duration_s,
    participants: r.participants,
    guesses: JSON.parse(r.guesses_json),
    rankings: JSON.parse(r.rankings_json),
    winners: JSON.parse(r.winners_json),
  };
}
