/**
 * Egypt's scorer table, summed from the match player stats we are licensed to read.
 *
 * PitchAPI publishes no league leaderboard, but it does publish every player's line for
 * every match. A season's scorers are those lines added up: one request per finished
 * match, summed once, then updated from the matches played since. Nothing here invents a
 * number - a player's goals are the sum of the goals the provider recorded for him, and a
 * match that could not be read is reported rather than counted as a 0-0.
 *
 * The crawl is deliberately slow and off the request path: it walks a few matches at a
 * time and keeps its progress in Postgres, so a deploy resumes instead of restarting.
 */

/** The stat values inside one player's line, by the feed's stable inner key. */
export function playerStats(line) {
  const out = {};
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    const key = String(node.key ?? node.name ?? '').toLowerCase();
    if (key === 'goals' || key === 'assists') {
      const stat = node.stat && typeof node.stat === 'object' ? node.stat : null;
      const raw = node.value ?? node.raw ?? node.total ?? stat?.value ?? stat?.total ?? stat?.raw;
      const n = Number(raw);
      if (Number.isFinite(n) && out[key] === undefined) out[key] = n;
    }
    for (const v of Object.values(node)) walk(v);
  };
  walk(line);
  return out;
}

/**
 * One match's player lines -> per-player goals and assists.
 *
 * The provider lists the players inside `players`; each line carries the player's id and
 * name, which is what the accumulator keys on. A line with no id is skipped rather than
 * guessed at.
 */
export function matchContributions(body) {
  const rows = [];
  const seen = new Set();
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    const player = node.player ?? (node.id && node.name ? node : null);
    if (player?.id && !seen.has(player.id)) {
      const stats = playerStats(node);
      if (stats.goals !== undefined || stats.assists !== undefined) {
        seen.add(player.id);
        rows.push({
          playerId: String(player.id),
          name: String(player.name ?? ''),
          teamId: node.team_id ?? node.team?.id ?? null,
          teamName: node.team?.name ?? null,
          goals: stats.goals ?? 0,
          assists: stats.assists ?? 0,
        });
      }
    }
    for (const [k, v] of Object.entries(node)) {
      if (k === 'player') continue;
      visit(v);
    }
  };
  visit(body);
  return rows;
}

/** Add one match's contributions into the running totals. */
export function addToTotals(totals, rows) {
  const next = { ...totals };
  for (const row of rows) {
    const prev = next[row.playerId] ?? { playerId: row.playerId, name: row.name, teamId: row.teamId, teamName: row.teamName, goals: 0, assists: 0, matches: 0 };
    next[row.playerId] = {
      ...prev,
      name: row.name || prev.name,
      teamId: row.teamId ?? prev.teamId,
      teamName: row.teamName ?? prev.teamName,
      goals: prev.goals + row.goals,
      assists: prev.assists + row.assists,
      matches: prev.matches + 1,
    };
  }
  return next;
}

/** The totals -> the app's scorer rows, ranked by goals then assists. */
export function toScorerRows(totals, { limit = 30 } = {}) {
  return Object.values(totals)
    .filter((p) => p.goals > 0)
    .sort((a, b) => b.goals - a.goals || b.assists - a.assists || String(a.name).localeCompare(String(b.name)))
    .slice(0, limit)
    .map((p, i) => ({
      playerId: p.playerId,
      name: { ar: p.nameAr ?? p.name, en: p.name },
      teamName: (p.teamNameAr ?? p.teamName) ? { ar: p.teamNameAr ?? p.teamName, en: p.teamName ?? p.teamNameAr } : null,
      teamId: p.teamId,
      goals: p.goals,
      assists: p.assists,
      matches: p.matches,
      rank: i + 1,
      photoUrl: null,
    }));
}
