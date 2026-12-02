# Trivia Show — Lunchtime Showdown

A mobile-first, multiplayer numerical-trivia game for a weekly lunch crowd.

One person reads a numerical question out loud. Everyone else types a guess on their
phone. The **closest guess wins — over or under, no penalty**. The winner collects a
dollar from every other player and hosts next week.

Live at **https://TriviaGame.TimWhiting.org**

---

## How a round works

1. **Open the site any time.** The lobby is always up; there are no accounts,
   passwords or game codes. Type a name and you're in — the name is remembered on
   that device.
2. **Anyone taps “Host game”** when nobody is hosting. The host reads the question
   out loud (it never has to be typed in) and does not guess.
3. **The host taps “Start the round.”** Every connected device flips to the countdown
   in the same instant — a 25-second timer with an original synth jingle and a
   dramatic three-second warning.
4. **Players type a number** (positive, negative or decimal) on the big keypad.
   Guesses auto-save and can be revised until the clock hits zero. Other players only
   ever see *how many* guesses are in, never the values.
5. **Guesses lock automatically** on the server. Late submissions are rejected.
6. **The host types the correct answer and taps “Submit answer.”** That single action
   reveals everything everywhere: the answer, a confetti winner banner, and every
   guess ranked by absolute distance from the answer.
7. **Ties are co-winners** and the screen says a tiebreaker is needed to decide who
   hosts next week. Nothing starts a new round automatically — the host taps
   “Next round” when the group is ready.

History, the all-time leaderboard, streaks and fun awards live on a separate
`/stats` page so they never clutter the game itself.

---

## Architecture

Deliberately small: **zero npm dependencies**, one Node process, one SQLite file.

```
public/                 browser app (no build step)
  index.html            game shell — join / lobby / countdown / reveal screens
  app.js                state-driven UI, WebSocket client, countdown, confetti
  audio.js              Web Audio synth: jingle, final-3s cues, winner fanfare
  stats.html, stats.js  leaderboard / awards / history
  styles.css            the 1980s game-show skin
lib/
  game.mjs              server-authoritative state machine + ranking rules
  db.mjs                node:sqlite persistence (rounds + live snapshot)
  stats.mjs             leaderboard, streaks, awards derived from stored rounds
  ws.mjs                minimal RFC 6455 WebSocket server (no `ws` package)
server.mjs              HTTP static host + JSON API + WebSocket push
scripts/verify.mjs        the test gate (unit + integration)
start.sh                idempotent launcher that records a PID
```

**State flow.** The server owns everything: phase (`lobby → countdown → locked →
reveal`), the deadline timestamp, and every guess. Actions arrive over HTTP POST
(simple, idempotent, easy to test); the resulting state is pushed to every connected
socket as `{type:"state", state}`. The browser never decides whether a guess is late —
it renders the server's phase and computes the clock face from `deadline - serverNow`
using a measured clock offset.

**Guesses are private by construction.** A state snapshot is built per viewer; another
player's guess value is never serialized into your socket message. Only the count of
submissions is public until the reveal.

**Timing.** `startRound` sets `deadline = now + 25s` and schedules a server timer; when
it fires the round locks and broadcasts. A guess that arrives with `now >= deadline` is
rejected and also forces the lock, so a stalled timer can never let a late guess in.

**Reliability**

- The live game is snapshotted to SQLite on every change; after a restart the server
  reloads the phase, deadline, guesses and host, and re-arms the countdown (or locks a
  round whose deadline already passed).
- A player who refreshes is re-attached by their local player id and gets their guess,
  host badge and screen back.
- The host badge survives a refresh (120 s grace); if the host really leaves, hosting
  reopens and anyone can take over — even mid-round, to finish entering the answer.
- Sockets ping every 25 s (proxies drop idle WebSockets). The client reconnects with
  backoff, re-identifies itself, and falls back to polling what it missed.
- One active game at a time, one host at a time; a second host claim is refused.

**Data model** (`data/trivia.db`)

| table | purpose |
| --- | --- |
| `rounds` | one row per completed round: timestamp, host, question, answer, duration, participants, guesses, rankings, winners (JSON) |
| `kv` | `live` — the snapshot used to recover an in-progress game after a restart |

Statistics are derived from `rounds` on request, so there is no second copy of the
truth to drift.

---

## Run it locally

Requires **Node.js ≥ 22.5** (uses the built-in `node:sqlite`). No `npm install` needed.

```bash
cd trivia-game
cp .env.example .env          # optional: values are read from the environment
TRIVIA_PORT=8970 node server.mjs
# open http://localhost:8970
```

`start.sh` does the same thing but detaches, logs to `data/server.log`, records
`data/server.pid`, and is safe to run repeatedly.

### Environment variables

| variable | default | meaning |
| --- | --- | --- |
| `TRIVIA_PORT` | `8970` | HTTP port (`PORT` is also accepted as a fallback, but the platform's `PORT=3737` is deliberately avoided) |
| `TRIVIA_DATA_DIR` | `./data` | directory for the SQLite database |
| `TRIVIA_DB` | `<data>/trivia.db` | explicit database path |
| `TRIVIA_ROUND_SECONDS` | `25` | countdown length, clamped to 3–300 |

There are no secrets, tokens or credentials anywhere in this app.

---

## Tests

```bash
npm run verify          # or: node scripts/verify.mjs
```

The gate spawns the real server on a throwaway port with a temporary database and
drives it over HTTP and WebSocket. It covers:

- ranking by absolute distance, no penalty for going over
- equal distances → co-winners, shared ranks
- negatives, decimals, exact hits, junk rejection (`1e5`, `--5`, empty)
- lobby open before a host arrives; host claim and competing-host refusal
- duplicate display names; stale-name takeover
- host-only start/answer, host cannot guess, double-start refusal
- guess revision before the deadline; late guess rejected; auto-lock
- guesses hidden from other viewers (serialized state is inspected)
- host badge handoff
- the full round over two WebSocket clients: lock push, reveal push, ranking order
- reconnect state recovery (guess + host badge survive a refresh)
- history persisting across a server restart, live phase recovery
- statistics: wins, games, win %, current/best streak, biggest miss, exact guesses
- `/` and `/stats` served with correct content types

Current state: **31 checks, 0 failures.**

`scripts/probe-ws.mjs` is a one-liner connectivity probe for a deployed URL
(`node scripts/probe-ws.mjs wss://host/ws`) — it opens the socket, says hello, waits for
a state push and a pong, then exits non-zero if the edge drops WebSockets.

---

## Deployment (Agent37)

The app runs as a plain Node process on port **8970** and is published with
`agent37 expose`.

```bash
cd /home/node/trivia-game
bash start.sh                                   # start detached, idempotent
agent37 expose 8970 --label "Trivia Game"       # -> https://<slug>.agent37.app
agent37 list-exposed
```

To survive container restarts, the service is registered in
`~/.agent37/hooks/post-restart.sh` (before its final `exit 0`):

```bash
start_service 8970 "Trivia Game" /home/node/trivia-game/data/server.log /home/node/trivia-game \
  env TRIVIA_PORT=8970 node server.mjs
```

`start_service` probes the port with a `/dev/tcp` connect and starts only what is not
listening, so the hook is safe to run repeatedly.

### Custom domain (Cloudflare Worker proxy)

`https://TriviaGame.TimWhiting.org` is served by the existing `timwhiting-proxy` Worker
(`/home/node/timwhiting-proxy`), which maps hostnames to upstream apps and passes
WebSocket upgrades through untouched.

1. Add the hostname to `UPSTREAMS` in `src/worker.js`, pointing at the current
   `agent37.app` URL:

   ```js
   "triviagame.timwhiting.org": "https://<slug>.agent37.app",
   ```

2. Deploy the Worker:

   ```bash
   cd /home/node/timwhiting-proxy
   PATH=$HOME/.npm-global/bin:$PATH CLOUDFLARE_API_TOKEN=... wrangler deploy
   ```

3. Attach the hostname to the Worker (PUT, not POST — POST returns
   `10405 method not allowed`):

   ```bash
   curl -X PUT "https://api.cloudflare.com/client/v4/accounts/<account_id>/workers/domains" \
     -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" -H "content-type: application/json" \
     -d '{"environment":"production","hostname":"triviagame.timwhiting.org",
          "service":"timwhiting-proxy","zone_id":"<timwhiting.org zone id>"}'
   ```

   The attach creates the proxied DNS record automatically.

4. Verify:

   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' https://TriviaGame.TimWhiting.org/
   curl -s https://TriviaGame.TimWhiting.org/api/health
   ```

   Then open the site on a phone with wifi off to confirm the WebSocket upgrades
   through the proxy (`wss://TriviaGame.TimWhiting.org/ws`).

---

## API

All POST bodies are JSON. `playerId` is the id the browser stores in `localStorage`
(no passwords — it is a family game on a private-ish URL).

| method | path | body | notes |
| --- | --- | --- | --- |
| GET | `/api/state?playerId=` | — | state for one viewer; guesses are per-viewer |
| GET | `/api/stats` | — | totals, leaderboard, awards, history, live info |
| GET | `/api/health` | — | phase, round, players, sockets, uptime |
| POST | `/api/join` | `{playerId, name}` | create/restore a player; unique names |
| POST | `/api/host` | `{playerId}` | claim host (refused while another host is present) |
| POST | `/api/host/start` | `{playerId, seconds?}` | start a round |
| POST | `/api/host/release` | `{playerId}` | give up hosting |
| POST | `/api/guess` | `{playerId, value}` | submit or revise; rejected when late |
| POST | `/api/answer` | `{playerId, value}` | host reveals; ranks and stores the round |
| POST | `/api/question` | `{playerId, text}` | host logs the question after the reveal |
| POST | `/api/next-round` | `{playerId}` | back to the lobby (never automatic) |
| POST | `/api/handoff` | `{playerId, targetId}` | pass the host badge (e.g. to the winner) |
| POST | `/api/cancel-round` | `{playerId}` | abort an unfinished round |
| WS | `/ws` | `{type:"hello", playerId, name}` | server pushes `{type:"state", state}` |

Error responses are `{ok:false, code, error}` with a 4xx status; `code` is stable
(`late`, `closed`, `name_taken`, `not_host`, `host_active`, `round_active`, `bad_number`, …).

---

## Maintenance

- **Backup:** copy `data/trivia.db` (plus `-wal`/`-shm` while running, or stop the
  service first). The whole history is that one file.
- **Reset a season:** stop the service, delete `data/`, restart. History is gone and
  the lobby is empty. (Never delete the file while the server holds it open — stop
  first.)
- **Change the countdown:** set `TRIVIA_ROUND_SECONDS` and restart.
- **Logs:** `data/server.log` (via `start.sh`) or `/tmp/<hook log>` when started by the
  post-restart hook.
- **Restart after a code change:**

  ```bash
  kill "$(cat data/server.pid)" && bash start.sh
  ```

  Static files (`public/`) are read per request, so UI edits need no restart — only
  `lib/`/`server.mjs` changes do.

---

## Design notes

- Palette: neon pink `#ff2d95`, cyan `#22e6ff`, gold `#ffd93d`, purple stage wash on a
  near-black indigo, cream text.
- Display type is condensed heavy sans (Impact / Arial Black stack) with chromed
  gradient fill, hard neon drop shadows and marquee bulb ribbons — the 80s broadcast
  cues — over dark translucent "control room" cards.
- The countdown is a bulb-ringed disc with a segmented chase animation, turning hot
  pink inside the last five seconds.
- Reveal choreography is driven from a single server timestamp (`revealAt`), so every
  phone counts the answer up and pops the confetti at the same moment.
- All audio is synthesised at runtime with the Web Audio API: an original 138 BPM
  four-bar synth loop (Am–F–C–G arpeggio, octave bass, noise hats), rising cues for the
  last three seconds, and a fanfare on the reveal. Nothing is sampled or copied.
  Audio starts on the first tap (mobile browser rule) and has a mute toggle that is
  remembered per device.

## Known limits / manual verification notes

- Verified in Chromium (desktop and emulated iPhone viewport at 320/360/390 px) with
  multiple concurrent clients; real-device testing on iOS Safari and Android Chrome
  (audio unlock, numeric keypad, safe areas) still needs a human with a phone.
- Sound is generated locally, so it cannot be verified by automation beyond confirming
  the AudioContext runs and the scheduler advances; listening is a human check.
- Player identity is a random id in `localStorage` — clearing site data creates a new
  contestant with the same name, which is fine for a family game but means stats are
  keyed by display name, not a durable account.

## License

MIT.
