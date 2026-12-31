/**
 * Standings and top scorers for one competition, from whichever provider owns it.
 *
 * Three sources, one answer:
 *   football-data.org  /v4/competitions/{code}/standings and /scorers (official table)
 *   GOAL API           /v1/standings/{leagueId} and /v1/leagues/{id}/top-scorers
 *   PitchAPI           no standings endpoint at all: the table is computed from
 *                      the finished fixtures the adapter already holds
 *
 * The app asks one question ("the table and the scorers for this competition")
 * and never has to know which vendor serves it. Team ids are built exactly as
 * the adapters build them, so a row here opens the same club screen a row in the
 * day view opens, and the bundled crests keep working.
 *
 * Everything in this file is pure except the two GOAL fetchers and the cache, so
 * scripts/test-standings.mjs can check the mapping against captured payloads.
 */

import { normName } from './norm.mjs';
import { AR_CLUBS } from './club-names.mjs';
import { AR_NAMES as GOAL_AR_NAMES, CREST_KEYS as GOAL_CREST_KEYS, mapStandings as mapGoalStandings, placeholderClubName } from './goalapi.mjs';

// A name is never null in one language while it exists in the other: the app
// draws the Arabic cell first, and a null there is an empty name on screen.
const L = (ar, en) => ({ ar: ar ?? en ?? '', en: en ?? ar ?? '' });

const PALETTE = [
  ['#D2122E', '#FFFFFF'], ['#0B3D91', '#C9A227'], ['#00843D', '#FFFFFF'], ['#00563F', '#FFFFFF'],
  ['#F5A623', '#111111'], ['#1B3C8C', '#FFFFFF'], ['#0D47A1', '#FFFFFF'], ['#E4002B', '#111111'],
  ['#6A1B9A', '#FFFFFF'], ['#F9A825', '#111111'],
];

/** First defined, non-empty value among several vendor spellings. */
const pick = (o, keys) => keys.map((k) => o?.[k]).find((v) => v !== undefined && v !== null && v !== '');

/** Vendor numbers arrive as strings ("11"), and "Not Started" must not read as 0. */
const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const digits = String(v).replace(/[^0-9.-]/g, '');
  if (digits === '' || digits === '-' || digits === '.') return null;
  const n = Number(digits);
  return Number.isFinite(n) ? n : null;
};

const shortName = (name) => String(name || '')
  .replace(/[^A-Za-z\u0600-\u06FF ]/g, '')
  .split(/\s+/)
  .filter(Boolean)
  .map((w) => w[0])
  .join('')
  .slice(0, 3)
  .toUpperCase();

/**
 * A club, in the same shape the adapters produce. `id` is the provider's own
 * team id prefixed exactly as the day feed prefixes it, which is what keeps a
 * table row and a fixture row pointing at one club.
 */
import { vendorSignal } from './timeout.mjs';
export function makeTeam({ id, leagueId, name, country, crestUrl, crestKey, glyph = 0 }) {
  const n = normName(name);
  return {
    id,
    leagueId,
    name: L(GOAL_AR_NAMES[n] ?? AR_CLUBS[n] ?? name, name),
    short: shortName(name),
    city: country ?? L('', ''),
    colors: PALETTE[glyph % PALETTE.length],
    stadium: L('', ''),
    founded: 0,
    coach: L('', ''),
    glyph: glyph % 20,
    crestKey: crestKey ?? GOAL_CREST_KEYS[n],
    crestUrl: crestUrl || undefined,
  };
}

/**
 * One club, one key.
 *
 * The same club arrives spelled differently from each vendor ("Al Ahly" and
 * "Al Ahly SC", "Arab Contractors" and "Al Mokawloon Al Arab"), and a table
 * built from one provider has to point at the clubs the app already holds from
 * another. The Arabic alias table is the canonical name both spellings resolve
 * to, so it is the key - a club with no alias falls back to its normalised
 * English name.
 */
export function canonicalClub(name) {
  const n = normName(name);
  return GOAL_AR_NAMES[n] ?? AR_CLUBS[n] ?? n;
}

/** Club name -> team id, so a vendor's spelling can find the app's club. */
export function clubIndex(teams) {
  const by = new Map();
  for (const t of Object.values(teams ?? {})) {
    if (!t) continue;
    for (const key of [canonicalClub(t.name?.en), t.name?.ar]) {
      if (key && !by.has(key)) by.set(key, t.id);
    }
  }
  return by;
}

const fdTeamId = (code, teamId) => `${code}-${teamId}`;
const goalTeamId = (key, teamId) => `go-${key}-${teamId}`;
const pitchTeamId = (key, teamId) => `pa-${key}-${teamId}`;

/**
 * football-data.org standings.
 *
 * The payload carries one entry per table type (TOTAL, HOME, AWAY) and, in a
 * group competition, one per group. Only the overall table is what a user means
 * by "the table": TOTAL first, then whatever is there. A group label is kept as
 * the row's stage so a cup renders as groups instead of one merged list.
 */
export function mapFdStandings(code, payload, country = L('', '')) {
  const entries = Array.isArray(payload?.standings) ? payload.standings : [];
  const overall = entries.filter((e) => String(e?.type ?? 'TOTAL').toUpperCase() === 'TOTAL');
  const teams = {};
  const table = [];
  for (const entry of overall.length ? overall : entries) {
    const group = entry?.group ?? null;
    for (const r of entry?.table ?? []) {
      const vendorId = r?.team?.id;
      if (vendorId === undefined || vendorId === null) continue;
      const id = fdTeamId(code, vendorId);
      if (!teams[id]) {
        teams[id] = makeTeam({
          id, leagueId: code,
          name: r.team.name ?? r.team.shortName ?? String(vendorId),
          country,
          crestUrl: r.team.crest ?? r.team.crestURI ?? undefined,
          glyph: Object.keys(teams).length,
        });
      }
      const played = num(r.playedGames) ?? 0;
      table.push({
        teamId: id,
        played,
        won: num(r.won) ?? 0,
        drawn: num(r.draw) ?? 0,
        lost: num(r.lost) ?? 0,
        gf: num(r.goalsFor) ?? 0,
        ga: num(r.goalsAgainst) ?? 0,
        points: num(r.points) ?? 0,
        form: String(r.form ?? '').split(',').map((s) => s.trim()).filter(Boolean).slice(-5),
        ...(group ? { stage: L(String(group), String(group)) } : {}),
      });
    }
  }
  // A table with every number at zero is a season that has not started; the app
  // says so instead of drawing eighteen 0-0 rows. Order is the vendor's own.
  return { table, teams };
}

/** football-data.org scorers -> the app's ScorerRow, with the club attached. */
export function mapFdScorers(code, payload, teams, country = L('', '')) {
  const rows = Array.isArray(payload?.scorers) ? payload.scorers : [];
  const scorers = [];
  for (const s of rows) {
    const player = s?.player ?? {};
    const team = s?.team ?? {};
    const name = player.name ?? s?.playerName ?? '';
    if (!name) continue;
    const teamId = team.id !== undefined && team.id !== null ? fdTeamId(code, team.id) : null;
    if (teamId && !teams[teamId] && team.name) {
      teams[teamId] = makeTeam({
        id: teamId, leagueId: code, name: team.name, country,
        crestUrl: team.crest ?? team.crestURI ?? undefined, glyph: Object.keys(teams).length,
      });
    }
    // The provider's own position word ("Offence", "Midfield", "Centre-Forward"),
    // passed through as it sent it. It is not translated here: the app labels it,
    // and a word we do not recognise is left as the provider wrote it rather than
    // mapped onto a guess.
    const position = player.position ?? s?.position ?? null;
    scorers.push({
      playerId: `${code}-p${player.id ?? normName(name)}`,
      name: L(name, name),
      teamId: teamId ?? '',
      goals: num(s.goals) ?? 0,
      assists: num(s.assists) ?? 0,
      apps: num(s.playedMatches) ?? 0,
      ...(position ? { position } : {}),
      ...(player.shirtNumber !== undefined && player.shirtNumber !== null ? { shirtNumber: num(player.shirtNumber) } : {}),
    });
  }
  return scorers;
}

/**
 * GOAL API standings.
 *
 * mapStandings() already knows this vendor's quirks (overallLeague* keys, string
 * numbers, the same club repeated across stages), but it drops any row whose
 * club the fixtures never introduced. Standings are the first thing a user opens,
 * so the clubs are built from the table itself instead of waiting for a fixture
 * to name them.
 */
export function mapGoalTable(key, rows, def, country = L('', '')) {
  const teams = {};
  for (const r of Array.isArray(rows) ? rows : []) {
    const team = r?.team && typeof r.team === 'object' ? r.team : null;
    const vendorId = r?.teamId ?? team?.id ?? r?.id;
    const name = r?.teamName ?? r?.name ?? team?.name;
    if (vendorId === undefined || vendorId === null || !name) continue;
    const id = goalTeamId(key, vendorId);
    if (teams[id]) continue;
    const crestUrl = pick(r, ['teamLogo', 'teamBadge', 'teamImage', 'logo', 'badge']) ?? team?.logo ?? team?.badge;
    // The table builds its own club records, so a club the vendor leaves
    // unnamed was still arriving here as "Team FC" beside its own badge.
    teams[id] = makeTeam({
      id, leagueId: `go-${key}`, name: placeholderClubName(crestUrl) ?? name, country,
      crestUrl,
      glyph: Object.keys(teams).length,
    });
  }
  const table = mapGoalStandings(key, rows, teams, def);
  return { table, teams };
}

/**
 * GOAL API top scorers (GET /v1/leagues/:id/top-scorers).
 *
 * The response shape was not captured when this was written, so the reader
 * accepts the spellings a scorers list usually uses rather than one guess: the
 * player may be a name, a nested object, or a `player` field; goals may sit
 * under goals / totalGoals / overallLeagueGoals; the club may be an id, a name
 * or an object. A row with no readable name is skipped, never invented.
 */
export function mapGoalScorers(key, payload, teams, country = L('', '')) {
  const rows = unwrapScorers(payload);
  const scorers = [];
  const clubs = clubIndex(teams);
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const player = r.player && typeof r.player === 'object' ? r.player : null;
    const team = r.team && typeof r.team === 'object' ? r.team : null;
    const name = pick(r, ['playerName', 'player_name', 'name', 'fullName', 'full_name'])
      ?? pick(player ?? {}, ['name', 'fullName', 'full_name', 'displayName'])
      ?? (typeof r.player === 'string' ? r.player : '');
    if (!name) continue;
    const vendorTeam = r.teamId ?? r.team_id ?? team?.id ?? (typeof r.team === 'string' ? r.team : null);
    const teamName = pick(r, ['teamName', 'team_name']) ?? team?.name ?? '';
    // The vendor's own id when the table already holds that club, otherwise the
    // club the table knows under this name. A scorers row naming only the club
    // ("Al Nassr") must still land on the club the table drew.
    let teamId = vendorTeam !== null && vendorTeam !== undefined ? goalTeamId(key, vendorTeam) : '';
    if ((!teamId || !teams[teamId]) && teamName) {
      teamId = clubs.get(canonicalClub(teamName)) ?? teamId;
    }
    if (!teamId && teamName) teamId = goalTeamId(key, normName(teamName));
    if (teamId && !teams[teamId] && teamName) {
      const crestUrl = pick(r, ['teamLogo', 'teamBadge']) ?? team?.logo ?? team?.badge;
      teams[teamId] = makeTeam({
        id: teamId, leagueId: `go-${key}`, name: placeholderClubName(crestUrl) ?? teamName, country,
        crestUrl,
        glyph: Object.keys(teams).length,
      });
    }
    scorers.push({
      playerId: `go-${key}-p${r.playerId ?? r.player_id ?? player?.id ?? normName(name)}`,
      name: L(name, name),
      teamId,
      goals: num(pick(r, ['goals', 'totalGoals', 'overallLeagueGoals', 'goalsScored', 'goal', 'value'])) ?? 0,
      assists: num(pick(r, ['assists', 'totalAssists', 'overallLeagueAssists', 'assist'])) ?? 0,
      apps: num(pick(r, ['matchesPlayed', 'played', 'appearances', 'apps', 'gamesPlayed', 'games', 'overallLeaguePlayed', 'matches', 'totalMatches'])) ?? 0,
    });
  }
  // Highest scorer first; the vendor order is trusted when it already agrees.
  return scorers.sort((a, b) => b.goals - a.goals || b.assists - a.assists);
}

/** A scorers response may be a bare array or wrapped in one of several keys. */
export function unwrapScorers(body) {
  if (Array.isArray(body)) return body;
  if (!body || typeof body !== 'object') return [];
  for (const key of ['data', 'scorers', 'topScorers', 'players', 'response', 'items', 'results']) {
    const v = body[key];
    if (Array.isArray(v)) return v;
    if (v && typeof v === 'object') {
      for (const inner of ['scorers', 'topScorers', 'data', 'items', 'players']) {
        if (Array.isArray(v[inner])) return v[inner];
      }
    }
  }
  return [];
}

/** GOAL top scorers for one competition. */
export async function fetchGoalTopScorers(vendorId, apiKey) {
  const res = await fetch(`https://api.goal-api.com/v1/leagues/${encodeURIComponent(vendorId)}/top-scorers`, {
    headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
    signal: vendorSignal(),
  });
  if (!res.ok) throw new Error(`goal-api scorers ${res.status}`);
  return res.json();
}

/**
 * Standings cache.
 *
 * A table changes when a matchday ends, not between two taps, and the
 * football-data.org free tier allows 10 calls a minute: one entry per
 * competition per ten minutes keeps a person scrolling a league well inside it.
 * A failed rebuild keeps the last good table and marks it stale rather than
 * blanking a screen that worked a minute ago.
 */
export function createStandingsCache({ ttlMs = 10 * 60_000, now = () => Date.now(), store = null, prefix = 'standings:v1' } = {}) {
  const state = new Map();
  const inflight = new Map();
  // A table built before a restart is still a table. Without this, every deploy emptied
  // the memory cache and the first readers of a table got "being prepared" until a build
  // finished - which on a free instance is longer than the route's wait, so a restart cost
  // a few minutes of 503 on a route the app draws. The stored copy is served, marked
  // stale, while the rebuild runs behind it.
  const persist = (key, entry) => {
    if (!store) return;
    // The store keeps the body and its own write time; wrapping it again produced a
    // body-shaped body that answered a table request with nothing, which is worse than
    // no store at all.
    store.write(`${prefix}:${key}`, entry.body).catch(() => {});
  };
  async function restore(key) {
    if (!store) return null;
    const saved = await store.read(`${prefix}:${key}`).catch(() => null);
    const body = saved?.body ?? null;
    if (!body || typeof body !== 'object') return null;
    // Only a body that is a table or a scorers list is usable. A row written by an
    // earlier version in a different shape is ignored rather than served.
    if (!Array.isArray(body.table) && !Array.isArray(body.scorers) && !Array.isArray(body.rows)) return null;
    const at = saved?.updatedAt ? Date.parse(saved.updatedAt) : NaN;
    const entry = { at: Number.isFinite(at) ? at : 0, body };
    state.set(key, entry);
    return entry;
  }
  async function get(key, loader, { force = false, ttlMs: entryTtlMs } = {}) {
    let s = state.get(key);
    if (!s && !force) s = await restore(key);
    const t = now();
    const ttl = entryTtlMs ?? ttlMs;
    if (s && !force && t - s.at < ttl) return { ...s.body, cached: true, stale: false };
    // Expired but present: the reader gets the table we have, marked stale, and
    // the rebuild happens behind them. A ten-minute expiry used to mean a
    // twenty-second wait - and, once the wait was capped, a "try again" - every
    // time a table aged out. A table that exists is never withheld.
    if (s && !force) {
      if (!inflight.has(key)) {
        const run = (async () => {
          try {
            const body = await loader();
            state.set(key, { at: now(), body });
            persist(key, { at: now(), body });
            return body;
          } catch {
            return s.body;
          } finally {
            inflight.delete(key);
          }
        })();
        run.catch(() => {});
        inflight.set(key, run);
      }
      return { ...s.body, cached: true, stale: true, revalidating: true };
    }
    if (inflight.has(key)) return inflight.get(key);
    const run = (async () => {
      try {
        const body = await loader();
        state.set(key, { at: now(), body });
        persist(key, { at: now(), body });
        return { ...body, cached: false, stale: false };
      } catch (e) {
        if (s) return { ...s.body, cached: true, stale: true, error: String(e?.message ?? e) };
        throw e;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, run);
    return run;
  }
  return { get, _state: state };
}

/**
 * A gate for the football-data.org free tier (10 requests a minute).
 *
 * The day feed already spends that budget in one burst, so a standings request
 * must not pile on top of it: calls are spaced out and capped per window, and a
 * request that has to wait is still answered inside the app's timeout because
 * the result is cached for ten minutes afterwards.
 */
export function createGate({ limit = 8, windowMs = 60_000, now = () => Date.now(), sleep } = {}) {
  const calls = [];
  const wait = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  return async function gate() {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const t = now();
      while (calls.length && t - calls[0] > windowMs) calls.shift();
      if (calls.length < limit) {
        calls.push(t);
        return;
      }
      await wait(Math.max(500, windowMs - (t - calls[0]) + 200));
    }
    throw new Error('football-data.org rate limit: no slot inside the wait budget');
  };
}

export { fdTeamId, goalTeamId, pitchTeamId, num as toNumber };
