/**
 * A second source for a top-scorer list, when the one that owns the league will
 * not answer.
 *
 * GOAL owns the Egyptian and Saudi scorer lists, and when its key is throttled
 * the tab goes empty for a league that is being played - a visible hole that
 * reads as a bug.
 *
 * This reads tifo.elyoxe.com, an open JSON API with no key, no signup and CORS
 * open for reading. It publishes one competition file with a `goals` list that
 * carries the player, the club (with its Arabic name and crest), the goal count,
 * the appearances and the minutes, and it says which upstream it came from.
 *
 * It is a FALLBACK and it is checked before it is used:
 *
 *  1. the list has to be long enough to be a league's scorer list at all;
 *  2. the goal counts have to be non-increasing down the list, because a list
 *     that disagrees with its own order is a broken list;
 *  3. most of its clubs have to be clubs the league table already holds. A list
 *     whose clubs are mostly unknown is a list for another competition or
 *     another season, and showing it would put the wrong names under the right
 *     heading.
 *
 * Failing any of those, the tab stays empty and says why. A fallback that cannot
 * be verified is not used.
 */
import { clubIndex, canonicalClub } from './standings.mjs';
import { vendorSignal } from './timeout.mjs';

export const TIFO_BASE = 'https://tifo.elyoxe.com/v1';

/** The competitions this source can answer for, by the app's league key. */
export const TIFO_COMPS = { egy: 519, ksa: 536 };

/** The goals list from one competition's stats file. */
export async function fetchTifoScorers(compId, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${TIFO_BASE}/comp/${encodeURIComponent(compId)}/stats.json`, {
    headers: { accept: 'application/json' },
    signal: vendorSignal(),
  });
  if (!res.ok) throw new Error(`tifo ${res.status}`);
  const body = await res.json();
  const rows = Array.isArray(body?.lists?.goals) ? body.lists.goals : [];
  return { rows, season: body?.season ?? null, source: body?.source ?? null, generated: body?.generated ?? null };
}

/**
 * Check the list against the table we already hold, then map it into the app's
 * scorer rows. Returns `{ scorers, rejected }`: a rejected list comes back empty
 * with the reason, so the route can say why the tab is empty instead of showing
 * something unverifiable.
 */
export function mapTifoScorers(rows, { teams = {}, minRows = 5, minClubMatch = 0.6 } = {}) {
  const list = (Array.isArray(rows) ? rows : []).filter((r) => r?.player?.name && r?.team?.name);
  if (list.length < minRows) return { scorers: [], rejected: 'too-few-rows' };

  let previous = Infinity;
  for (const r of list) {
    const goals = Number(r.value);
    if (!Number.isFinite(goals)) return { scorers: [], rejected: 'goal-count-not-a-number' };
    if (goals > previous) return { scorers: [], rejected: 'list-out-of-order' };
    previous = goals;
  }

  const clubs = clubIndex(teams);
  const known = list.filter((r) => clubs.get(canonicalClub(r.team.name)) || clubs.get(canonicalClub(r.team.name_ar ?? '')));
  if (known.length / list.length < minClubMatch) {
    return { scorers: [], rejected: 'clubs-do-not-match-the-table', matched: known.length, of: list.length };
  }

  const scorers = list.map((r) => {
    const name = String(r.player.name);
    const teamName = String(r.team.name);
    const teamId = clubs.get(canonicalClub(teamName)) ?? clubs.get(canonicalClub(r.team.name_ar ?? '')) ?? '';
    return {
      playerId: `tifo-${r.player.id ?? name}`,
      name: { ar: r.player.name_ar ?? name, en: name },
      teamId,
      goals: Number(r.value) || 0,
      assists: 0,
      apps: Number(r.matches) || 0,
      minutes: Number(r.minutes) || 0,
      ...(r.team.logo ? { crestUrl: r.team.logo } : {}),
    };
  });
  return { scorers, rejected: null };
}

/** One competition's scorers, checked. `null` when the source cannot be used. */
export async function tifoScorersFor(key, teams, { fetchImpl = fetch } = {}) {
  const compId = TIFO_COMPS[key];
  if (!compId) return null;
  try {
    const { rows, season, source, generated } = await fetchTifoScorers(compId, { fetchImpl });
    const { scorers, rejected } = mapTifoScorers(rows, { teams });
    if (rejected) return { scorers: [], rejected, season, source, generated };
    // The card shows a top-20 list. The file carries the whole league (153 rows
    // for Egypt), and every row costs a photo lookup downstream, which turned a
    // fallback into a thirteen-second request.
    return { scorers: scorers.slice(0, 20), rejected: null, season, source, generated, total: scorers.length };
  } catch (e) {
    return { scorers: [], rejected: `tifo unavailable: ${String(e?.message ?? e)}` };
  }
}
