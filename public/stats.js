/** Stats page: leaderboard, awards, round history. Read-only. */
const $ = (id) => document.getElementById(id);

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmt(n, decimals = 2) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  const value = Math.round(Number(n) * 10 ** decimals) / 10 ** decimals;
  return value.toLocaleString('en-US', { maximumFractionDigits: decimals });
}

function when(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

async function load() {
  let data;
  try {
    const res = await fetch('/api/stats', { cache: 'no-store' });
    data = await res.json();
  } catch {
    $('liveNote').textContent = 'Could not load stats — check your connection.';
    return;
  }
  if (!data.ok) { $('liveNote').textContent = data.error || 'Could not load stats.'; return; }

  const live = data.live || {};
  $('liveNote').textContent = live.hostName
    ? `Right now: ${live.hostName} is hosting · ${live.players} in the room`
    : `No host right now · ${live.players || 0} in the lobby`;

  const plural = (n, one, many) => (n === 1 ? one : (many || `${one}s`));
  $('totals').innerHTML = `
    <div class="total"><b>${data.totals.rounds}</b><span>${plural(data.totals.rounds, 'round')}</span></div>
    <div class="total"><b>${data.totals.players}</b><span>${plural(data.totals.players, 'player')}</span></div>
    <div class="total"><b>${data.totals.guesses}</b><span>${plural(data.totals.guesses, 'guess', 'guesses')}</span></div>`;

  renderBoard(data.leaderboard);
  renderAwards(data.awards, data.leaderboard);
  renderHistory(data.history);
}

function renderBoard(rows) {
  if (!rows.length) {
    $('boardWrap').innerHTML = '<div class="empty">No rounds yet — play one first.</div>';
    return;
  }
  const medals = ['🥇', '🥈', '🥉'];
  const body = rows
    .map((p, i) => {
      const rank = medals[i] || `${i + 1}`;
      return `<tr class="${i === 0 ? 'leader' : ''}">
        <td><span class="rank">${rank}</span> ${esc(p.name)}</td>
        <td>${p.wins}</td>
        <td>${p.games}</td>
        <td>${p.winPct}%</td>
        <td>${p.currentStreak > 0 ? `${p.currentStreak}🔥` : '—'}</td>
        <td>${p.bestStreak || '—'}</td>
        <td>${p.exacts || '—'}</td>
      </tr>`;
    })
    .join('');
  $('boardWrap').innerHTML = `<table class="board">
    <thead><tr><th>Player</th><th>W</th><th>GP</th><th>Win%</th><th>Now</th><th>Best</th><th>Exact</th></tr></thead>
    <tbody>${body}</tbody></table>
    <p class="helper" style="font-size:0.72rem">W = wins · GP = rounds played · Now = current streak · Best = longest streak · Exact = perfect guesses</p>`;
}

function renderAwards(awards, board) {
  const cards = [];
  if (awards.biggestMiss) {
    cards.push(`<div class="award"><div class="k">Biggest miss</div>
      <div class="v">${esc(awards.biggestMiss.name)}</div>
      <div class="d">guessed ${fmt(awards.biggestMiss.guess)} against ${fmt(awards.biggestMiss.answer)} — off by ${fmt(awards.biggestMiss.distance)}</div></div>`);
  }
  if (awards.exactGuesses?.length) {
    const list = awards.exactGuesses.slice(0, 4)
      .map((g) => `${esc(g.name)} (${fmt(g.answer)})`).join(' · ');
    cards.push(`<div class="award"><div class="k">Dead-on exact guesses</div>
      <div class="v">${awards.exactGuesses.length} bullseye${awards.exactGuesses.length === 1 ? '' : 's'}</div>
      <div class="d">${list}</div></div>`);
  }
  if (awards.longestStreak?.name) {
    cards.push(`<div class="award"><div class="k">Longest winning streak</div>
      <div class="v">${esc(awards.longestStreak.name)}</div>
      <div class="d">${awards.longestStreak.streak} in a row</div></div>`);
  }
  if (awards.sharpest?.name) {
    cards.push(`<div class="award"><div class="k">Sharpest guesser</div>
      <div class="v">${esc(awards.sharpest.name)}</div>
      <div class="d">average miss ${fmt(awards.sharpest.avgDistance)} across ${awards.sharpest.games} rounds</div></div>`);
  }
  if (awards.mostHosted?.name) {
    cards.push(`<div class="award"><div class="k">Most questions asked</div>
      <div class="v">${esc(awards.mostHosted.name)}</div>
      <div class="d">hosted ${awards.mostHosted.hosted} round${awards.mostHosted.hosted === 1 ? '' : 's'}</div></div>`);
  }
  if (!cards.length && board.length) {
    cards.push('<div class="award"><div class="k">Nothing yet</div><div class="v">Play a round</div><div class="d">Awards appear after the first reveal.</div></div>');
  }
  $('awards').innerHTML = cards.join('');
}

function renderHistory(history) {
  if (!history.length) {
    $('history').innerHTML = '<div class="empty">Nothing in the books yet.</div>';
    return;
  }
  $('history').innerHTML = history
    .map((r) => {
      const winners = r.winners.length ? r.winners.join(' & ') : 'nobody';
      const rows = r.rankings
        .map((e) => `<div class="rrow"><div>${e.rank}</div><div class="nm">${esc(e.name)}</div>
          <div class="fig">${fmt(e.guess)} · off ${fmt(e.distance)}</div></div>`)
        .join('');
      return `<details class="round">
        <summary>
          <div class="top"><span class="ans">${fmt(r.answer)}</span><span class="date">${when(r.playedAt)}</span></div>
          <div class="win"><strong>${esc(winners)}</strong>${r.tie ? ' (tie)' : ''} · hosted by ${esc(r.hostName)} · ${r.participants} guess${r.participants === 1 ? '' : 'es'}</div>
          ${r.question ? `<div class="q">“${esc(r.question)}”</div>` : ''}
        </summary>
        <div class="detail">${rows || '<div class="helper">No guesses recorded.</div>'}</div>
      </details>`;
    })
    .join('');
}

load();