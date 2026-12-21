/**
 * ESPN's league table: the second source for the big five.
 *
 * football-data.org owns the official table, but the free tier is ten requests
 * a minute for the whole account and the day feed spends most of it. When the
 * vendor answers 429, the table tab had nothing to show for a league that is
 * being played - the app drew "no table for this competition", which is a lie
 * about the Premier League.
 *
 * This reads the standings behind ESPN's own soccer pages, the same site API the
 * server already uses for the live timeline: no key, no signup. It is not a
 * documented, licensed API, so it is a fallback only, everything it returns is
 * checked before it is used, and every failure falls back to the honest sentence
 * rather than to a half table.
 *
 * Checks, in the order they run:
 *
 *  1. the season has to be the one we asked for (the payload carries it);
 *  2. the table has to be a league's table, not a stray group list;
 *  3. most of its clubs have to be clubs the app already holds. A table whose
 *     clubs are mostly unknown is a table for another competition, and drawing
 *     it under this heading would put the wrong names in the right places.
 *
 * Rows are pointed at the app's own team ids (`pl-402`, ...), so a row opens the
 * same club screen a fixture row opens, with the bundled crest and the Arabic
 * name the app already has.
 */
import { vendorSignal } from './timeout.mjs';
import { canonicalClub, clubIndex, makeTeam } from './standings.mjs';

/** ESPN's site API root for league tables (not the scoreboard path). */
export const ESPN_STANDINGS_BASE = 'https://site.api.espn.com/apis/v2/sports/soccer';

/** Our competition id -> ESPN's league slug. Same map the timeline uses. */
export const ESPN_TABLE_LEAGUES = { pl: 'eng.1', pd: 'esp.1', sa: 'ita.1', bl1: 'ger.1', fl1: 'fra.1' };

// A name is never null in one language while it exists in the other: the app
// draws the Arabic cell first, and a null there is an empty name on screen.
const L = (ar, en) => ({ ar: ar ?? en ?? '', en: en ?? ar ?? '' });

/** A table changes at most once a matchday: the payload is kept for six hours. */
const TTL_MS = 6 * 60 * 60_000;
const payloads = new Map();

/** Test hook: forget every payload. */
export function resetEspnTables() {
  payloads.clear();
}

const norm = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const statOf = (entry, name) => {
  const hit = (entry?.stats ?? []).find((s) => s?.name === name);
  return num(hit?.value ?? hit?.displayValue);
};

/** One club's id in the app, from the name ESPN gives it. */
function resolveTeamId(name, index, pool) {
  const canon = canonicalClub(name);
  if (index.has(canon)) return index.get(canon);
  // ESPN spells clubs its own way ("Brighton & Hove Albion" against our
  // "Brighton"), so a whole-name key misses. Token overlap finds those, and the
  // threshold keeps "Manchester United" off "Manchester City".
  const words = new Set(norm(name).split(' ').filter((w) => w.length > 2));
  if (!words.size) return null;
  let best = null;
  let bestScore = 0;
  for (const t of pool) {
    const other = new Set(norm(t?.name?.en).split(' ').filter((w) => w.length > 2));
    if (!other.size) continue;
    let hits = 0;
    for (const w of words) if (other.has(w)) hits += 1;
    const score = hits / Math.min(words.size, other.size);
    if (hits && score > bestScore) {
      bestScore = score;
      best = t.id;
    }
  }
  return bestScore >= 0.6 ? best : null;
}

/**
 * One competition's table from ESPN, in the shape the app draws.
 *
 * `teams` is the app's own club map for the competition (the one the fixtures
 * carry); it is what a row is pointed at. Returns null when the payload fails a
 * check, so the caller keeps looking instead of showing something wrong.
 */
export function mapEspnTable(payload, { code, teams = {}, country = L('', ''), season = null } = {}) {
  const asked = num(season);
  const got = num(payload?.season?.year);
  if (asked && got && asked !== got) return null;

  const groups = Array.isArray(payload?.children) && payload.children.length
    ? payload.children.map((c) => c?.standings).filter(Boolean)
    : [payload?.standings].filter(Boolean);
  const entries = groups.flatMap((g) => (Array.isArray(g?.entries) ? g.entries : []));
  if (entries.length < 6) return null;

  const pool = Object.values(teams ?? {}).filter(Boolean);
  const index = clubIndex(teams);
  const out = {};
  const table = [];
  let matched = 0;

  for (const entry of entries) {
    const name = entry?.team?.displayName ?? entry?.team?.name ?? entry?.team?.shortDisplayName;
    if (!name) continue;
    let teamId = resolveTeamId(name, index, pool);
    if (teamId) matched += 1;
    else {
      // A club the app has never held is still a club in this table: it gets an
      // id of its own, the Arabic name the alias table knows and ESPN's crest,
      // rather than being dropped from the standings.
      teamId = `${code}-espn-${entry.team.id ?? norm(name).replace(/\s+/g, '-')}`;
      if (!out[teamId]) {
        out[teamId] = makeTeam({
          id: teamId, leagueId: code, name, country,
          crestUrl: entry.team.logos?.[0]?.href ?? undefined,
          glyph: Object.keys(out).length,
        });
      }
    }
    const played = statOf(entry, 'gamesPlayed');
    const won = statOf(entry, 'wins');
    const drawn = statOf(entry, 'ties');
    const lost = statOf(entry, 'losses');
    const points = statOf(entry, 'points');
    if (played === null && points === null) continue;
    table.push({
      teamId,
      played: played ?? (won ?? 0) + (drawn ?? 0) + (lost ?? 0),
      won: won ?? 0,
      drawn: drawn ?? 0,
      lost: lost ?? 0,
      gf: statOf(entry, 'pointsFor') ?? 0,
      ga: statOf(entry, 'pointsAgainst') ?? 0,
      points: points ?? (won ?? 0) * 3 + (drawn ?? 0),
      form: [],
    });
  }

  // A table whose clubs are mostly strangers is a table for another competition.
  if (pool.length && matched / Math.max(1, table.length) < 0.5) return null;
  if (table.length < 6) return null;
  return { table, teams: out };
}

/**
 * One competition's table payload from ESPN, cached six hours.
 *
 * Throws when ESPN cannot answer, which the caller treats as "this source has
 * nothing" - never as "this competition has no table".
 */
export async function fetchEspnStandings(code, { season, fetchImpl = fetch, force = false } = {}) {
  const slug = ESPN_TABLE_LEAGUES[code];
  if (!slug) throw new Error(`espn has no table for ${code}`);
  const key = `${slug}:${season ?? ''}`;
  const hit = payloads.get(key);
  if (hit && !force && Date.now() - hit.at < TTL_MS) return hit.body;
  const query = season ? `?season=${encodeURIComponent(season)}` : '';
  const res = await fetchImpl(`${ESPN_STANDINGS_BASE}/${slug}/standings${query}`, {
    headers: { accept: 'application/json' },
    signal: vendorSignal(),
  });
  if (!res.ok) throw new Error(`espn ${res.status}`);
  const body = await res.json();
  payloads.set(key, { at: Date.now(), body });
  return body;
}
