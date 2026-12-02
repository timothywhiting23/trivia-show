/**
 * Statistics are derived from stored rounds on every request — no extra tables to
 * keep in sync, and a hand-corrected row immediately shows up in the numbers.
 */

function keyOf(name) {
  return String(name ?? '').trim().toLowerCase();
}

export function computeStats(rounds, { recentLimit = 25 } = {}) {
  // oldest -> newest for streak math
  const chronological = [...rounds].sort((a, b) => a.id - b.id);
  const players = new Map();

  const ensure = (name) => {
    const key = keyOf(name);
    if (!key) return null;
    if (!players.has(key)) {
      players.set(key, {
        key,
        name: String(name).trim(),
        wins: 0,
        games: 0,
        ties: 0,
        exacts: 0,
        totalDistance: 0,
        bestDistance: null,
        hosted: 0,
        streak: 0,
        bestStreak: 0,
        lastPlayed: null,
        roundsWon: [],
      });
    }
    return players.get(key);
  };

  for (const round of chronological) {
    if (round.hostName) {
      const host = ensure(round.hostName);
      if (host) host.hosted += 1;
    }
    const winnerNames = new Set((round.winners || []).map((w) => keyOf(w.name ?? w)));
    const seen = new Set();
    for (const entry of round.rankings || []) {
      const p = ensure(entry.name);
      if (!p || seen.has(p.key)) continue;
      seen.add(p.key);
      p.name = String(entry.name).trim();     // most recent casing wins
      p.games += 1;
      p.totalDistance += Number(entry.distance) || 0;
      if (p.bestDistance === null || entry.distance < p.bestDistance) p.bestDistance = entry.distance;
      if (entry.distance < 1e-9) p.exacts += 1;
      p.lastPlayed = round.playedAt;
      if (winnerNames.has(p.key)) {
        p.wins += 1;
        if ((round.winners || []).length > 1) p.ties += 1;
        p.streak += 1;
        p.bestStreak = Math.max(p.bestStreak, p.streak);
        p.roundsWon.push({ id: round.id, playedAt: round.playedAt, answer: round.answer, guess: entry.guess });
      } else {
        p.streak = 0;
      }
    }
  }

  const leaderboard = [...players.values()]
    .filter((p) => p.games > 0)   // hosts who never guessed stay out of the standings
    .map((p) => ({
      name: p.name,
      wins: p.wins,
      games: p.games,
      winPct: p.games ? Math.round((p.wins / p.games) * 1000) / 10 : 0,
      exacts: p.exacts,
      hosted: p.hosted,
      currentStreak: p.streak,
      bestStreak: p.bestStreak,
      avgDistance: p.games ? Math.round((p.totalDistance / p.games) * 100) / 100 : null,
      lastPlayed: p.lastPlayed,
    }))
    .sort((a, b) => b.wins - a.wins || b.winPct - a.winPct || b.games - a.games || a.name.localeCompare(b.name));

  // awards
  let biggestMiss = null;
  const exactGuesses = [];
  for (const round of rounds) {
    for (const entry of round.rankings || []) {
      const record = {
        name: entry.name,
        guess: entry.guess,
        answer: round.answer,
        distance: entry.distance,
        playedAt: round.playedAt,
        roundId: round.id,
      };
      if (!biggestMiss || entry.distance > biggestMiss.distance) biggestMiss = record;
      if (entry.distance < 1e-9) exactGuesses.push(record);
    }
  }

  const longestStreak = [...players.values()].reduce(
    (best, p) => (p.bestStreak > (best?.bestStreak ?? 0) ? p : best),
    null,
  );
  const mostHosted = [...players.values()].reduce(
    (best, p) => (p.hosted > (best?.hosted ?? 0) ? p : best),
    null,
  );
  const sharpest = leaderboard
    .filter((p) => p.games >= 2 && p.avgDistance !== null)
    .sort((a, b) => a.avgDistance - b.avgDistance)[0] || null;

  const awards = {
    biggestMiss,
    exactGuesses,
    longestStreak: longestStreak ? { name: longestStreak.name, streak: longestStreak.bestStreak } : null,
    mostHosted: mostHosted ? { name: mostHosted.name, hosted: mostHosted.hosted } : null,
    sharpest: sharpest ? { name: sharpest.name, avgDistance: sharpest.avgDistance, games: sharpest.games } : null,
  };

  const history = [...rounds]
    .sort((a, b) => b.id - a.id)
    .slice(0, recentLimit)
    .map((round) => ({
      id: round.id,
      playedAt: round.playedAt,
      hostName: round.hostName,
      question: round.question || '',
      answer: round.answer,
      participants: round.participants,
      winners: (round.winners || []).map((w) => w.name ?? w),
      tie: (round.winners || []).length > 1,
      rankings: (round.rankings || []).map((e) => ({
        rank: e.rank, name: e.name, guess: e.guess, distance: e.distance,
      })),
    }));

  return {
    totals: {
      rounds: rounds.length,
      players: leaderboard.length,
      guesses: rounds.reduce((sum, r) => sum + (r.participants || 0), 0),
    },
    leaderboard,
    awards,
    history,
    generatedAt: new Date().toISOString(),
  };
}
