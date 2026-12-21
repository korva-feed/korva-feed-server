/**
 * Real club colours, for the kit-coloured ring on each player.
 *
 * Built by scripts/build-club-colours.py from each club's own Wikipedia article,
 * reading the home kit parameters in its football-club infobox. Every row in
 * server/club-colours.json carries the article it came from and the date it was
 * checked, so the next person can re-check a colour instead of trusting it.
 *
 * Rules this file keeps:
 *  - no colour is derived from a crest image. The crest's dominant colour is not
 *    the kit colour (Arsenal's crest reads blue), and a wrong ring is worse than
 *    a neutral one.
 *  - a club with no verified row keeps the neutral pair the app already draws.
 *  - a white home shirt uses the club's secondary for the ring, and a club with
 *    no usable secondary gets no row at all.
 */
import { readFileSync } from 'node:fs';
import { normName } from './norm.mjs';

let TABLE = null;

function table() {
  if (TABLE) return TABLE;
  const byId = new Map();
  const byName = new Map();
  try {
    const raw = JSON.parse(readFileSync(new URL('./club-colours.json', import.meta.url), 'utf8'));
    for (const [teamId, row] of Object.entries(raw?.clubs ?? {})) {
      if (!row?.primary) continue;
      const value = { primary: row.primary, alt: row.alt ?? row.primary };
      byId.set(teamId, value);
      if (row.club) byName.set(normName(row.club), value);
    }
  } catch { /* no table means no rings, not a broken boot */ }
  TABLE = { byId, byName };
  return TABLE;
}

/** The verified colour pair for a team, or null when the club has no row. */
export function clubColour(team) {
  if (!team) return null;
  const { byId, byName } = table();
  return byId.get(team.id)
    ?? byName.get(normName(team?.name?.en ?? ''))
    ?? byName.get(normName(team?.name?.ar ?? ''))
    ?? null;
}

/**
 * Set `colors` on every team that has a verified row, in place, and leave the
 * rest untouched. Called where team objects are assembled, so the day feed, the
 * table and the match card all carry the same pair.
 */
export const NEUTRAL_COLOURS = ['#2A3140', '#121722'];

export function applyClubColours(teams) {
  if (!teams || typeof teams !== 'object') return teams;
  for (const team of Object.values(teams)) {
    const c = clubColour(team);
    // Every club gets a decision, not just the verified ones: a verified club
    // gets its real pair, and a club with no verified row gets the neutral pair.
    // Leaving the old palette in place for the rest would have drawn a confident
    // ring for a colour nobody checked, which is the one thing this must not do.
    team.colors = c ? [c.primary, c.alt] : [...NEUTRAL_COLOURS];
  }
  return teams;
}

/** How many rows the table holds, and what was skipped, for a health check. */
export function clubColourStats() {
  const { byId } = table();
  return { clubs: byId.size };
}
