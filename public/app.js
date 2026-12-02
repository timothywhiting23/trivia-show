/**
 * Trivia Game client: one screen at a time, driven entirely by server state.
 * Actions go over HTTP (simple, testable); state is pushed over the WebSocket
 * and re-fetched on reconnect, tab focus, and a slow poll as a safety net.
 */
import { sound } from '/audio.js';

const $ = (id) => document.getElementById(id);
const LS_PID = 'trivia.pid';
const LS_NAME = 'trivia.name';
const LS_MUTED = 'trivia.muted';

/* --------------------------------------------------------------------- identity */

function randomId() {
  const bytes = new Uint8Array(14);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 22);
}

let playerId = localStorage.getItem(LS_PID);
if (!playerId || !/^[A-Za-z0-9_-]{6,64}$/.test(playerId)) {
  playerId = randomId();
  localStorage.setItem(LS_PID, playerId);
}
let myName = localStorage.getItem(LS_NAME) || '';
let state = null;
let clockOffset = 0;
let currentScreen = '';
let ws = null;
let wsOpen = false;
let reconnectDelay = 300;
let reconnectTimer = null;
let pollTimer = null;
let rafId = null;
let lastTickSecond = null;
let countdownSoundKey = null;
let revealKey = null;
const revealTimers = [];
let guessTimer = null;
let guessSending = false;

/* ------------------------------------------------------------------------- utils */

function fmt(n, decimals = 2) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  const value = Math.round(Number(n) * 10 ** decimals) / 10 ** decimals;
  return value.toLocaleString('en-US', { maximumFractionDigits: decimals });
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

let toastTimer = null;
function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

function showScreen(name) {
  if (currentScreen === name) return;
  currentScreen = name;
  for (const id of ['screen-join', 'screen-lobby', 'screen-play', 'screen-reveal']) {
    $(id).classList.toggle('active', id === `screen-${name}`);
  }
  window.scrollTo({ top: 0, behavior: 'auto' });
}

/* ------------------------------------------------------------------------ confetti */

const confetti = (() => {
  const canvas = $('confetti');
  const ctx = canvas.getContext('2d');
  let particles = [];
  let running = false;
  const colors = ['#0047ff', '#ffd700', '#ff2020', '#ff8500', '#39ff14', '#ffffff'];

  function resize() {
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.floor(window.innerWidth * dpr);
    canvas.height = Math.floor(window.innerHeight * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  resize();
  window.addEventListener('resize', resize);

  function spawn(count = 150) {
    const w = window.innerWidth;
    for (let i = 0; i < count; i++) {
      particles.push({
        x: w * (0.15 + Math.random() * 0.7),
        y: window.innerHeight * (0.2 + Math.random() * 0.25),
        vx: (Math.random() - 0.5) * 7,
        vy: -4 - Math.random() * 8,
        size: 5 + Math.random() * 8,
        rot: Math.random() * Math.PI,
        vr: (Math.random() - 0.5) * 0.3,
        color: colors[(Math.random() * colors.length) | 0],
        life: 120 + Math.random() * 90,
        shape: Math.random() > 0.5 ? 'rect' : 'circle',
      });
    }
    if (!running) { running = true; requestAnimationFrame(frame); }
  }

  function frame() {
    const h = window.innerHeight;
    ctx.clearRect(0, 0, window.innerWidth, h);
    particles = particles.filter((p) => p.life > 0 && p.y < h + 60);
    for (const p of particles) {
      p.vy += 0.22;
      p.vx *= 0.995;
      p.x += p.vx;
      p.y += p.vy;
      p.rot += p.vr;
      p.life -= 1;
      ctx.save();
      ctx.globalAlpha = Math.min(1, p.life / 40);
      ctx.translate(p.x, p.y);
      ctx.rotate(p.rot);
      ctx.fillStyle = p.color;
      if (p.shape === 'rect') ctx.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2);
      else { ctx.beginPath(); ctx.arc(0, 0, p.size / 2.6, 0, Math.PI * 2); ctx.fill(); }
      ctx.restore();
    }
    if (particles.length) requestAnimationFrame(frame);
    else { running = false; ctx.clearRect(0, 0, window.innerWidth, h); }
  }

  return { burst: spawn, stop() { particles = []; ctx.clearRect(0, 0, window.innerWidth, window.innerHeight); } };
})();

/* ------------------------------------------------------------------- audio state */

const soundToggle = $('soundToggle');
function readMuted() { return localStorage.getItem(LS_MUTED) === '1'; }
function applySoundUI() {
  const muted = readMuted();
  sound.muted = muted;
  soundToggle.setAttribute('aria-pressed', String(muted));
  $('soundText').textContent = muted ? 'muted' : 'sound';
  soundToggle.firstChild.textContent = muted ? '🔇 ' : '🔈 ';
}
applySoundUI();
soundToggle.addEventListener('click', () => {
  const next = !readMuted();
  localStorage.setItem(LS_MUTED, next ? '1' : '0');
  sound.setMuted(next);
  applySoundUI();
  if (!next) { sound.unlock(); sound.blip(true); }
});
document.addEventListener('pointerdown', () => sound.unlock(), { once: true });

/* ------------------------------------------------------------------- connection */

function setConn(up) {
  wsOpen = up;
  $('connDot').classList.toggle('down', !up);
  $('connText').textContent = up ? 'live' : 'sync';
}

function connectWS() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  let socket;
  try {
    socket = new WebSocket(`${proto}://${location.host}/ws`);
  } catch {
    scheduleReconnect();
    return;
  }
  ws = socket;
  socket.addEventListener('open', () => {
    reconnectDelay = 300;
    setConn(true);
    sendHello();
    const st = state;
    if (!st) fetchState().then((s) => s && applyState(s));
  });
  socket.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'state' && msg.state) applyState(msg.state);
    else if (msg.type === 'hello' && msg.state) applyState(msg.state);
    else if (msg.type === 'pong') syncClock(msg.serverNow);
    else if (msg.type === 'error') {
      if (msg.code === 'name_taken') { showJoinScreen(msg.error); }
      else if (msg.code === 'not_joined') { rejoinSoon(true); }
      else toast(msg.error || 'Server said no.');
    } else if (msg.type === 'action_error') toast(msg.error || 'That did not work.');
  });
  socket.addEventListener('close', () => {
    setConn(false);
    if (ws === socket) ws = null;
    scheduleReconnect();
  });
  socket.addEventListener('error', () => { try { socket.close(); } catch { /* ignore */ } });
}

/** Tell the open socket who we are. Must happen after every (re)connect. */
function sendHello() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (!myName) return;
  ws.send(JSON.stringify({ type: 'hello', playerId, name: myName }));
}

let rejoinAt = 0;
let rejoinInFlight = false;
/**
 * The socket does not know us yet (page freshly loaded, or the server restarted
 * and forgot the lobby). Re-register once — never in a loop: an unthrottled
 * rejoin here hammers the API and starves every other request on the page.
 */
function rejoinSoon(force = false) {
  const now = Date.now();
  if (rejoinInFlight) return;
  if (!force && now - rejoinAt < 2500) return;
  rejoinAt = now;
  rejoinInFlight = true;
  act('/api/join', { name: myName })
    .then((res) => {
      rejoinInFlight = false;
      if (res.ok) sendHello();
      else if (res.error) showJoinScreen(res.error);
    })
    .catch(() => { rejoinInFlight = false; });
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => {
    connectWS();
  }, reconnectDelay);
  reconnectDelay = Math.min(8000, Math.round(reconnectDelay * 1.7));
}

function syncClock(serverNow) {
  if (typeof serverNow === 'number') clockOffset = serverNow - Date.now();
}

async function fetchState() {
  try {
    const res = await fetch(`/api/state?playerId=${encodeURIComponent(playerId)}`, { cache: 'no-store' });
    const data = await res.json();
    if (data.ok && data.state) return data.state;
  } catch { /* offline */ }
  return null;
}

async function poll() {
  const st = await fetchState();
  if (st) applyState(st);
  if (!wsOpen) connectWS();
}

setInterval(() => { if (!wsOpen) poll(); }, 4000);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    poll();
    if (!wsOpen) connectWS();
  }
});

/* ---------------------------------------------------------------------- actions */

async function act(path, body = {}) {
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ playerId, ...body }),
    });
    const data = await res.json().catch(() => ({ ok: false, error: 'Network hiccup — try again.' }));
    if (!data.ok) {
      toast(data.error || 'That did not work.');
      return data;
    }
    if (data.state) applyState(data.state);
    return data;
  } catch {
    toast('No connection — check your signal.');
    return { ok: false };
  }
}

/* ------------------------------------------------------------------------ join UI */

function showJoinScreen(errorText = '') {
  $('nameInput').value = myName;
  $('joinError').textContent = errorText;
  showScreen('join');
}

$('joinForm').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const name = $('nameInput').value.trim();
  if (!name) { $('joinError').textContent = 'Enter a name to join.'; return; }
  sound.unlock();
  $('joinBtn').disabled = true;
  $('joinError').textContent = '';
  const res = await act('/api/join', { name });
  $('joinBtn').disabled = false;
  if (!res.ok) {
    $('joinError').textContent = res.error || 'Could not join.';
    return;
  }
  myName = name;
  localStorage.setItem(LS_NAME, name);
  sound.blip(true);
  connectWS();
  sendHello();
});

/* ---------------------------------------------------------------------- rendering */

function applyState(next) {
  const previous = state;
  state = next;
  syncClock(next.serverNow);

  if (!state.me) {
    if (currentScreen !== 'join') {
      if (myName) {
        // our socket may simply not have introduced itself yet; that is cheaper
        // than a join round-trip, and the server answers not_joined -> rejoinSoon
        sendHello();
        rejoinSoon();
      } else {
        showJoinScreen();
      }
    }
    return;
  }

  if (state.me.name && state.me.name !== myName) {
    myName = state.me.name;
    localStorage.setItem(LS_NAME, myName);
  }

  if (state.phase === 'lobby') renderLobby();
  else if (state.phase === 'countdown' || state.phase === 'locked') renderPlay(previous);
  else renderRevealScreen();

  tickCountdown();
}

/* -------------------------------------------------------------------------- lobby */

/** Contestant podiums for the lobby (chips stay for the host roster). */
function renderPodiums(container) {
  const players = state.players || [];
  const pods = players.map((p) => {
    const classes = ['podium'];
    if (p.id === state.me?.id) classes.push('me');
    if (p.isHost) classes.push('host');
    if (!p.online) classes.push('offline');
    const role = p.isHost ? 'Host' : 'Contestant';
    return `<div class="${classes.join(' ')}"><div class="pname">${esc(p.name)}</div><div class="prole">${role}</div></div>`;
  });
  const empties = Math.max(0, 3 - players.length);
  for (let i = 0; i < empties; i++) {
    pods.push('<div class="podium empty"><div class="pname">Open seat</div><div class="prole">waiting</div></div>');
  }
  container.innerHTML = pods.join('');
}

function playerChips(container, { showSubmitted = false } = {}) {
  const players = state.players || [];
  container.innerHTML = players
    .map((p) => {
      const classes = ['chip'];
      if (p.id === state.me?.id) classes.push('me');
      if (p.isHost) classes.push('host');
      if (!p.online) classes.push('offline');
      if (showSubmitted && p.submitted && !p.isHost) classes.push('done');
      const tag = p.isHost ? '<span class="tag">host</span>' : (showSubmitted && p.submitted ? '<span class="tag">in</span>' : '');
      return `<span class="${classes.join(' ')}"><span class="dot"></span><span class="nm">${esc(p.name)}</span>${tag}</span>`;
    })
    .join('');
}

function renderLobby() {
  showScreen('lobby');
  const hostName = state.hostName;
  const iAmHost = state.me?.isHost;

  $('lobbyStatusText').textContent = hostName
    ? (state.hostOnline ? `${hostName} is hosting` : `${hostName} is hosting`)
    : 'Standby — waiting for host';
  $('lobbyStatus').className = `status${hostName ? ' warm' : ''}`;

  $('lobbyHeadline').textContent = iAmHost
    ? 'You’re on the mic'
    : hostName
      ? 'The host is ready'
      : 'The stage is set';

  $('lobbySub').innerHTML = iAmHost
    ? 'Everyone here will see the countdown the moment you start.'
    : hostName
      ? `${esc(hostName)} has the questions. Get your guessing finger ready.`
      : 'Anyone can host. Tap “Host game” when everyone is here.';

  $('lobbyCount').textContent = `· ${state.players.length}`;
  renderPodiums($('lobbyPlayers'));

  const claimCard = $('hostClaimCard');
  claimCard.hidden = Boolean(hostName);
  $('hostBtn').disabled = Boolean(hostName);
  $('hostStartCard').hidden = !iAmHost;

  const last = state.lastRound;
  const wrap = $('lobbySuggestion');
  if (last && (last.winners || []).length) {
    const winners = last.winners.join(' & ');
    const winnerPlayer = (state.players || []).find(
      (p) => p.name.toLowerCase() === String(last.winners[0]).toLowerCase(),
    );
    const canPass = iAmHost && winnerPlayer && !winnerPlayer.isHost;
    wrap.innerHTML =
      `Last round: <strong>${esc(winners)}</strong> won with ${esc(fmt(last.answer))}` +
      (last.tie ? ' (tie — tiebreaker to decide the host)' : '') +
      `<br>Suggested next host: <strong>${esc(winners)}</strong>` +
      (canPass ? `<br><button class="btn btn-ghost" id="lobbyHandoffBtn" data-target="${esc(winnerPlayer.id)}" type="button">Pass host to ${esc(winnerPlayer.name)}</button>` : '');
  } else if (state.completedRounds > 0) {
    wrap.textContent = `${state.completedRounds} round${state.completedRounds === 1 ? '' : 's'} in the books — see Stats.`;
  } else {
    wrap.textContent = '';
  }

  $('lobbyFooter').textContent = state.completedRounds
    ? `Round ${state.roundId ? '' : ''}${state.completedRounds} complete · winner pays $1 each and hosts next week`
    : 'First round today · winner pays $1 each and hosts next week';

  if (!iAmHost && hostName) {
    const me = state.players.find((p) => p.id === state.me.id);
    if (me && !me.online) { /* no-op */ }
  }
  stopCountdownAudio();
  clearRevealTimers();
  revealKey = null;
}

/* --------------------------------------------------------------------------- play */

function renderPlay(previous) {
  showScreen('play');
  const iAmHost = state.me?.isHost;
  const counting = state.phase === 'countdown';

  $('countdownView').hidden = !counting;
  $('lockedView').hidden = counting;
  $('playerGuessCard').hidden = iAmHost;
  $('hostCountdownCard').hidden = !iAmHost;
  $('hostRosterCard').hidden = !iAmHost;
  if (iAmHost) {
    playerChips($('hostRoster'), { showSubmitted: true });
    const guessers = state.players.filter((p) => !p.isHost);
    $('rosterCount').textContent = `· ${state.submittedCount}/${guessers.length}`;
  }

  if (counting) {
    $('timerLabel').textContent = 'seconds';
    const eligible = state.players.filter((p) => !p.isHost).length;
    $('submittedCount').textContent = String(state.submittedCount);
    $('submittedTotal').textContent = `of ${eligible} in`;

    if (!iAmHost) {
      const input = $('guessInput');
      if (state.me.guess !== null && state.me.guess !== undefined && document.activeElement !== input) {
        input.value = fmt(state.me.guess, 6);
      }
      $('guessBtn').textContent = state.me.submitted ? 'UPDATE MY GUESS' : 'LOCK IT IN';
      if (!state.me.submitted) {
        $('guessNote').textContent = 'Tap the box and type — decimals and negatives are fine.';
        $('guessNote').className = 'saved-flag';
      }
    }

    if (previous?.phase !== 'countdown' || previous?.roundId !== state.roundId) {
      lastTickSecond = null;
      startCountdownAudio();
    }
  } else {
    $('lockedCount').textContent = String(state.submittedCount);
    const myGuess = state.me.guess;
    $('myLockedCard').hidden = iAmHost || myGuess === null || myGuess === undefined;
    if (myGuess !== null && myGuess !== undefined) $('myLockedGuess').textContent = fmt(myGuess, 6);
    $('hostAnswerCard').hidden = !iAmHost;
    $('lockedClaimCard').hidden = !(!iAmHost && !state.hostId);
    $('lockedSub').textContent = iAmHost
      ? 'Type the correct answer and hit submit. The reveal happens automatically on every device.'
      : 'Guesses are in the vault. The host will enter the correct answer.';
    if (iAmHost && previous?.phase === 'countdown') {
      $('answerInput').focus({ preventScroll: true });
    }
    stopCountdownAudio();
    clearRevealTimers();
    revealKey = null;
  }
}

function startCountdownAudio() {
  const key = `${state.roundId}:${state.startedAt}`;
  if (countdownSoundKey === key) return;
  countdownSoundKey = key;
  const remaining = Math.max(0, state.deadline - (Date.now() + clockOffset)) / 1000;
  sound.startCountdown(remaining);
}

function stopCountdownAudio() {
  countdownSoundKey = null;
  sound.stopCountdown();
}

let lastFrameTime = 0;
function tickCountdown() {
  if (rafId) { clearInterval(rafId); rafId = null; }
  if (!state) return;
  if (state.phase !== 'countdown') {
    if (state.phase === 'locked') {
      $('timer')?.classList.remove('urgent', 'tick');
      $('timerWrap')?.classList.remove('urgent');
    }
    return;
  }
  const loop = () => {
    if (!state || state.phase !== 'countdown') { clearInterval(rafId); rafId = null; return; }
    const now = Date.now() + clockOffset;
    const remaining = Math.max(0, state.deadline - now);
    const seconds = Math.ceil(remaining / 1000);
    const timerEl = $('timer');
    if (timerEl) {
      if (timerEl.textContent !== String(seconds)) {
        timerEl.textContent = String(seconds);
        if (seconds > 0 && seconds <= 3) sound.tick(seconds);
        if (lastTickSecond !== seconds) {
          lastTickSecond = seconds;
          timerEl.classList.remove('tick');
          void timerEl.offsetWidth;
          timerEl.classList.add('tick');
        }
      }
      const urgent = remaining <= 5000;
      timerEl.classList.toggle('urgent', urgent);
      $('timerWrap').classList.toggle('urgent', urgent);
      $('timerLabel').textContent = seconds === 1 ? 'second' : 'seconds';
    }
    const total = (state.duration || 25) * 1000;
    const bar = $('progressBar');
    if (bar) bar.style.transform = `scaleX(${Math.max(0, Math.min(1, remaining / total))})`;
    if (remaining <= 0) { clearInterval(rafId); rafId = null; stopCountdownAudio(); }
  };
  // setInterval, not requestAnimationFrame: rAF is frozen in a backgrounded tab,
  // which would leave the clock stuck on whatever second the tab was hidden at
  loop();
  rafId = setInterval(loop, 200);
}

/* ------------------------------------------------------------------------- reveal */

function clearRevealTimers() {
  while (revealTimers.length) clearTimeout(revealTimers.pop());
}

function winnerMarkup() {
  const results = state.results;
  if (!results) return '';
  if (!results.winners.length) {
    return `<div class="winner-banner"><div class="winner-kicker">No guesses</div>
      <div class="winner-name">Nobody guessed</div>
      <div class="winner-sub">The answer was ${esc(fmt(results.answer))}. Run it again!</div></div>`;
  }
  const names = results.winners.map((w) => esc(w.name)).join(' & ');
  const guesses = results.winners.map((w) => fmt(w.guess)).join(' & ');
  const tieNote = results.tie
    ? `<div class="tie-note">Dead heat — ${results.winners.length} guesses are exactly as close. Co-winners: settle the next host with a tiebreaker.</div>`
    : '';
  return `<div class="winner-banner">
      <div class="winner-kicker">${results.tie ? 'Co-winners' : 'Winner'}</div>
      <div class="winner-name">${names}</div>
      <div class="winner-sub">guessed <strong>${guesses}</strong> — off by ${fmt(results.winners[0].distance)}</div>
      ${tieNote}
    </div>`;
}

function rankRow(entry, index) {
  const isMine = state.me && entry.playerId === state.me.id;
  const classes = ['rank-row'];
  if (entry.rank === 1) classes.push('first');
  if (isMine) classes.push('mine');
  return `<div class="${classes.join(' ')}" style="animation-delay:${index * 40}ms">
    <div class="rank-num">${entry.rank}</div>
    <div class="rank-name">${esc(entry.name)}${isMine ? '<span class="you">YOU</span>' : ''}</div>
    <div class="rank-figures"><b>${fmt(entry.guess)}</b>${entry.distance < 1e-9 ? 'exact!' : `off by ${fmt(entry.distance)}`}</div>
  </div>`;
}

function renderRankings() {
  const rows = state.results?.ranked || [];
  const el = $('rankings');
  if (!rows.length) { el.innerHTML = ''; return; }
  el.innerHTML = rows.map(rankRow).join('');
}

let revealComplete = false;

function startRevealSequence() {
  clearRevealTimers();
  confetti.stop();
  revealComplete = false;
  const elapsed = Math.max(0, (Date.now() + clockOffset) - state.revealAt);
  const answerEl = $('revealAnswer');
  answerEl.textContent = '—';
  $('winnerWrap').innerHTML = '';
  $('rankings').innerHTML = '';
  if (sound.muted) sound.muted = readMuted();

  const at = (ms, fn) => revealTimers.push(setTimeout(fn, Math.max(0, ms - elapsed)));

  at(420, () => {
    sound.fanfare();
    rollNumber(answerEl, Number(state.answer));
  });
  at(1250, () => {
    $('winnerWrap').innerHTML = winnerMarkup();
    confetti.burst(140);
  });
  const rows = state.results?.ranked || [];
  if (rows.length) {
    rows.forEach((entry, index) => at(1450 + index * 110, () => {
      if (revealComplete) return;
      $('rankings').insertAdjacentHTML('beforeend', rankRow(entry, 0));
    }));
    at(1450 + rows.length * 110 + 60, () => { revealComplete = true; });
  } else {
    at(1400, () => { $('rankings').innerHTML = '<div class="empty-note">Nobody got a guess in this round.</div>'; });
    at(1460, () => { revealComplete = true; });
  }
}

function rollNumber(el, target) {
  if (!Number.isFinite(target)) { el.textContent = fmt(target); return; }
  const duration = 700;
  const startedAt = performance.now();
  const from = target === 0 ? 0 : Math.min(target, 0) - Math.abs(target) * 0.25;
  const finalText = fmt(target);
  const step = (now) => {
    const t = Math.min(1, (now - startedAt) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = fmt(from + (target - from) * eased, Math.abs(target) < 100 ? 2 : 0);
    if (t < 1 && !document.hidden) requestAnimationFrame(step);
    else el.textContent = finalText;
  };
  // a hidden/backgrounded tab never runs requestAnimationFrame; guarantee the
  // answer still lands, and land it again later in case the tab was throttled
  requestAnimationFrame(step);
  setTimeout(() => { el.textContent = finalText; }, duration + 120);
}

function renderRevealScreen() {
  showScreen('reveal');
  stopCountdownAudio();
  const key = `${state.roundId}:${state.revealAt}`;
  const iAmHost = state.me?.isHost;

  if (revealKey !== key) {
    revealKey = key;
    startRevealSequence();
  } else {
    // late-arriving state (question logged, another player joined): patch quietly
    if (!$('revealAnswer').textContent || $('revealAnswer').textContent === '—') {
      $('revealAnswer').textContent = fmt(state.answer);
    }
    if (!$('winnerWrap').innerHTML) $('winnerWrap').innerHTML = winnerMarkup();
    // only fill the table once the choreography has finished, or a state push
    // mid-animation would fill it and the staggered timers would double it up
    if (revealComplete && !$('rankings').innerHTML) renderRankings();
  }

  $('questionCard').hidden = !iAmHost;
  $('questionInput').value = state.question || '';
  $('revealHostActions').hidden = !iAmHost;
  const hasHost = Boolean(state.hostId);
  $('revealClaimCard').hidden = iAmHost || hasHost;
  $('revealWaiting').hidden = iAmHost || !hasHost;
  $('revealWaiting').textContent = hasHost ? `Waiting for ${state.hostName} to open the next round…` : '';
  const winnerPlayer = state.results?.winners?.length
    ? (state.players || []).find((p) => p.name.toLowerCase() === String(state.results.winners[0].name).toLowerCase())
    : null;
  $('handoffBtn').hidden = !(winnerPlayer && !winnerPlayer.isHost);
  $('handoffBtn').dataset.target = winnerPlayer?.id || '';

  $('revealFooter').textContent = state.results
    ? `${state.completedRounds} round${state.completedRounds === 1 ? '' : 's'} played · winner hosts next week`
    : '';
}

/* ------------------------------------------------------------------- host buttons */

$('hostBtn').addEventListener('click', async () => {
  sound.unlock();
  const res = await act('/api/host');
  if (res.ok) { sound.blip(true); toast('You’re hosting — pick your question.'); }
});
$('startBtn').addEventListener('click', async () => {
  sound.unlock();
  const res = await act('/api/host/start');
  if (res.ok) sound.blip(true);
});
$('releaseBtn').addEventListener('click', () => act('/api/host/release'));
$('cancelRoundBtn').addEventListener('click', () => {
  if (confirm('Cancel this round? Guesses will be discarded.')) act('/api/cancel-round');
});
$('nextRoundBtn').addEventListener('click', () => { sound.blip(true); act('/api/next-round'); });

// A finished round with no host used to be a dead end: anyone can claim the
// host badge and open the lobby from here.
$('takeOverBtn').addEventListener('click', async () => {
  sound.unlock();
  const claim = await act('/api/host');
  if (!claim.ok) return;
  const next = await act('/api/next-round');
  if (next.ok) { sound.blip(true); toast('You’re hosting — start the next round when ready.'); }
});
$('claimRoundBtn').addEventListener('click', async () => {
  sound.unlock();
  const claim = await act('/api/host');
  if (claim.ok) toast('You’re hosting — enter the correct answer.');
});
$('handoffBtn').addEventListener('click', async (ev) => {
  const targetId = ev.currentTarget.dataset.target;
  if (!targetId) return;
  const res = await act('/api/handoff', { targetId });
  if (res.ok) toast('Host badge passed.');
});
$('questionBtn').addEventListener('click', async () => {
  const text = $('questionInput').value.trim();
  const res = await act('/api/question', { text });
  if (res.ok) toast(text ? 'Question saved.' : 'Question cleared.');
});
$('lobbySuggestion').addEventListener('click', async (ev) => {
  const btn = ev.target.closest('#lobbyHandoffBtn');
  if (!btn) return;
  const res = await act('/api/handoff', { targetId: btn.dataset.target });
  if (res.ok) toast('Host badge passed.');
});

/* --------------------------------------------------------------- guess submission */

function validGuessText(text) {
  const t = String(text).trim().replace(/,/g, '');
  return /^-?(\d+(\.\d*)?|\.\d+)$/.test(t);
}

async function sendGuess(explicit = false) {
  const input = $('guessInput');
  const raw = input.value;
  if (!validGuessText(raw)) {
    if (explicit) {
      $('guessNote').textContent = 'Enter a number — digits, minus sign, decimal point.';
      $('guessNote').className = 'saved-flag error';
    }
    return;
  }
  if (guessSending) return;
  guessSending = true;
  const res = await act('/api/guess', { value: raw.trim() });
  guessSending = false;
  const note = $('guessNote');
  if (res.ok) {
    note.textContent = `Saved ${fmt(res.value, 6)} — you can change it until zero.`;
    note.className = 'saved-flag ok';
    sound.blip(true);
  } else {
    note.textContent = res.error || 'Could not save that.';
    note.className = 'saved-flag error';
    sound.blip(false);
  }
}

$('guessInput').addEventListener('input', () => {
  const input = $('guessInput');
  // keep only characters that can form a number so the numeric keypad behaves
  const cleaned = input.value.replace(/[^0-9.,+\-]/g, '');
  if (cleaned !== input.value) input.value = cleaned;
  clearTimeout(guessTimer);
  const note = $('guessNote');
  if (!validGuessText(input.value)) {
    note.textContent = 'Tap the box and type — decimals and negatives are fine.';
    note.className = 'saved-flag';
    return;
  }
  note.textContent = 'Saving…';
  note.className = 'saved-flag';
  guessTimer = setTimeout(() => sendGuess(false), 650);
});

$('guessInput').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') { ev.preventDefault(); clearTimeout(guessTimer); sendGuess(true); }
});
$('guessBtn').addEventListener('click', () => { clearTimeout(guessTimer); sendGuess(true); });

/** Flip the sign of a numeric field (iOS decimal keypads have no minus key). */
function wireSignToggle(inputId, buttonId) {
  const input = $(inputId);
  const button = $(buttonId);
  const sync = () => button.classList.toggle('on', String(input.value).trim().startsWith('-'));
  button.addEventListener('click', () => {
    const raw = input.value.trim();
    if (raw.startsWith('-')) input.value = raw.slice(1);
    else if (raw) input.value = `-${raw}`;
    else input.value = '-';
    sync();
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus({ preventScroll: true });
  });
  input.addEventListener('input', sync);
  sync();
}
wireSignToggle('guessInput', 'signBtn');
wireSignToggle('answerInput', 'answerSignBtn');

/* ---------------------------------------------------------------- answer submission */

$('answerBtn').addEventListener('click', async () => {
  const raw = $('answerInput').value.trim();
  if (!validGuessText(raw)) {
    $('answerNote').textContent = 'Enter the correct number.';
    $('answerNote').className = 'saved-flag error';
    return;
  }
  $('answerBtn').disabled = true;
  const res = await act('/api/answer', { value: raw });
  $('answerBtn').disabled = false;
  if (!res.ok) {
    $('answerNote').textContent = res.error || 'Could not submit.';
    $('answerNote').className = 'saved-flag error';
  }
});
$('answerInput').addEventListener('keydown', (ev) => {
  if (ev.key === 'Enter') { ev.preventDefault(); $('answerBtn').click(); }
});

/* ------------------------------------------------------------------------- boot */

async function boot() {
  const st = await fetchState();
  if (st) applyState(st);
  if (myName) {
    const res = await act('/api/join', { name: myName });
    if (!res.ok) showJoinScreen(res.error || '');
    else { connectWS(); }
  } else {
    showJoinScreen();
  }
  connectWS();
}

boot();

// exposed for on-device audio checks and debugging
window.triviaSound = sound;