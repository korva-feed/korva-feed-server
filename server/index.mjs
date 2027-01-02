#!/usr/bin/env node
/**
 * VORTEX SPORTS feed server.
 *
 * Keeps the football-data.org token on the server. The mobile app never
 * holds a vendor credential: it calls GET /api/dataset on this server.
 *
 *   FOOTBALL_DATA_KEY=xxx PITCHAPI_KEY=xxx GOAL_API_KEY=xxx PORT=8787 node server/index.mjs
 *
 * Endpoints
 *   GET /health               -> { ok, feed, pitchapi, goalapi }
 *   GET /api/dataset          -> football-data.org dataset (60s cache)
 *   GET /api/pitchapi/dataset -> PitchAPI: Egypt only (fixtures daily, live only
 *                                while a match is open)
 *   GET /api/goalapi/dataset  -> GOAL API: Saudi by default (?leagues=egy,ksa for both)
 *   GET /api/arab/dataset     -> the app's Arab feed: Egypt from PitchAPI + Saudi
 *                                from GOAL API, degrading one at a time
 *   GET /api/league           -> one competition (?provider=&id=&name=&ar=&country=)
 *                                for leagues outside the fixed set (5 min cache,
 *                                last good copy on failure)
 *   GET /api/leagues          -> competition catalogue from both providers
 *                                (24h cache, last good list on failure)
 *   GET /api/standings        -> one competition's table and top scorers, from
 *                                whichever provider owns it (?id=&provider=&vendorId=
 *                                &part=table|scorers|all). Official tables from
 *                                football-data.org and GOAL API; PitchAPI has no
 *                                standings endpoint, so its table is computed from
 *                                the finished fixtures. 10 min cache per
 *                                competition, last good table on failure.
 *   GET /api/match?id=&league= -> one match in full: the events timeline,
 *                                head-to-head and recent form. football-data.org
 *                                publishes goals, cards and substitutions on the
 *                                single-match resource; PitchAPI and GOAL API
 *                                publish none, and say so. No provider on these
 *                                tiers publishes match statistics or lineups.
 *   GET /api/day?date=&tz=    -> one calendar day across every competition the
 *                                server can serve, grouped by competition in
 *                                display order, assembled once per cache window
 *                                (60s). The app renders a full day in one call.
 *
 *   Live comments on match events (see comments-api.mjs):
 *   POST /api/auth/signup     -> name, phone, password, one security question
 *   POST /api/auth/login      -> phone, password
 *   POST /api/auth/recover    -> phone, security answer, new password
 *   GET  /api/auth/question   -> the question to show for a number
 *   POST /api/auth/logout     -> ends this session
 *   GET  /api/me              -> the signed-in account, phone masked
 *   POST /api/comments        -> one comment on a match, optionally on an event
 *   GET  /api/comments        -> ?match=&event=&since=&limit=, for polling
 *   GET  /api/comments/summary-> counts per event, for the badge on a row
 *   POST /api/comments/:id/report
 *   GET  /admin               -> Ahmed's moderation page
 *   /api/admin/*              -> the same, as JSON, behind ADMIN_TOKEN
 *
 * Comments are stored in SQLite (comments-store.mjs). On the Render free plan
 * the filesystem is ephemeral, so the thread is lost on a redeploy, a restart
 * or a spin-down. That is a known limit of this release, not a bug.
 */
import http from 'node:http';
import crypto from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { openStore } from './comments-store.mjs';
import { createCommentsApi } from './comments-api.mjs';
import { ADMIN_HTML } from './comments-admin-page.mjs';
import { buildPitchDataset, createCache, fetchPitchLeague, fetchMatchPlayers } from './pitchapi.mjs';
import { buildGoalDataset, createCache as createGoalCache, fetchFixtures as goalFixtures, fetchLive as goalLive } from './goalapi.mjs';
import { pitchSaudiPart } from './ksa-fallback.mjs';
import { tifoScorersFor } from './tifo.mjs';
import { fetchEspnScorers } from './espn-leaders.mjs';
import { arabicNameFromWikipedia, arabicNamesFromWikipedia, cleanArabicName } from './ar-langlinks.mjs';
import { fetchFilgoalEgyptScorers } from './filgoal.mjs';
import { fetchYallaKoraEgyptScorers } from './yallakora.mjs';
import { applyClubColours } from './club-colours.mjs';
import { withScript } from './player-names-ar.mjs';
import { buildCatalogue, createCatalogueCache, fetchPitchLeagues, fetchGoalLeagues, leagueNameAr } from './catalogue.mjs';
import { buildDay, nextMatchday, createDayCache, mapLimit, partsFromDataset, dayKey, snapshotUsable, DEFAULT_TZ } from './dayfeed.mjs';
import { buildDataset, createFootballCache, CODES, NAMES, COUNTRIES, fdStatus, fdMatchRow, fetchTeamMatches, fetchTeamProfile, fetchPerson, fetchPersonMatches } from './footballdata.mjs';
import { DAY_LEAGUES_DEFAULT, dayLeagues, dayPriority, DAY_LEAGUE_CAP } from './day-leagues.mjs';
import { startedWaitingFor } from './live.mjs';
import { AR_CLUBS, VENDOR_AR_FIX } from './club-names.mjs';
import { careerFor, careerNote } from './wiki-career.mjs';
import { normName } from './norm.mjs';
import { matchContributions, addToTotals, toScorerRows, markNames, mergeOfficialNames, markUnconfirmedNames, nameArabicTrustworthy } from './egypt-agg.mjs';
import { leagueScorers, leagueSquadForClub, leaguePosition, leagueDay } from './egypl.mjs';
import { overlayEgyptMatches, cairoDate, inWindow } from './egypl-live.mjs';
import { clubInfobox, clubInfoboxAr, articleTitleFor } from './wiki-infobox.mjs';
import { fetchLeagueById } from './pitchapi.mjs';
import { mapLeague as mapPitchLeague, fetchPlayerById } from './pitchapi.mjs';
import { mapLeague as mapGoalLeague, mapStandings as mapGoalStandings, fetchFixturesById, fetchStandingsById, isPlaceholderName } from './goalapi.mjs';
import { LEAGUES as GOAL_LEAGUES } from './goalapi.mjs';
import { LEAGUES as PITCH_LEAGUES } from './pitchapi.mjs';
import {
  mapFdStandings, mapFdScorers, mapGoalTable, mapGoalScorers, fetchGoalTopScorers,
  createStandingsCache, canonicalClub, clubIndex,
} from './standings.mjs';
import { fdGate } from './fd-gate.mjs';
import { CUPS, cupOf, roundsFromMatches, NO_CUP_TABLE } from './cups.mjs';
import { roundFields } from './rounds.mjs';
import { espnCupBody, espnCupMatch } from './espncups.mjs';
import { koorayoumCupBody, koorayoumCupMatch } from './koorayoum.mjs';
import { buildStageIndex, stageLookup } from './stage-join.mjs';
import { newsItems, NEWS_SOURCE } from './news.mjs';
import { egyptSections, tableSection, scorersSection } from './news-sections.mjs';
import { positionLabel, nationalityLabel, positionFromText, nationalityFromName } from './player-labels.mjs';
import { arabicPlayerName } from './player-ar-names.mjs';
import { createStageStore } from './stage-store.mjs';
import { PITCH_COMPETITIONS } from './pitchdetail.mjs';
import { applyDisplayLabels, isHiddenCompetition } from './display-labels.mjs';

/**
 * The gate the background warm-up uses: it waits for a slot instead of failing,
 * and it leaves the last few slots of every minute alone so a reader opening a
 * match never finds the budget spent by work nobody asked for.
 */
const warmGate = (scope) => fdGate(scope, { wait: true });
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
import { buildMatchDetail, createSeasonCache, parseMatchId } from './matchdetail.mjs';
import { buildEspnTimeline, createEspnCache, fetchScoreboard, fetchSummary, fetchSoccerIndex, pickEvent, mapKeyEvents, ESPN_LEAGUES } from './espn.mjs';
import { fdFixtureHint, rememberDayFixtures } from './fd-hints.mjs';
import { fdNoteRateLimit } from './fd-gate.mjs';
import { createLiveHub, minuteFor, resolveStatus } from './live.mjs';
import { createPitchDetailCache, createPitchSeasonCache, fetchPitchDetail, fetchPitchLive, peekPitchLive, parsePitchMatchId, nameTokens } from './pitchdetail.mjs';
import { findScorerPhoto, fetchCredits, creditComplete } from './scorer-photos.mjs';
import { findArabicName } from './player-names.mjs';
import { ESPN_TABLE_LEAGUES, fetchEspnStandings, mapEspnTable } from './espn-standings.mjs';
import { vendorSignal } from './timeout.mjs';

const KEY = process.env.FOOTBALL_DATA_KEY ?? '';

/**
 * Comments: one store, one router, created once at boot.
 *
 * ADMIN_TOKEN is what protects /admin. Left unset, the admin API answers 503 and
 * says so, rather than serving an unguarded moderation page.
 */
const commentsStore = process.env.DATABASE_URL
  // Loaded only when it is used, so a deployment without DATABASE_URL never
  // needs the pg package installed: the SQLite path stays dependency-free.
  ? await (await import('./comments-store-pg.mjs')).openPostgresStore(process.env.DATABASE_URL)
  : openStore(process.env.COMMENTS_DB ?? './data/comments.db');

/**
 * Where a match's kickoff comes from, for the prediction lock.
 *
 * Both caches hold fixtures the app has already read, so the answer is usually
 * already in memory and costs nothing. Returning null is honest: the caller
 * then falls back to the earliest kickoff it has been told, rather than
 * pretending a match never starts.
 */
const kickoffFromCaches = (matchId) => {
  try {
    for (const entry of dayCache._state.values()) {
      const m = (entry.body?.matches ?? []).find((x) => x.id === matchId);
      if (m?.kickoff) return Date.parse(m.kickoff) || null;
    }
  } catch { /* a cache miss is not an error */ }
  const hit = matchDetailCache.get(matchId);
  const kickoff = hit?.body?.fixture?.kickoff ?? hit?.body?.meta?.kickoff ?? null;
  return kickoff ? Date.parse(kickoff) || null : null;
};

/**
 * The club a player is drawn under, from a line-up the app already holds.
 *
 * PitchAPI's player record carries no club, and the aggregate only knows the players
 * it has counted. A player named in a line-up we already have is drawn under that
 * club on the match page, so his own page can say the same thing: the name comes from
 * the match body, not from a lookup or a guess.
 */
function clubFromCachedLineups(playerId) {
  try {
    for (const hit of matchDetailCache.values()) {
      const body = hit?.body;
      for (const side of body?.detail?.lineups ?? []) {
        const squad = [...(side?.starters ?? []), ...(side?.bench ?? [])];
        if (!squad.some((p) => String(p?.playerId ?? '') === String(playerId))) continue;
        const teamId = side?.side === 'away' ? body?.fixture?.awayId : body?.fixture?.homeId;
        const club = teamId ? body?.teams?.[teamId] ?? null : null;
        if (!club && !teamId) continue;
        return {
          id: teamId ?? null,
          name: club?.name ?? { ar: '', en: '' },
          crest: club?.crestUrl ?? null,
          leagueName: null,
          teamSource: 'lineup',
        };
      }
    }
  } catch { /* no cached line-up is not an error */ }
  return null;
}

const commentsApi = createCommentsApi({ store: commentsStore, adminToken: process.env.ADMIN_TOKEN ?? '', kickoffFor: kickoffFromCaches });

/**
 * Where the feed routes go when this box holds no vendor key.
 *
 * The keys live on the deployed server, not on a laptop, so a local run of the
 * comments stack would otherwise have no matches to comment on. Set
 * FEED_UPSTREAM=https://korva-feed-server.onrender.com and every feed route is
 * forwarded to a deployment that has the keys, while the comments stay local.
 * Empty in production, where this server is the one with the keys.
 */
const FEED_UPSTREAM = (process.env.FEED_UPSTREAM ?? '').replace(/\/$/, '');
const PITCH_KEY = process.env.PITCHAPI_KEY ?? '';
const GOAL_KEY = process.env.GOAL_API_KEY ?? '';
const PORT = Number(process.env.PORT ?? 8787);
const CACHE_MS = 60_000;
const BASE = 'https://api.football-data.org/v4';

// A name is never null in one language while it exists in the other: the app
// draws the Arabic cell first, and a null there is an empty name on screen.
const L = (ar, en) => ({ ar: ar ?? en ?? '', en: en ?? ar ?? '' });

/** Vendor call used by the standings endpoint (the builder paces its own). */
async function get(path) {
  const res = await fetch(`${BASE}${path}`, { headers: { 'X-Auth-Token': KEY }, signal: vendorSignal() });
  if (!res.ok) throw new Error(`vendor ${res.status}`);
  return res.json();
}

const footballCache = createFootballCache({ ttlMs: CACHE_MS });
// Match details: one entry per match, and the season fixture list behind
// head-to-head and recent form is cached half an hour per competition.
const matchDetailCache = new Map();
const seasonCache = createSeasonCache();
const pitchCache = createPitchDetailCache();
const pitchSeasonCache = createPitchSeasonCache();
// Scorer photos: one decision per player per week, misses included.
const scorerPhotoCache = new Map();
// Arabic player names: one decision per player per month, misses included.
const playerNameCache = new Map();
const pitchStore = createCache({ fetchLeague: (k) => fetchPitchLeague(k, PITCH_KEY) });
const leagueCache = new Map();
const catalogueCache = createCatalogueCache({
  // A silent catch here made an empty catalogue look like "no data" instead of a
  // broken provider, so every failure and every empty result is logged.
  fetchCatalogue: async () => {
    const pitch = PITCH_KEY
      ? await fetchPitchLeagues(PITCH_KEY).catch((e) => { console.warn('[catalogue] pitchapi failed:', e.message); return []; })
      : [];
    const goal = GOAL_KEY
      ? await fetchGoalLeagues(GOAL_KEY).catch((e) => { console.warn('[catalogue] goal failed:', e.message); return []; })
      : [];
    if (PITCH_KEY && !pitch.length) console.warn('[catalogue] pitchapi returned no competitions');
    if (GOAL_KEY && !goal.length) console.warn('[catalogue] goal returned no competitions (country ids or key)');
    return buildCatalogue({ pitch, goal });
  },
});
const goalStore = createGoalCache({
  fetchFixtures: (k) => goalFixtures(k, GOAL_KEY),
  fetchLive: () => goalLive(GOAL_KEY),
});

/** Merge datasets (Egypt from PitchAPI, Saudi from GOAL API) into one. */
function mergeDatasets(parts, errors) {
  const out = { leagues: [], teams: {}, matches: [], details: {}, standings: {}, scorers: {}, players: {}, news: [] };
  for (const p of parts.filter(Boolean)) {
    out.leagues.push(...(p.leagues ?? []));
    Object.assign(out.teams, p.teams ?? {});
    out.matches.push(...(p.matches ?? []));
    Object.assign(out.details, p.details ?? {});
    Object.assign(out.standings, p.standings ?? {});
    Object.assign(out.scorers, p.scorers ?? {});
  }
  if (!out.leagues.length) return null;
  return { ...out, updatedAt: new Date().toISOString(), source: 'arab', errors: errors.filter(Boolean) };
}

/**
 * One competition by vendor id, cached 5 minutes, used by /api/league and by the
 * day assembler's on-demand list. Both providers are normalised to the same
 * dataset shape so a day can mix them.
 */
/**
 * One football-data.org competition, in the same shape /api/league returns.
 *
 * The big five are served by the day feed and the standings endpoint, so the
 * app asks for their fixtures the same way it asks for any other league. There
 * was no branch for them here: provider=pitchapi&id=pl went to PitchAPI, which
 * answers 400, and the route turned that into a 502 - a dead fixtures tab.
 *
 * The fixtures come from the dataset the builder already holds (3 days back, 7
 * forward), so this costs no vendor call while that cache is warm.
 */
async function footballLeagueBody(id, def) {
  const key = `football-data:${id}`;
  const hit = leagueCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.body;
  const ds = await footballData();
  const league = ds.leagues.find((l) => l.id === id) ?? {
    id, name: L(def.name.ar, def.name.en), country: L(def.country.ar, def.country.en),
    short: def.short, color: def.color, colorAlt: def.colorAlt, freeFeed: true,
  };
  const matches = (ds.matches ?? []).filter((m) => m.leagueId === id);
  const teams = {};
  for (const m of matches) for (const t of [m.homeId, m.awayId]) if (ds.teams?.[t]) teams[t] = ds.teams[t];
  const body = {
    leagues: [league], teams, matches,
    details: Object.fromEntries(matches.map((m) => [m.id, ds.details?.[m.id] ?? { events: [], stats: null, lineups: null, h2h: [], ratings: [] }])),
    standings: { [id]: ds.standings?.[id] ?? [] },
    scorers: { [id]: ds.scorers?.[id] ?? [] },
    players: {}, news: [], updatedAt: new Date().toISOString(), source: 'football-data.org',
  };
  leagueCache.set(key, { at: Date.now(), body });
  return body;
}

/**
 * A cup, in the shape the app already reads for a league, plus its rounds.
 *
 * The contract the client reads: a cup answers with an empty table and a
 * `rounds` list, and every round names the app's own match ids, so the app can
 * print the round as a heading over its fixtures instead of drawing a table
 * that does not exist. The round labels are the provider's own, never invented
 * here.
 */
export function decorateCup(body) {
  const matches = [...(body?.matches ?? [])]
    .sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff));
  let rounds = roundsFromMatches(matches);
  // A super cup is one match, and one match carries no round: the app would draw
  // an empty rounds list for a competition that plainly has a fixture. When the
  // source gives no round at all, the fixtures are grouped under the
  // competition's own name, which is true of them and claims no round number.
  if (!rounds.length && matches.length) {
    const league = (body?.leagues ?? [])[0] ?? {};
    const name = league.name ?? L('المباراة', 'Match');
    rounds = [{
      name,
      matches: matches.map((m) => m.id).filter(Boolean),
      sort: 1,
    }];
  }
  // A single-round cup whose round name is the source's season slug ("2026
  // italian supercoppa") reads as a bug on the screen. When there is exactly one
  // round and its name carries a year, the competition's own name is the honest
  // heading: the whole competition is that round.
  const leagueName = (body?.leagues ?? [])[0]?.name ?? null;
  if (rounds.length === 1 && leagueName && /\b(19|20)\d\d\b/.test(String(rounds[0]?.name?.en ?? ''))) {
    rounds = [{ ...rounds[0], name: leagueName }];
  }
  const leagues = (body?.leagues ?? []).map((l) => ({ ...l, type: 'cup' }));
  return { ...body, leagues, rounds, cup: true };
}

/**
 * A cup's clubs arrive from the cup sources without crests, and a cup screen drawn
 * with six initial-badges beside the league's real crests reads as unfinished. The
 * league feed already knows these clubs, so a missing crest is filled from it - only
 * within the same country, and only when the names agree. A crest on the wrong club
 * is worse than a monogram, so a name that does not match keeps its badge.
 */
const CUP_CREST_FEED = { 'مصر': 'pa-egy', 'السعودية': 'go-ksa' };

function crestNameKey(label) {
  return String(label?.ar ?? label?.en ?? '')
    .replace(/^(نادي|النادي|نادى)\s+/u, '')
    .replace(/\s+/g, ' ')
    .trim();
}

async function fillCupCrests(body, cup) {
  const teams = body?.teams ?? {};
  const missing = Object.values(teams).filter((t) => t && !t.crestUrl);
  if (!missing.length) return body;
  const feed = CUP_CREST_FEED[String(cup?.country?.ar ?? '').trim()];
  if (!feed) return body;
  const source = await teamLeagueBody(feed).catch(() => null);
  const known = Object.values(source?.teams ?? {})
    .filter((t) => t?.crestUrl)
    .map((t) => ({ key: crestNameKey(t.name), crest: t.crestUrl }));
  if (!known.length) return body;
  for (const team of missing) {
    const key = crestNameKey(team.name);
    if (key.length < 4) continue;
    // The two feeds spell the same club differently ("السويس بتروجيت" against
    // "بتروجت"), so after an exact and a contained name comes a near one - one or
    // two letters apart on a name long enough that a coincidence is unlikely.
    const hit = known.find((k) => k.key === key)
      ?? known.find((k) => k.key.length >= 4 && (k.key.includes(key) || key.includes(k.key)))
      ?? known.find((k) => k.key.length >= 5 && key.length >= 5 && editDistanceAtMost(k.key, key, 2))
      // "السويس بتروجيت" is the club the league feed calls "بتروجت": the ground or
      // the town is in front, and the club's own name is the last word of it.
      ?? known.find((k) => {
        const a = k.key.split(' ').at(-1) ?? '';
        const b = key.split(' ').at(-1) ?? '';
        return a.length >= 5 && b.length >= 5 && editDistanceAtMost(a, b, 2);
      });
    if (hit) team.crestUrl = hit.crest;
  }
  return body;
}

/** Is the edit distance at most `max`? Stops as soon as it is clear it is not. */
function editDistanceAtMost(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return false;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
      if (row[j] < best) best = row[j];
    }
    if (best > max) return false;
    prev = row;
  }
  return prev[b.length] <= max;
}

/** The definition a cup is built from, in the shape the adapters take. */
function cupDef(cup) {
  return {
    key: cup.key, id: cup.vendorId, season: '2026/2027',
    name: cup.name, country: cup.country, short: cup.short,
    color: cup.color ?? '#121722', colorAlt: cup.colorAlt ?? '#B7FF3C',
    logoUrl: cup.logoUrl ?? undefined,
  };
}

/** One cup's fixtures, from whichever source owns it. */
/**
 * A badge for a club whose source publishes no crest.
 *
 * Not a logo and not a scraped one: the club's own initials in the colours the
 * feed already carries for it, so the screen draws something that belongs to the
 * club instead of an empty circle. The app can also build this itself from
 * `short` and `colors`; it is spelled out here so it does not have to guess.
 */
function withMonograms(body) {
  const teams = body?.teams ?? {};
  let added = 0;
  for (const [id, team] of Object.entries(teams)) {
    if (!team || team.crestUrl) continue;
    if (team.monogram) continue;
    const initials = String(team.short ?? team.name?.en ?? '')
      .replace(/[^A-Za-z\u0600-\u06FF]/g, '')
      .slice(0, 3)
      .toUpperCase();
    if (!initials) continue;
    teams[id] = {
      ...team,
      monogram: { initials, colors: Array.isArray(team.colors) ? team.colors : ['#2A3140', '#121722'] },
    };
    added += 1;
  }
  return added ? { ...body, monograms: added } : body;
}

/**
 * A cup's fixtures, kept in the database.
 *
 * A cup body is a handful of ties that change at most once a round, and building it
 * costs several vendor calls - which is why a cold day build after a restart could
 * spend its whole budget on the cups and drop them, leaving the Egypt Cup reported as
 * missing on a screen where it was there a minute before. The last good body answers
 * instead, under the same freshness rule as a saved day: never when it could be
 * showing a moving score as current.
 */
const CUP_STORE_PREFIX = 'cup:v1';
const cupStoredAt = new Map();

async function lastGoodCup(id) {
  if (!stageStore) return null;
  const row = await Promise.race([
    stageStore.read(`${CUP_STORE_PREFIX}:${id}`),
    sleep(1200).then(() => null),
  ]).catch(() => null);
  if (!row?.body) return null;
  const builtAt = row.updatedAt ? Date.parse(row.updatedAt) : NaN;
  const age = Date.now() - builtAt;
  if (!snapshotUsable(row.body, age)) return null;
  return { ...row.body, stale: true, ageSeconds: Math.round(age / 1000) };
}

async function cupLeagueBody(cup) {
  // A cup is the slowest thing in a day build - several vendor calls for a handful of
  // ties - and when the build runs out of budget the whole cup group is dropped, which
  // is how the Egypt Cup came back "missing" on a screen where it had been a minute
  // before. Three seconds is enough for a warm vendor; past that, the saved copy
  // answers and the build finishes behind us.
  const deadline = Date.now() + 3_000;
  let body = null;
  try {
    body = await Promise.race([
      buildCupBody(cup),
      sleep(Math.max(0, deadline - Date.now())).then(() => null),
    ]);
  } catch (e) {
    body = null;
  }
  if (!body) {
    const saved = await lastGoodCup(cup.id).catch(() => null);
    if (saved) return saved;
    // Nothing saved and nothing built in time: take the slow path rather than answer
    // nothing, because a cup that has never been read has no other source.
    return buildCupBody(cup);
  }
  {
    const wrote = cupStoredAt.get(cup.id) ?? 0;
    if (stageStore && Array.isArray(body?.matches) && Date.now() - wrote > 5 * 60_000) {
      cupStoredAt.set(cup.id, Date.now());
      Promise.resolve(stageStore.write(`${CUP_STORE_PREFIX}:${cup.id}`, body)).catch(() => {});
    }
    return body;
  }
}

async function buildCupBody(cup) {
  // A competition we carry without a source: it exists in the catalogue and says
  // plainly that it has no fixtures, which is the honest state for a cup whose
  // dates nobody has published. No empty rounds, no invented match.
  if (cup.provider === 'none') {
    return {
      leagues: [{ id: cup.id, name: cup.name, country: cup.country, short: cup.short, color: cup.color, colorAlt: cup.colorAlt, freeFeed: true, type: 'cup' }],
      teams: {}, matches: [], details: {}, standings: { [cup.id]: [] }, scorers: { [cup.id]: [] },
      players: {}, news: [], rounds: [], cup: true,
      notes: { cup: cup.emptyReason },
      updatedAt: new Date().toISOString(), source: 'none',
    };
  }
  if (cup.provider === 'espn') return withMonograms(decorateCup(await fillCupCrests(await espnCupBody(cup), cup)));
  if (cup.provider === 'koorayoum') return withMonograms(decorateCup(await fillCupCrests(await koorayoumCupBody(cup), cup)));
  return withMonograms(decorateCup(await fillCupCrests(await leagueBody(cup.provider, cup.vendorId, cupDef(cup)), cup)));
}

/**
 * The Champions League's stages, from football-data, for the fixtures PitchAPI
 * serves. One season fetch, kept six hours: a stage occupies a range of dates
 * and does not change between matchdays.
 */
const stageIndexCache = createStandingsCache({ ttlMs: 6 * 60 * 60_000 });

/**
 * The competitions whose stages we can read from football-data while PitchAPI
 * serves the fixtures. The Premier League's round is its matchday, which
 * football-data sends; the CL's is its stage.
 */
const STAGE_SOURCE = { l_0bfbkO: 'CL', l_4WFCIZ: 'PL' };

/** The last index we built for a competition, so a refusal never empties it. */
const stageIndexLast = new Map();
const stageDiskPath = (code) => `/tmp/korva-stage-${code}.json`;

const stageIndexFrom = (entries) => {
  const index = new Map(entries);
  const fixtures = [...index.values()].reduce((n, list) => n + list.length, 0);
  return { lookup: stageLookup(index), size: fixtures, index };
};

function readStageDisk(code) {
  try {
    const raw = JSON.parse(readFileSync(stageDiskPath(code), 'utf8'));
    const entries = Array.isArray(raw?.entries) ? raw.entries : null;
    if (!entries?.length) return null;
    // The index is stored as [day, [{home, away, stage, matchday}]]; the club
    // sets come back as arrays and have to be sets again.
    return {
      entries: entries.map(([day, list]) => [day, list.map((row) => ({
        home: new Set(row.home), away: new Set(row.away), stage: row.stage, matchday: row.matchday,
      }))]),
      at: Number(raw.at) || 0,
    };
  } catch {
    return null;
  }
}

function writeStageDisk(code, entries) {
  try {
    const plain = entries.map(([day, list]) => [day, list.map((row) => ({
      home: [...row.home], away: [...row.away], stage: row.stage, matchday: row.matchday,
    }))]);
    writeFileSync(stageDiskPath(code), JSON.stringify({ at: Date.now(), entries: plain }));
  } catch { /* a disk that will not take it is not a reason to fail the join */ }
}

/** The index we hold for a competition right now, without touching the network. */
function stageEntriesNow(code) {
  const held = stageIndexCache._state.get(`${code}|${new Date().getFullYear()}`);
  const cached = held?.body?.entries;
  if (Array.isArray(cached) && cached.length) return { entries: cached, at: held.at ?? 0 };
  const last = stageIndexLast.get(code);
  if (last?.entries?.length) return last;
  return readStageDisk(code);
}

/**
 * The database copy. The container filesystem does not survive a deploy, and we
 * deploy several times a night, so the index that a reader sees is the one in
 * Postgres - memory first, then the database, then the (best-effort) disk file.
 */
const stageStore = await createStageStore(process.env.DATABASE_URL).catch(() => null);
const stageFromDb = new Map();

/**
 * Portraits, kept where a deploy cannot wipe them.
 *
 * Resolving a face is one Wikipedia call per player, and Wikipedia answers 429
 * after a handful of them. The resolved answers used to live in a Map, so every
 * deploy started from nothing and a restart during a rate limit left the scorers
 * list as initials - which is exactly what happened. The decisions now go into
 * Postgres under one key and are read back at boot, so a restart re-resolves
 * nothing and the list is the same list it was a minute before the deploy.
 */
const SCORER_PHOTO_KEY = 'scorer-photos:v1';
let photoFlushTimer = null;

function persistScorerPhotos() {
  if (!stageStore || photoFlushTimer) return;
  photoFlushTimer = setTimeout(() => {
    photoFlushTimer = null;
    const body = {};
    for (const [k, v] of scorerPhotoCache) body[k] = v;
    stageStore.write(SCORER_PHOTO_KEY, body).catch(() => {});
  }, 1500);
  photoFlushTimer.unref?.();
}

const PLAYER_AR_KEY = 'player-ar-names:v1';
let arFlushTimer = null;

/** The Arabic name decisions, kept where a deploy cannot wipe them. */
function persistPlayerArabicNames() {
  if (!stageStore || arFlushTimer) return;
  arFlushTimer = setTimeout(() => {
    arFlushTimer = null;
    const body = {};
    for (const [k, v] of playerNameCache) body[k] = v;
    stageStore.write(PLAYER_AR_KEY, body).catch((e) => console.warn('[ar-names] store failed:', String(e?.message ?? e)));
  }, 1500);
  arFlushTimer.unref?.();
}

async function warmPlayerArabicNames() {
  if (!stageStore) return 0;
  const row = await Promise.race([stageStore.read(PLAYER_AR_KEY), sleep(2500).then(() => null)]).catch(() => null);
  const body = row?.body;
  if (!body || typeof body !== 'object') return 0;
  let restored = 0;
  for (const [k, v] of Object.entries(body)) {
    if (!v || typeof v !== 'object' || !('ar' in v)) continue;
    if (playerNameCache.has(k)) continue;
    playerNameCache.set(k, v);
    restored += 1;
  }
  console.log(`[warm] arabic player names: ${restored} restored`);
  return restored;
}

async function warmScorerPhotoCache() {
  if (!stageStore) return 0;
  const row = await Promise.race([stageStore.read(SCORER_PHOTO_KEY), sleep(2500).then(() => null)]);
  const body = row?.body;
  if (!body || typeof body !== 'object') return 0;
  let restored = 0;
  for (const [k, v] of Object.entries(body)) {
    if (!v || typeof v !== 'object' || !('photo' in v)) continue;
    if (scorerPhotoCache.has(k)) continue;
    scorerPhotoCache.set(k, v);
    restored += 1;
  }
  console.log(`[warm] scorer portraits: ${restored} restored from the database`);
  return restored;
}

async function stageEntriesDurable(code) {
  const now = stageEntriesNow(code);
  if (now?.entries?.length) return now;
  const cached = stageFromDb.get(code);
  if (cached?.entries?.length) return cached;
  if (!stageStore) return null;
  // A read that hangs must not hold a reader: the payload is answerable without
  // the index, so the database gets a second and a half and then gives up.
  const row = await Promise.race([stageStore.read(`stage-index:${code}`), sleep(1500).then(() => null)]);
  const entries = row?.body?.entries;
  if (!Array.isArray(entries) || !entries.length) return null;
  const revived = {
    entries: entries.map(([day, list]) => [day, list.map((row2) => ({
      home: new Set(row2.home), away: new Set(row2.away), stage: row2.stage, matchday: row2.matchday,
    }))]),
    // The age comes from the row, not from this read: a copy written before the
    // last deploy is as old as its write, and a stale one still gets refreshed.
    at: Date.parse(row.updatedAt) || 0,
  };
  stageFromDb.set(code, revived);
  stageIndexLast.set(code, revived);
  return revived;
}

function stageEntriesToJson(entries) {
  return entries.map(([day, list]) => [day, list.map((row) => ({
    home: [...row.home], away: [...row.away], stage: row.stage, matchday: row.matchday,
  }))]);
}

/** A refresh in flight per competition, so a burst of requests starts one call. */
const stageWarming = new Set();
/** What the last season fetch did, so a failure is visible in the payload. */
const stageDiag = new Map();
/** When each competition's season fetch was last tried, for the retry backoff. */
const stageTried = new Map();
/**
 * A counter that moves every time an index for a competition is written.
 *
 * A league body is cached for five minutes. A body built before the index
 * existed carries empty round names, and once cached it sits in front of the
 * fix for those five minutes - which looks exactly like the index having failed.
 * So a request remembers the counter it started with, and a body whose counter
 * moved underneath it is not cached; and writing an index drops the body held
 * for that competition.
 */
const stageGen = new Map();
const bumpStageGen = (code) => stageGen.set(code, (stageGen.get(code) ?? 0) + 1);
const STAGE_TTL_MS = 6 * 60 * 60_000;
/** After a refusal, wait this long before spending a slot on it again. */
const STAGE_RETRY_MS = 8 * 60_000;

/**
 * The stage index for a competition, answered from what we hold.
 *
 * A reader never waits for this: the request gets the index we hold, or null,
 * and the season fetch that fills it runs behind the request, one competition at
 * a time, through the shared football-data gate in wait mode. That matters
 * because the season call draws on the same eight-a-minute budget as the day
 * feed: asked straight after a day build it used to come back 429 every time,
 * which is why the names kept vanishing.
 */
async function stageIndexOf(pitchId) {
  const code = STAGE_SOURCE[String(pitchId)];
  if (!code || !KEY) return null;
  const held = await stageEntriesDurable(code);
  const age = held?.at ? Date.now() - held.at : Infinity;
  const tried = stageTried.get(code);
  const cooling = Boolean(tried && !tried.ok && Date.now() - tried.at < STAGE_RETRY_MS);
  const stale = !held?.entries?.length || age > STAGE_TTL_MS;
  if (stale && !cooling && !stageWarming.has(code)) {
    stageWarming.add(code);
    stageTried.set(code, { at: Date.now(), ok: false });
    stageIndexCache.get(`${code}|${new Date().getFullYear()}`, async () => {
      try {
        // The gate, not a bare fetch: a background caller waits for a slot and
        // leaves the reader reserve alone instead of being refused outright.
        await fdGate(`stage:${code}`, { wait: true });
        const body = await get(`/competitions/${code}/matches?season=${new Date().getFullYear()}`);
        const fixtures = Array.isArray(body?.matches) ? body.matches : [];
        const fresh = [...buildStageIndex(fixtures)];
        stageDiag.set(code, {
          at: new Date().toISOString(), ok: true, fixtures: fixtures.length, entries: fresh.length,
          keys: Object.keys(body ?? {}).slice(0, 8),
        });
        if (fresh.length) {
          const heldFresh = { entries: fresh, at: Date.now() };
          stageIndexLast.set(code, heldFresh);
          stageFromDb.set(code, heldFresh);
          writeStageDisk(code, fresh);
          stageTried.set(code, { at: Date.now(), ok: true });
          bumpStageGen(code);
          // The body cached before this index existed carries empty names: drop
          // it, so the next reader gets the names instead of the old answer.
          for (const [id, src] of Object.entries(STAGE_SOURCE)) {
            if (src === code) leagueCache.delete(`pitchapi:${id}`);
          }
          // The durable copy: this is the one a later deploy reads.
          stageStore?.write(`stage-index:${code}`, { entries: stageEntriesToJson(fresh) }).catch(() => {});
        }
        return { entries: fresh };
      } catch (e) {
        const status = Number(e?.status) || 0;
        if (status === 429) fdNoteRateLimit(`stage:${code}`, e?.retryAfterSeconds ?? 60);
        stageDiag.set(code, {
          at: new Date().toISOString(), ok: false, status: status || null,
          error: String(e?.message ?? e),
        });
        throw e;
      }
    }).catch(() => {}).finally(() => stageWarming.delete(code));
  }
  return held?.entries?.length ? stageIndexFrom(held.entries) : null;
}

/**
 * Fill the database copy after a deploy without waiting for a reader.
 *
 * The index is what makes the round names survive a container, so the first
 * boot after a cold database seeds it on its own, spaced out so the day build
 * keeps the budget it needs. When the database already holds a fresh index this
 * costs nothing: the age check in stageIndexOf decides, and no call is made.
 */
/**
 * Build the Egypt scorer list once after a deploy, behind the first readers.
 *
 * The list is now read from the store, so the one build that fills it has to happen
 * somewhere, and it must not be the reader's request. It blocks the process for a couple
 * of seconds while it sums the season, so it starts late enough to be behind the day
 * build and the first table.
 */
function warmEgyptScorers() {
  setTimeout(() => {
    resolveStandings({ id: 'pa-egy', part: 'all', season: new Date().getFullYear(), force: true, refreshEgy: true })
      .catch((e) => console.warn('[scorers] egypt warm failed:', String(e?.message ?? e)));
  }, 45_000).unref?.();
}

function warmStageIndexes() {
  Object.keys(STAGE_SOURCE).forEach((vendorId, i) => {
    setTimeout(() => {
      stageIndexOf(vendorId).catch((e) => console.warn('[stage] warm failed:', e?.message ?? e));
    }, 20_000 + i * 90_000);
  });
}

/**
 * The last good body of a competition, kept in the database.
 *
 * A competition's fixtures are the same for a whole season, and the vendors that
 * serve them rate-limit: the Egypt Cup and the second division were both absent
 * from the day because GOAL had been answering 429 for longer than the five
 * minutes this process remembers. The saved copy answers instead, under the same
 * rule as a saved day - never when it could be showing a moving score as current.
 */
const LEAGUE_STORE_PREFIX = 'league:v1';
/** A body bigger than this is not worth a row: the big leagues rebuild cheaply. */
const LEAGUE_STORE_MAX_BYTES = 2_000_000;

async function lastGoodLeague(key) {
  if (!stageStore) return null;
  const row = await Promise.race([
    stageStore.read(`${LEAGUE_STORE_PREFIX}:${key}`),
    sleep(1200).then(() => null),
  ]).catch(() => null);
  if (!row?.body) return null;
  const builtAt = row.updatedAt ? Date.parse(row.updatedAt) : NaN;
  const age = Date.now() - builtAt;
  if (!snapshotUsable(row.body, age)) return null;
  return { ...row.body, stale: true, ageSeconds: Math.round(age / 1000) };
}

function rememberLeague(key, body) {
  if (!stageStore || !body) return;
  let size = 0;
  try { size = JSON.stringify(body).length; } catch { return; }
  if (size > LEAGUE_STORE_MAX_BYTES) return;
  Promise.resolve(stageStore.write(`${LEAGUE_STORE_PREFIX}:${key}`, body)).catch(() => {});
}

async function leagueBody(provider, vendorId, def, opts = {}) {
  // The league id the caller asked by is part of the key: the same competition built
  // for "pl" and for "pa-l_4WFCIZ" carries different club ids, and one body served to
  // the other caller names clubs nobody asked for.
  const key = `${provider}:${vendorId}:${def?.id ?? ''}`;
  const hit = leagueCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.body;
  let body;
  const stageCode = STAGE_SOURCE[String(vendorId)] ?? null;
  const genAtStart = stageCode ? (stageGen.get(stageCode) ?? 0) : 0;
  try {
    body = await buildLeagueBody(provider, vendorId, def, opts, stageCode, genAtStart);
  } catch (e) {
    // A vendor that refuses - a rate limit most often - must not take a competition
    // off a screen we already have a copy of. The last good body answers, marked
    // stale, and the failure still reaches the day's `missing` list through the
    // caller when there is no copy at all.
    if (hit?.body) return { ...hit.body, stale: true };
    const saved = await lastGoodLeague(key).catch(() => null);
    if (saved) return saved;
    throw e;
  }
  // If the index was written while this body was being built, the body may have
  // been assembled against an empty index: hand it back but do not keep it.
  if (stageCode && (stageGen.get(stageCode) ?? 0) !== genAtStart) return body;
  // The table this body carries is computed from its own fixtures. When the live
  // snapshot already knows a result the fixture list has not caught up with, the
  // table is a match behind the score on the row - so the snapshot corrects the rows
  // here, before the body is kept, and the table is rebuilt from the corrected ones.
  // Both the competition tab and the table tab read this body, so both agree.
  if (provider === 'pitchapi') {
    // A competition body is built inside the day assembly too, where the budget is
    // shared with a dozen other competitions: here the rows take what the snapshots
    // already say and nothing is fetched for a matchday. The day build learns those
    // for the rows it serves, on its own budget.
    await fillLiveScores(body.matches, { budgetMs: 800, seed: false }).catch(() => {});
    fillKnownRounds(body.matches);
    if ((body.matches ?? []).some((m) => m?.finishedFromSnapshot)) {
      for (const id of Object.keys(body.standings ?? {})) {
        if (Array.isArray(body.standings[id]) && body.standings[id].length) {
          body.standings[id] = tableFromMatches(body.matches);
        }
      }
    }
  }
  leagueCache.set(key, { at: Date.now(), body });
  rememberLeague(key, body);
  return body;
}

async function buildLeagueBody(provider, vendorId, def, opts, stageCode, genAtStart) {
  let body;
  if (provider === 'pitchapi') {
    const raw = await fetchLeagueById(vendorId, PITCH_KEY);
    const stage = stageCode ? await stageIndexOf(vendorId) : null;
    const part = mapPitchLeague(vendorId, raw, Date.now(), def, {
      // Only the competition we have a stage source for.
      stageOf: stage?.lookup ?? null,
      stageIndexSize: stage?.size ?? null,
      stageIndex: stage?.index ?? null,
      stageDiag: stageDiag.get(String(vendorId)) ?? null,
      // The list of fixtures the join could not name is diagnostic: three is
      // enough for a payload, and all of them when someone asks with debug=1 to
      // build the alias table from real names instead of guesses.
      unjoinedCap: opts.debug ? 40 : 3,
    });
    body = { leagues: [part.league], teams: part.teams, matches: part.matches, details: part.details, standings: { [part.league.id]: part.standings }, scorers: { [part.league.id]: [] }, players: {}, news: [], updatedAt: new Date().toISOString(), source: 'pitchapi', ...(part.roundStats ? { roundStats: part.roundStats } : {}) };
    for (const [appId, team] of Object.entries(part.teams ?? {})) {
      const ar = team?.name?.ar;
      if (!ar || !/[\u0600-\u06FF]/.test(ar)) continue;
      // "pa-egy-t_3alVVc" -> "t_3alVVc": the vendor's own id is what a match carries.
      const vendorTeamId = String(team?.id ?? appId).replace(/^pa-[^-]+-/, '');
      pitchTeamArabic.set(vendorTeamId, ar);
    }
  } else if (provider === 'goalapi') {
    const raw = await fetchFixturesById(vendorId, GOAL_KEY);
    const part = mapGoalLeague(vendorId, raw, def);
    let table = part.computed;
    try {
      const rows = await fetchStandingsById(vendorId, GOAL_KEY);
      const mapped = mapGoalStandings(vendorId, rows, part.teams, def);
      if (mapped.length) table = mapped;
    } catch { /* computed table stands in */ }
    body = { leagues: [part.league], teams: part.teams, matches: part.matches, details: part.details, standings: { [part.league.id]: table }, scorers: { [part.league.id]: [] }, players: {}, news: [], updatedAt: new Date().toISOString(), source: 'goalapi' };
  } else {
    throw new Error(`unknown provider ${provider}`);
  }
  return body;
}

/* ------------------------------------------------------------------ *
 * The day assembler's inputs.
 *
 * Every provider keeps a fixture cache (whole season for PitchAPI and GOAL,
 * 3 days back / 7 forward for football-data.org), so slicing a day out of them
 * costs no vendor call in the normal case. That is what keeps the day view to
 * one app request and keeps the football-data.org key inside its 10-calls-a-
 * minute budget: the six-competition build runs at most once per 60s window.
 * ------------------------------------------------------------------ */

/**
 * The Arabic name of every club a competition body has named, by the vendor's own team
 * id. A live row knows the vendor team id and nothing else about the club, and the live
 * loop refreshes every thirty seconds, so it reads this map instead of calling anything.
 * It is filled by every league body the app builds - the boot warmer builds the day's
 * competitions, so the map is warm before a reader opens the live tab.
 */
const pitchTeamArabic = new Map();

const dayCache = createDayCache({ ttlMs: 60_000, store: stageStore });

/**
 * One day, assembled from every competition the day list carries.
 *
 * Pulled out of the route so the warmer can build the same day the route serves -
 * a day built by a different loader is a day the cache would replace on the first
 * real request, which is the cold path all over again.
 */
/**
 * The competitions a day expected and did not get, in words a screen can print.
 *
 * A day that quietly loses the Premier League because a provider's minute ran out is
 * worse than a slow day: the reader sees a shorter list and no explanation. Each
 * failure becomes an entry with the competition's own name and an Arabic reason, so
 * the screen can say "تعذّر تحميل كذا" instead of leaving a gap.
 */
async function describeMissing(parts) {
  const failed = (parts ?? []).filter((p) => p?.error);
  if (!failed.length) return { missing: [], unread: [] };
  const catalogue = await catalogueCache.get().catch(() => []);
  const aggregate = {
    'football-data': L('مباريات المسابقات الكبرى', 'The big competitions'),
    arab: L('مباريات الدوريات العربية', 'The Arab leagues'),
    'goal-api': L('مباريات دوري روشن', 'The Saudi league'),
  };
  const nameOf = (part) => {
    const direct = part?.name;
    if (direct && ((direct.ar ?? '') || (direct.en ?? ''))) return direct;
    const key = String(part?.id ?? '');
    if (aggregate[key]) return aggregate[key];
    const hit = catalogue.find((e) => e.id === key || e.vendorId === key || e.feedId === key);
    return hit?.name ?? L('', '');
  };
  // A reason is a code plus a sentence. The code is what a screen decides with -
  // whether to draw a warning, a quiet line, or nothing - so a client never has to
  // read provider wording to know what happened.
  const reasonFor = (message) => {
    const text = String(message ?? '');
    if (/returned no fixtures/i.test(text)) return { code: 'provider-empty', text: L('المزوّد رجّع المسابقة من غير أي مباريات', 'The provider returned the competition with no fixtures') };
    if (/429|RATE_LIMIT/i.test(text)) return { code: 'provider-busy', text: L('المزوّد مشغول دلوقتي، جرّب بعد لحظات', 'The provider is busy right now, try again in a moment') };
    if (/timed out|timeout/i.test(text)) return { code: 'timeout', text: L('المسابقة اتأخرت عن ميعاد التحميل', 'The competition took too long to load') };
    return { code: 'unavailable', text: L('تعذّر تحميل المسابقة دلوقتي', 'The competition could not be loaded just now') };
  };
  // A competition another source already answered is not missing: the day carries
  // it, so a failure from the vendor that did not answer would print "could not
  // load" beside a competition the reader can see. The Egypt Cup is the case - the
  // Arabic source serves its fixtures, and GOAL's rate limit was the only reason it
  // was ever listed as absent.
  const answered = new Set();
  for (const p of parts ?? []) {
    if (!p || p.error) continue;
    for (const label of [p?.name?.ar, p?.name?.en]) {
      if (label) answered.add(String(label));
    }
  }
  // A part that failed to refresh but still carries its fixtures is not missing
  // either. football-data.org answers an empty window while the fixture cache the day
  // was sliced from still holds that competition's matches: the row then read "the
  // provider returned no fixtures" above three Premier League fixtures. The raw error
  // stays in `errors` for diagnosis; it is not a thing to print beside the fixtures.
  const carried = new Set();
  for (const p of parts ?? []) {
    if (p && (p?.matches?.length ?? 0) > 0) carried.add(String(p.id ?? ''));
  }
  const seen = new Set();
  const out = [];
  // A competition we have never once managed to read, or one that holds no fixture on
  // this day, is not a thing the reader lost: it has never been on the screen. Those go
  // to `unread` for diagnosis, which a screen must not draw, instead of `missing`,
  // which a screen draws as a fault.
  const unread = [];
  for (const part of failed) {
    if (carried.has(String(part?.id ?? ''))) continue;
    const name = nameOf(part);
    if (answered.has(String(name?.ar ?? '')) || answered.has(String(name?.en ?? ''))) continue;
    const reason = reasonFor(part.error);
    if (part?.neverRead || part?.quiet) {
      unread.push({
        id: part.id ?? null,
        name,
        code: part?.quiet ? 'nothing-today' : reason.code,
        error: String(part.error ?? ''),
      });
      continue;
    }
    const key = `${String(name?.ar ?? part?.id ?? '')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: part.id ?? null, name, reason: reason.text, code: reason.code, retryable: true });
  }
  return { missing: out, unread };
}

/**
 * The score and the minute for every match in play, on a list.
 *
 * The day and the competition pages are built from the stored fixture resource, which
 * lags the whistle: an in-play match there carries a live badge and no score, which is
 * what a reader scanning the day saw. The live snapshot knows the score, so the list
 * takes it from the snapshot we already hold and only asks the vendor when that
 * snapshot is older than the poll floor - a day read must not become a live poll of
 * every match on it.
 */
/* ------------------------------------------------------------------ *
 * The matchday a match's own resource reports.
 *
 * PitchAPI's fixtures list for a league carries no round at all - its keys are the
 * two clubs, the date, the two scores and the status - so a list row has nothing to
 * head it with, while the match resource for the same fixture does say its round.
 * Opening a match, or polling one in play, teaches us that matchday; the list then
 * heads its rows with what it has learned and says nothing where it has learned
 * nothing. A guessed matchday would be worse than a blank one.
 * ------------------------------------------------------------------ */

const MATCHDAYS_KEY = 'matchdays:v1';
const matchdays = new Map();
let matchdaysLoaded = false;

async function loadMatchdays() {
  if (matchdaysLoaded) return;
  matchdaysLoaded = true;
  const stored = await stageStore?.read(MATCHDAYS_KEY).catch(() => null);
  for (const [k, v] of Object.entries(stored?.body ?? {})) {
    const n = Number(v);
    if (k && Number.isFinite(n) && n > 0) matchdays.set(k, n);
  }
}

/** "12", 12, "Matchday 12" or {ar,en} -> 12, or null when it says no number. */
function parseMatchday(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object') return parseMatchday(value.en ?? value.ar ?? null);
  const n = Number(String(value).match(/\d{1,3}/)?.[0] ?? NaN);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function rememberMatchday(matchId, value) {
  const id = String(matchId ?? '').trim();
  const day = parseMatchday(value);
  if (!id || !day) return;
  if (matchdays.get(id) === day) return;
  matchdays.set(id, day);
  clearTimeout(rememberMatchday.timer);
  rememberMatchday.timer = setTimeout(() => {
    stageStore?.write(MATCHDAYS_KEY, Object.fromEntries(matchdays)).catch(() => {});
  }, 5_000);
  rememberMatchday.timer?.unref?.();
}

/**
 * A table from the fixtures themselves.
 *
 * The competition's table is computed from the fixture list, so a result the live
 * snapshot already knows - while the list still calls that match in play - leaves the
 * table a match behind the score on the row above it. This rebuilds it from the same
 * rows after the snapshot has corrected them, so the two cannot disagree.
 */
function tableFromMatches(matches) {
  const rows = new Map();
  const row = (id) => {
    if (!rows.has(id)) rows.set(id, { teamId: id, played: 0, won: 0, drawn: 0, lost: 0, gf: 0, ga: 0, points: 0, form: [] });
    return rows.get(id);
  };
  for (const m of matches ?? []) {
    if (!m?.homeId || !m?.awayId) continue;
    if (m.status !== 'finished') continue;
    const hs = Number(m.homeScore);
    const as = Number(m.awayScore);
    if (!Number.isFinite(hs) || !Number.isFinite(as)) continue;
    const h = row(m.homeId);
    const a = row(m.awayId);
    h.played += 1; a.played += 1;
    h.gf += hs; h.ga += as; a.gf += as; a.ga += hs;
    if (hs > as) { h.won += 1; h.points += 3; a.lost += 1; h.form.push('W'); a.form.push('L'); }
    else if (hs < as) { a.won += 1; a.points += 3; h.lost += 1; h.form.push('L'); a.form.push('W'); }
    else { h.drawn += 1; a.drawn += 1; h.points += 1; a.points += 1; h.form.push('D'); a.form.push('D'); }
  }
  const out = Array.from(rows.values()).sort(
    (x, y) => y.points - x.points || (y.gf - y.ga) - (x.gf - x.ga) || y.gf - x.gf,
  );
  for (const r of out) r.form = r.form.slice(-5);
  return out;
}

/**
 * A match the snapshot says is finished, while a list still calls it in play.
 *
 * The day list and the competition body are rebuilt on a ten-minute clock, so a
 * match that ends can sit in a list reading "مباشر 90" for up to ten minutes after
 * its own page says finished. A finished match never becomes unfinished, so the fix
 * is targeted: rebuild that day, and drop the competition body and its table, the
 * moment a snapshot reports the result. The rebuild only happens when the cached
 * copy really does show the match unfinished, which is also what stops it looping -
 * the rebuilt copy is finished, so there is nothing left to correct.
 */
const finishedRefreshes = new Map();

function dayShowsMatchUnfinished(date, matchId) {
  const entry = dayCache._state?.get(date);
  const row = (entry?.body?.matches ?? []).find((m) => m?.id === matchId);
  return Boolean(row) && row.status !== 'finished';
}

function dropCompetitionBody(matchId) {
  for (const [key, hit] of leagueCache.entries()) {
    if (!key.startsWith('pitchapi:')) continue;
    if ((hit?.body?.matches ?? []).some((m) => m?.id === matchId)) leagueCache.delete(key);
  }
  // The table tab caches its own copy for ten minutes; a result that changed the
  // table means the computed tables are worth rebuilding.
  standingsCache._state?.clear?.();
}

function refreshAfterFinish(match) {
  // Runs behind a request, so nothing here may throw: a rebuild that fails leaves the
  // ten-minute clock to correct the list, which is what it did before this existed.
  try {
    const id = String(match?.id ?? '');
    if (!id) return;
    const at = Date.now();
    const last = finishedRefreshes.get(id) ?? 0;
    if (at - last < 5 * 60_000) return;
    const date = match.kickoff ? dayKey(match.kickoff, DEFAULT_TZ) : null;
    const staleList = date ? dayShowsMatchUnfinished(date, id) : false;
    if (!staleList) return;
    finishedRefreshes.set(id, at);
    dayCache.get(date, () => buildDayBody({ date, tz: DEFAULT_TZ }), { force: true })
      .catch(() => {});
    dropCompetitionBody(id);
  } catch { /* the ten-minute clock still corrects it */ }
}

/** Head every list row that has no round with the matchday its own match reported. */
function fillKnownRounds(matches) {
  if (!Array.isArray(matches) || !matchdays.size) return matches;
  for (const m of matches) {
    if (!m || !/^pa-/.test(String(m.id ?? ''))) continue;
    if (m.roundName?.ar || m.round?.ar || m.round?.en) continue;
    const day = matchdays.get(String(m.id));
    if (!day) continue;
    const r = roundFields({ matchday: day });
    if (!r?.roundName) continue;
    m.round = r.roundName;
    m.roundName = r.roundName;
    m.roundSort = r.roundSort;
  }
  return matches;
}

async function fillLiveScores(matches, { budgetMs = 2_500, concurrency = 3, seed = true } = {}) {
  if (!Array.isArray(matches) || !matches.length || !PITCH_KEY) return matches;
  // A row the fixture list already calls finished, with no score on it, is the one a
  // reader notices: the vendor's list lags the whistle, so the status arrives before
  // the result. Those are filled from the same snapshot, for a few hours after kick-off.
  const needsScore = (m) => {
    if (!m || !/^pa-/.test(String(m.id ?? ''))) return false;
    if (m.status === 'live') return true;
    // A row whose kick-off has passed and that the fixtures list still calls scheduled
    // is asked too: that is how a match the vendor has just started turns live with its
    // score and minute, instead of waiting for the list to catch up. The snapshot is
    // read from memory first, so this costs a vendor call only when it has to.
    if (m.status === 'upcoming') {
      const ko = Date.parse(m.kickoff ?? '');
      return Number.isFinite(ko) && Date.now() - ko > 0 && Date.now() - ko < 3 * 3600_000;
    }
    if (m.status !== 'finished') return false;
    if (m.homeScore !== null && m.homeScore !== undefined && m.awayScore !== null && m.awayScore !== undefined) return false;
    const ko = Date.parse(m.kickoff ?? '');
    return Number.isFinite(ko) && Date.now() - ko < 6 * 3600_000;
  };
  const live = matches.filter(needsScore);
  // A day with nothing in play still has rows worth learning a matchday for, so this
  // does not return early when the list is all scheduled: the seeding below runs
  // whether or not there is a live row to fill.
  const deadline = Date.now() + budgetMs;
  if (live.length) await mapLimit(live, concurrency, async (m) => {
    const vendorId = parsePitchMatchId(String(m.id));
    if (!vendorId) return null;
    let snap = peekPitchLive(vendorId);
    if (!snap) {
      const left = deadline - Date.now();
      if (left < 300) return null;
      snap = await Promise.race([
        fetchPitchLive({ matchId: vendorId, key: PITCH_KEY }).catch(() => null),
        sleep(left).then(() => null),
      ]);
    }
    if (!snap) return null;
    if (Number.isFinite(Number(snap.score_home))) m.homeScore = Number(snap.score_home);
    if (Number.isFinite(Number(snap.score_away))) m.awayScore = Number(snap.score_away);
    if (snap.status === 'finished') {
      if (m.status !== 'finished') {
        m.finishedFromSnapshot = true;
        // Behind this build: the lists that still show it in play are rebuilt now,
        // not on the next ten-minute tick.
        setTimeout(() => refreshAfterFinish(m), 0);
      }
      m.status = 'finished';
    } else if (snap.status === 'started' || snap.status === 'live') m.status = 'live';
    // The floor: a match the live feed has once reported in play stays in play until a
    // finish arrives, whatever the fixtures list or a later empty snapshot says.
    if (snap.everStarted && m.status !== 'finished' && m.status !== 'live') {
      m.status = 'live';
      delete m.delayed;
    }
    else if (m.status === 'live') {
      // The in-play feed is the authority on whether a whistle has gone. It says this
      // match has not started - and the live module keeps a match it has once seen
      // started at started - so the fixtures list is the one that is wrong, and the row
      // goes back to a late kick-off rather than a مباشر with nothing on it.
      const ko = Date.parse(m.kickoff ?? '');
      if (Number.isFinite(ko) && Date.now() - ko > 5 * 60_000) {
        m.status = 'upcoming';
        m.delayed = !startedWaitingFor({ status: 'upcoming', kickoff: m.kickoff });
        if (!m.delayed) m.startedWaiting = true;
        m.scheduledKickoff = m.scheduledKickoff ?? m.kickoff ?? null;
        delete m.minute;
        delete m.minuteLabel;
        delete m.minuteComputed;
        delete m.scoreSource;
      }
    }
    const { minute, minuteComputed } = minuteFor({
      vendorMinute: snap.clock?.minute ?? null, kickoff: m.kickoff, status: m.status,
    });
    if (minute !== null) { m.minute = minute; m.minuteComputed = minuteComputed; }
    if (snap.clock?.display) m.minuteLabel = snap.clock.display;
    m.scoreSource = 'pitchapi-live';
    m.liveAgeSeconds = snap.age_seconds ?? null;
    return null;
  });
  // A row with no round: the match's own resource says its matchday, so ask it while
  // the budget lasts, then remember it for every later list. A row in play is asked
  // first, because that is the one a reader is looking at; the rest are learned a few
  // per build, so a league fills in over an evening without a burst of vendor calls.
  const unknown = matches
    .filter((m) => m && /^pa-/.test(String(m.id ?? '')) && !m.roundName?.ar && !m.round?.ar && !m.round?.en && !matchdays.has(String(m.id)))
    .sort((a, b) => (b.status === 'live' ? 1 : 0) - (a.status === 'live' ? 1 : 0));
  if (seed && unknown.length && PITCH_KEY) {
    await mapLimit(unknown.slice(0, 4), 2, async (m) => {
      const vendorId = parsePitchMatchId(String(m.id));
      const left = deadline - Date.now();
      if (!vendorId || left < 400) return null;
      try {
        const pd = await Promise.race([
          fetchPitchDetail({ matchId: vendorId, key: PITCH_KEY, cache: pitchCache, finished: m.status === 'finished' }),
          sleep(left).then(() => null),
        ]);
        if (pd?.match) rememberMatchday(String(m.id), pd.match.round ?? null);
      } catch { /* a refusal here costs the heading, not the row */ }
      return null;
    });
  }
  return fillKnownRounds(matches);
}

async function buildDayBody({ date, tz }) {
  const deadline = Date.now() + DAY_BUDGET_MS;
  // The day already stored for this date, read once and used twice: to name a
  // competition this build lost, and to refuse a thinner rebuild at the end.
  const savedDay = await stageStore?.read(`day:v1:${date}`).catch(() => null);
  // Today's league record is fetched alongside the providers rather than after them, so
  // the status overlay at the end of this function reads a warm cache and the day feed
  // pays nothing for it. A failure here costs the overlay, never the day.
  if (date === cairoDate(new Date().toISOString())) leagueDay(date).catch(() => null);
  const partError = (id, provider, e) => ({ id, provider, name: L('', ''), country: L('', ''), matches: [], teams: {}, error: String(e?.message ?? e) });
  const [arab, football, extra, cups] = await Promise.all([
    withinBudget(arabParts({ date, tz }).catch((e) => [partError('arab', 'arab', e)]), deadline, [partError('arab', 'arab', 'timed out inside the day budget')]),
    withinBudget(footballDataParts().catch((e) => [partError('football-data', 'football-data.org', e)]), deadline, [partError('football-data', 'football-data.org', 'timed out inside the day budget')]),
    withinBudget(extraParts({ date, tz }), deadline, []),
    withinBudget(cupParts({ date, tz }).catch(() => []), deadline, []),
  ]);
  const parts = [...arab, ...football, ...extra, ...cups];
  const day = buildDay({ date, tz, parts, priority: dayPriority(DAY_LIST) });
  // A list that shows a live badge must show the score beside it.
  await fillLiveScores(day.matches).catch(() => day.matches);
  // Then the kick-off state, on the status the live fill left behind. A kick-off the
  // provider has not started, past its scheduled time, is one of two things and the
  // row says which: inside the grace it is a late kick-off (`delayed`); past the grace
  // the match has almost certainly begun and our numbers are the thing that is late
  // (`startedWaiting`). Neither invents a score or a minute.
  // Egypt's status comes from the league's own match record when a fixture of this day
  // is inside its window. This is the one source that knows a match is being played
  // while the vendor is still saying it has not started: it moves a row forward, fills
  // a minute only from the league's running clock, and never takes a score from a field
  // the league has not filled. A reading that ranks behind the row is recorded and
  // ignored, so nothing on screen goes backwards.
  const leagueMoves = await overlayEgyptMatches(day.matches, { teams: day.teams, now: Date.now() });
  const nowMs = Date.now();
  for (const m of day.matches ?? []) {
    const status = String(m.status ?? '').toLowerCase();
    const k = Date.parse(m.kickoff ?? '');
    if (!Number.isFinite(k)) continue;
    if (startedWaitingFor({ status, kickoff: m.kickoff, now: nowMs, cancelled: Boolean(m.cancelled) })) {
      m.startedWaiting = true;
      delete m.delayed;
      m.scheduledKickoff = m.scheduledKickoff ?? m.kickoff ?? null;
    } else if (status === 'upcoming' && nowMs - k > 5 * 60_000) {
      m.delayed = true;
      delete m.startedWaiting;
      m.scheduledKickoff = m.kickoff ?? null;
    } else {
      delete m.startedWaiting;
    }
  }
  fillKnownRounds(day.matches);
  // Every fixture the day list shows can be looked up on another provider when
  // football-data refuses, carried ones included.
  rememberDayFixtures(day);
  // The tables are warmed once the day feed has had the gate to itself, so the
  // first reader to open الترتيب does not pay the cold path.
  warmStandings();
  const described = await describeMissing(parts).catch(() => ({ missing: [], unread: [] }));
  // A competition the stored day carried that this build does not have at all is not a
  // quiet competition, it is a provider that answered nothing. football-data answers an
  // empty window for a competition whose fixture cache is cold, and that is a successful
  // answer with no error, so nothing would land in `missing` and a whole league would
  // vanish from the day without a word. It is listed as missing, with the reason.
  // Only against a day that is still recent, and only for today or later: a fixture list
  // can legitimately change over weeks, and a stored day from last month is not evidence
  // that today's build lost anything.
  const savedAt = savedDay?.updatedAt ? Date.parse(savedDay.updatedAt) : NaN;
  const savedRecent = Number.isFinite(savedAt) && Date.now() - savedAt < 6 * 60 * 60_000
    && String(date) >= dayKey(new Date().toISOString(), DEFAULT_TZ);
  const prevCompetitions = savedRecent ? (savedDay?.body?.competitions ?? []).filter((c) => c?.id) : [];
  const lostCompetitions = prevCompetitions.filter((c) => !(day.competitions ?? []).some((x) => x?.id === c.id));
  for (const lost of lostCompetitions) {
    if (described.missing.some((m) => m?.id === lost.id)) continue;
    described.missing.push({
      id: lost.id,
      name: lost.name ?? L('', ''),
      code: 'provider-empty',
      text: L('المزوّد رجّع المسابقة من غير أي مباريات', 'The provider returned the competition with no fixtures'),
      error: 'the stored day carried this competition; this build answered with no fixtures',
    });
  }
  const body = {
    ...day,
    // What the day expected and could not load, named and explained, beside the raw
    // errors that stay for diagnosis. `unread` is the part a screen must not draw:
    // competitions that have never been readable and hold nothing today.
    missing: described.missing,
    unread: described.unread,
    nextMatchday: nextMatchday({ date, tz, parts }),
    cap: DAY_LEAGUE_CAP,
    // What the league's own record did to this day: rows it moved forward, minutes it
    // filled in, readings that ranked behind the row, and status ids we have not seen.
    // Absent when it touched nothing, so the payload stays as it was for every other day.
    ...(leagueMoves.moved.length || leagueMoves.minuteFilled.length || leagueMoves.behind.length
      || leagueMoves.unknown.length || leagueMoves.error
      ? {
        leagueStatus: {
          source: 'egyptianproleague league service',
          ...(leagueMoves.error ? { error: leagueMoves.error } : {}),
          ...(leagueMoves.rows ? { rows: leagueMoves.rows } : {}),
          ...(leagueMoves.moved.length ? { moved: leagueMoves.moved } : {}),
          ...(leagueMoves.minuteFilled.length ? { minuteFilled: leagueMoves.minuteFilled } : {}),
          ...(leagueMoves.behind.length ? { behind: leagueMoves.behind } : {}),
          ...(leagueMoves.unknown.length ? { unknownStatus: leagueMoves.unknown } : {}),
        },
      }
      : {}),
  };
  // Whether this build is missing anything it expected. A partial day is a copy to fall
  // back on, never a replacement for a complete one.
  const partial = (body.missing?.length ?? 0) > 0;
  // A rebuild that lost competitions to a rate limit must not replace a day that had
  // them. The provider's minute is spent by a burst - a forced read on top of the
  // warmer, say - and the answer to that is to keep the fuller day we already built
  // and try again on the next cycle, not to hand readers a shorter one for ten
  // minutes. Only a body with more missing entries AND fewer matches is refused, and
  // only while the one it would replace is from the same day and under six hours old.
  try {
    const saved = savedDay;
    const prev = saved?.body;
    const prevAt = saved?.updatedAt ? Date.parse(saved.updatedAt) : NaN;
    // Thirty minutes, not hours: a day held back is a day going stale, and a provider that
    // keeps refusing one competition must not freeze the whole list until midnight. After
    // half an hour the fresh build wins, with its missing entry printed on the row.
    const prevFresh = Number.isFinite(prevAt) && Date.now() - prevAt < 30 * 60_000;
    // Once only: a day that was already held back is not held back again, so a provider
    // that keeps refusing cannot keep the same body alive build after build.
    // The test is matches and competitions, not missing counts: a competition that
    // answered with an empty window raises no missing entry at all, which is exactly how
    // a thin day slipped through. Fewer matches than the stored day, or a competition it
    // had and this build does not, is a worse day whatever the flags say.
    // A competition with nothing on the day is not something the day lost: the cup path
    // and the goal-api path carried the same ties, the twin rule emptied one of them, and
    // the day now drops it. Counting that as a loss held the emptied entry back in place
    // build after build.
    // Lost means the competition is gone, not that its id changed: the day merges two
    // entries for one cup into one, and counting that as a loss restored the body with
    // both of them in it - the duplicate came back build after build.
    const nameKey = (c) => String(c?.name?.ar ?? c?.name?.en ?? '').trim();
    const lostFromPrev = (prev?.competitions ?? [])
      .filter((c) => (c?.matches?.length ?? 0) > 0)
      .filter((c) => !(body.competitions ?? []).some((x) => x?.id === c?.id || (nameKey(x) && nameKey(x) === nameKey(c))))
      .map((c) => c?.id);
    // A build that is missing a competition it expected never replaces a complete stored
    // day: the stored one is the truth we already had, and a thin day looks like a quiet
    // night. Six hours, so a genuinely changed fixture list is not pinned forever.
    const prevComplete = Boolean(prev) && prev.partial !== true
      && Number.isFinite(prevAt) && Date.now() - prevAt < 6 * 60 * 60_000;
    const worse = (prevFresh && !prev?.carried
      && (lostFromPrev.length > 0 || (body.matches?.length ?? 0) < (prev?.matches?.length ?? 0)))
      || (partial && prevComplete);
    if (worse) {
      const note = `rebuild lost ${(body.missing?.length ?? 0) - (prev?.missing?.length ?? 0)} competitions to the provider, kept the day built at ${saved.updatedAt}`;
      const kept = [...(prev?.notes ?? []).filter((n) => !String(n).startsWith('rebuild lost'))].slice(-3);
      return { ...prev, carried: true, notes: [...kept, note] };
    }
  } catch { /* a store read that fails costs the guard, not the day */ }
  // A day built while something was absent is marked. Nothing downstream may serve it as
  // the whole day, and a copy that is marked stops being usable within minutes rather
  // than answering for hours.
  // `missing` only: a competition that has never been readable and holds nothing today is
  // a stable answer, not a gap, and marking those days partial would cost them the long
  // usable window for nothing.
  if (partial) body.partial = true;
  return body;
}

/** The dates a reader is most likely to open: today and the three after it. */
function dayWarmDates(tz = DEFAULT_TZ, count = 4) {
  const out = [];
  const now = Date.now();
  for (let i = 0; i < count; i += 1) {
    // The date the app asks for is a Cairo calendar date, not UTC's.
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' })
      .format(new Date(now + i * 24 * 60 * 60_000));
    out.push(parts);
  }
  return out;
}

/**
 * Build the days a reader is about to open, before they open them.
 *
 * The morning's first tap on اليوم is the one that cannot be answered from a cache
 * nobody has filled yet. One day at a time and spaced out, because three day builds
 * back to back is the burst that spends a rate-limited provider's minute.
 */
let warmCycle = 0;
async function warmDayCache({ count = 4, gapMs = 20_000 } = {}) {
  const dates = dayWarmDates(DEFAULT_TZ, count);
  // The four a reader opens first are warmed every cycle - today and the next three,
  // so a date nobody has asked for is already built before anyone asks. One date
  // further ahead joins each cycle, so the week fills in over an hour: without it
  // every date a reader taps past the fourth costs a full build the first time.
  const ahead = dayWarmDates(DEFAULT_TZ, count + 5).slice(count);
  if (ahead.length) dates.push(ahead[warmCycle++ % ahead.length]);
  for (let i = 0; i < dates.length; i += 1) {
    if (i > 0) await sleep(gapMs);
    const date = dates[i];
    try {
      await dayCache.get(date, () => buildDayBody({ date, tz: DEFAULT_TZ }), { force: true });
    } catch { /* a day that will not build costs nothing here */ }
  }
}

/* ------------------------------------------------------------------ *
 * Standings and scorers.
 *
 * One endpoint for the app: a competition is asked for by the id it is drawn
 * with, and the server decides which provider can answer. Official tables come
 * from football-data.org and GOAL API; PitchAPI publishes no standings at all,
 * so its table is computed from the finished fixtures it already serves. When
 * nothing can answer, the answer is an empty table plus a sentence the app can
 * print in Arabic - never a table of zeros that reads as real.
 * ------------------------------------------------------------------ */

/**
 * A table changes at most once a matchday, so a football-data table is kept for
 * six hours: that removes almost every standings call from the 10-a-minute
 * budget, which the day feed needs. The other providers are cheap enough to
 * refresh every ten minutes.
 */
const TABLE_TTL_FD = 6 * 60 * 60_000;
const TABLE_TTL = 10 * 60_000;
const standingsCache = createStandingsCache({ ttlMs: TABLE_TTL, store: stageStore, prefix: 'standings:v1' });

const NO_TABLE = L('مفيش جدول ترتيب متاح للبطولة دي', 'No table is available for this competition');
/**
 * One build per competition, shared by everyone asking for it, and a ceiling on
 * how long a reader waits for it.
 *
 * A cold instance built the Premier League table in 20.9 seconds: five vendor
 * calls, one after another, on the first request that asked. The reader cannot
 * be left watching nothing, so the request is capped and answered with "try
 * again in a moment" while the build it started carries on and fills the cache
 * for the next one. The same build is shared, so a second reader joins the first
 * instead of starting another.
 */
const STANDINGS_WAIT_MS = 6000;
const standingsInflight = new Map();

/**
 * The last table we actually built, kept in memory and in the database.
 *
 * A table is cheap to answer and a scorer list is not: Egypt's list is summed from the
 * season's matches through several calls, and the app's own screen waited three seconds
 * for the table it already had. So the table answers at once, and the whole answer -
 * table and scorers together - is kept as the fallback for the next reader. A reader
 * whose scorers are still being summed gets the table now and last time's list, marked
 * stale, instead of a spinner.
 */
const STANDINGS_LAST_PREFIX = 'standings-last:v1';
const standingsLast = new Map();
const standingsLastKey = (args) => `${args.id}|${args.season ?? ''}|${args.part ?? 'all'}`;

function rememberStandings(args, result) {
  if (!result?.table?.length) return;
  const key = standingsLastKey(args);
  standingsLast.set(key, result);
  stageStore?.write(`${STANDINGS_LAST_PREFIX}:${key}`, result).catch(() => {});
}

async function lastStandings(args) {
  const key = standingsLastKey(args);
  const held = standingsLast.get(key);
  if (held?.table?.length) return held;
  if (!stageStore) return null;
  const row = await Promise.race([
    stageStore.read(`${STANDINGS_LAST_PREFIX}:${key}`),
    sleep(1200).then(() => null),
  ]).catch(() => null);
  const body = row?.body;
  if (!body?.table?.length) return null;
  standingsLast.set(key, body);
  return body;
}

/** How long the table waits for its scorers before answering with the stored list. */
const SCORERS_PATIENCE_MS = 700;

function standingsNow(args) {
  const key = `${args.id}|${args.season ?? ''}|${args.part ?? 'all'}`;
  const held = standingsInflight.get(key);
  if (held) return held;
  const run = resolveStandings(args);
  // A caller that gives up on the wait must not leave an unhandled rejection
  // behind when the build it abandoned fails.
  run.catch(() => {});
  standingsInflight.set(key, run);
  run.finally(() => { standingsInflight.delete(key); }).catch(() => {});
  return run;
}

/** The competitions the app opens a table for, warmed one after another. */
const WARM_LEAGUES = ['pl', 'pd', 'sa', 'bl1', 'fl1'];
let warmStarted = false;

function warmStandings() {
  if (warmStarted) return;
  warmStarted = true;
  const season = new Date().getFullYear();
  const run = async () => {
    for (const id of WARM_LEAGUES) {
      try {
        await standingsNow({ id, part: 'all', season });
      } catch { /* the next reader still builds it, inside the ceiling */ }
      await sleep(300);
    }
  };
  // After the day feed's own first build has had the gate to itself.
  setTimeout(() => { run().catch(() => {}); }, 1500);
}

const STANDINGS_WARMING = L(
  'الترتيب بيتجهز دلوقتي، جرّب تاني بعد لحظات',
  'The table is being prepared just now, try again in a moment',
);

const NO_SCORERS = L('قايمة الهدافين مش متاحة للبطولة دي', 'No scorers list is available for this competition');
const SCORERS_LATER = L('قايمة الهدافين مش جاهزة دلوقتي، جرّب تاني', 'The scorers list is not ready just now, try again shortly');
const COMPUTED_TABLE = L('الجدول محسوب من نتايج الماتشات', 'Table computed from the results in the feed');

/** The ids the app already draws a competition with, resolved to its provider. */
const FEED_TARGETS = {
  'pa-egy': { provider: 'pitchapi', vendorId: 'l_46aZMC', key: 'egy', name: L('الدوري المصري', 'Egyptian Premier League'), country: L('مصر', 'Egypt') },
  'pa-ksa': { provider: 'pitchapi', vendorId: 'l_0Lpz1f', key: 'ksa', name: L('دوري روشن السعودي', 'Saudi Pro League'), country: L('السعودية', 'Saudi Arabia') },
  'go-ksa': { provider: 'goalapi', vendorId: 'cmr77dvw600b9rx06euixf818', key: 'ksa', name: L('دوري روشن السعودي', 'Saudi Pro League'), country: L('السعودية', 'Saudi Arabia') },
  'go-egy': { provider: 'goalapi', vendorId: 'cmr77dwd000irrx06go0ax033', key: 'egy', name: L('الدوري المصري', 'Egyptian Premier League'), country: L('مصر', 'Egypt') },
};

/**
 * The big-five competition a catalogue name points at, when the catalogue
 * spells it shorter than football-data does.
 *
 * The catalogue calls the Premier League "الدوري الإنجليزي" while football-data's
 * own name is "الدوري الإنجليزي الممتاز", so the whole-name key missed and a
 * catalogue row got a computed table with no scorers for a competition
 * football-data publishes in full. The country has to agree too, so Brazil's
 * Serie A is still not Italy's, and a lower division's longer name ("الدوري
 * الإنجليزي - الدرجة الأولى") does not start the top flight's name, so it does
 * not match.
 */
function fdByArabicPrefix(ar, country) {
  if (!ar) return null;
  for (const [id, name] of Object.entries(NAMES)) {
    if (!String(name.ar).startsWith(ar)) continue;
    if (country?.en && COUNTRIES[id]?.en && COUNTRIES[id].en !== country.en) continue;
    return id;
  }
  return null;
}

/** Official tables first, then computed ones. */
const PROVIDER_RANK = { 'football-data': 0, goalapi: 1, pitchapi: 2 };

/** Arabic competition name -> football-data id, for the big five. */
const FD_BY_AR = Object.fromEntries(Object.entries(NAMES).map(([id, n]) => [n.ar, id]));

const goalKeyFor = (vendorId) => GOAL_LEAGUES.find((l) => l.id === vendorId)?.key ?? vendorId;
const pitchKeyFor = (vendorId) => PITCH_LEAGUES.find((l) => l.id === vendorId)?.key ?? vendorId;

/** The league id the app keys a competition by; its clubs carry the same prefix. */
const leagueIdOf = (cand) => (cand.provider === 'goalapi' ? `go-${cand.key}` : cand.provider === 'pitchapi' ? `pa-${cand.key}` : cand.key);

const defOf = (cand) => ({
  key: cand.key, id: cand.vendorId, season: '2026/2027',
  name: cand.name ?? L('', ''), country: cand.country ?? L('', ''),
  short: String(cand.name?.en ?? cand.key).replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'LG',
  color: '#121722', colorAlt: '#B7FF3C', logoUrl: cand.logoUrl ?? undefined,
});

/**
 * Every (provider, vendor id) that could serve this competition, official
 * sources first. A competition can be listed by both providers: Egypt's
 * fixtures come from PitchAPI, but GOAL owns the official table for it, so the
 * catalogue is searched for the same competition under the other provider too.
 */
async function standingsCandidates(id, provider, vendorId) {
  const out = [];
  const push = (c) => {
    if (!c || !c.provider || !c.vendorId) return;
    const found = out.find((x) => x.provider === c.provider && x.vendorId === c.vendorId);
    if (found) {
      // A later row can know more than the bare id did: the catalogue carries
      // the display name, country and logo that the id alone does not.
      for (const k of ['name', 'country', 'logoUrl', 'code', 'key']) {
        if (found[k] === undefined && c[k] !== undefined) found[k] = c[k];
      }
      return;
    }
    out.push({ ...c });
  };

  if (provider && vendorId) {
    push({
      provider, vendorId,
      key: provider === 'goalapi' ? goalKeyFor(vendorId) : provider === 'pitchapi' ? pitchKeyFor(vendorId) : id,
      code: provider === 'football-data' ? CODES[id] : undefined,
    });
  }
  if (CODES[id]) push({ provider: 'football-data', vendorId: id, key: id, code: CODES[id], name: NAMES[id], country: COUNTRIES[id] });
  const feed = FEED_TARGETS[id];
  if (feed) {
    push({ ...feed });
    // The same competition under another provider. Egypt's fixtures come from
    // PitchAPI, but GOAL owns its official table, so both are candidates and
    // the official one wins.
    for (const other of Object.values(FEED_TARGETS)) {
      if (other !== feed && other.key === feed.key) push({ ...other });
    }
  }
  if (id.startsWith('pa-')) { const v = id.slice(3); push({ provider: 'pitchapi', vendorId: v, key: pitchKeyFor(v) }); }
  if (id.startsWith('go-')) { const v = id.slice(3); push({ provider: 'goalapi', vendorId: v, key: goalKeyFor(v) }); }

  try {
    const cat = await catalogueCache.get();
    const row = cat.find((c) => c.id === id || c.feedId === id || c.vendorId === id);
    if (row) {
      const keyOf = (r) => (r.provider === 'goalapi' ? goalKeyFor(r.vendorId) : pitchKeyFor(r.vendorId));
      push({ provider: row.provider, vendorId: row.vendorId, key: keyOf(row), name: row.name, country: row.country, logoUrl: row.logo });
      if (row.name?.ar) {
        for (const other of cat) {
          if (other.provider === row.provider || other.name?.ar !== row.name.ar) continue;
          if (row.country?.en && other.country?.en && other.country.en !== row.country.en) continue;
          push({ provider: other.provider, vendorId: other.vendorId, key: keyOf(other), name: other.name, country: other.country, logoUrl: other.logo });
        }
      }
    }
  } catch { /* the fixed ids above still answer when the catalogue is down */ }

  // The big five are served from football-data.org by the day feed, and only
  // football-data publishes their scorers. A catalogue row naming the Premier
  // League (PitchAPI lists it too) must open that table and those scorers, not
  // a computed table with no scorers at all. Matched on the Arabic name, which
  // the catalogue gives by country, so Brazil's Serie A is not Italy's.
  for (const cand of [...out]) {
    // Only an actual Arabic name can match the Arabic table: a row whose Arabic
    // falls back to its English name must not be looked up as if it were one.
    const arabic = /[\u0600-\u06FF]/.test(String(cand.name?.ar ?? '')) ? cand.name.ar : null;
    const fd = arabic ? (FD_BY_AR[arabic] ?? fdByArabicPrefix(arabic, cand.country)) : null;
    if (fd) push({ provider: 'football-data', vendorId: fd, key: fd, code: CODES[fd], name: NAMES[fd], country: COUNTRIES[fd] });
  }

  return out.sort((a, b) => (PROVIDER_RANK[a.provider] ?? 9) - (PROVIDER_RANK[b.provider] ?? 9));
}

/**
 * A competition whose official table comes from a provider other than the one
 * the app draws it from. Egypt is the case: the day feed serves its fixtures
 * from PitchAPI (pa-egy), while GOAL owns the official table. A table keyed by
 * GOAL's club ids would open a club screen the app has never heard of, so its
 * rows are pointed at the app's own clubs by name before they are returned.
 */
const SERVE_AS = {
  'goalapi:egy': { provider: 'pitchapi', vendorId: 'l_46aZMC', key: 'egy' },
};

async function alignToAppClubs(cand, table, teams) {
  const target = SERVE_AS[`${cand.provider}:${cand.key}`];
  if (!target || !table?.length) return { table, teams };
  try {
    const body = await leagueBody(target.provider, target.vendorId, defOf({ ...cand, ...target }));
    const index = clubIndex(body.teams ?? {});
    const rows = table.map((row) => {
      const team = teams[row.teamId];
      const hit = team ? index.get(canonicalClub(team.name?.en)) : null;
      return hit ? { ...row, teamId: hit } : row;
    });
    // The app's own clubs carry the bundled crests and the ids its fixtures use.
    return { table: rows, teams: { ...teams, ...(body.teams ?? {}) } };
  } catch {
    return { table, teams };
  }
}

/** One competition's table, cached, from the provider that owns it. */
async function standingsTable(cand, season, force) {
  const ttlMs = cand.provider === 'football-data' ? TABLE_TTL_FD : TABLE_TTL;
  const dbKey = `table:v1:${cand.provider}:${cand.vendorId}:${season}`;
  return standingsCache.get(`table:${cand.provider}:${cand.vendorId}:${season}`, async () => {
    if (cand.provider === 'football-data') {
      const code = cand.code ?? CODES[cand.key];
      try {
        await fdGate();
        const body = await get(`/competitions/${code}/standings?season=${season}`);
        const mapped = { ...mapFdStandings(cand.key, body, cand.country), tableSource: 'official' };
        if (mapped.table?.length) stageStore?.write(dbKey, mapped).catch((e) => console.warn(`[table] store ${dbKey} failed:`, String(e?.message ?? e)));
        return mapped;
      } catch (e) {
        const row = await stageStore?.read(dbKey).catch(() => null);
        if (row?.body?.table?.length) return { ...row.body, durable: true, stale: true };
        throw e;
      }
    }
    if (cand.provider === 'goalapi') {
      const rows = await fetchStandingsById(cand.vendorId, GOAL_KEY);
      const mapped = { ...mapGoalTable(cand.key, rows, defOf(cand), cand.country), tableSource: 'official' };
      if (mapped.table?.length) stageStore?.write(dbKey, mapped).catch(() => {});
      return mapped;
    }
    // PitchAPI: no standings endpoint, so the table is the one its adapter
    // computes from finished fixtures.
    const body = await leagueBody('pitchapi', cand.vendorId, defOf(cand));
    const leagueId = body.leagues?.[0]?.id;
    return { table: body.standings?.[leagueId] ?? [], teams: body.teams ?? {}, tableSource: 'computed' };
  }, { force, ttlMs });
}

/** One competition's top scorers. PitchAPI publishes none, so it is skipped. */
/**
 * A face for each scorer row, from Wikipedia and Wikidata (see
 * scorer-photos.mjs). Neither provider publishes one: football-data's scorer
 * object has no photo field and GOAL's top-scorers rows have no photo field, so
 * every competition got the same treatment rather than only the Spanish one.
 *
 * A row that cannot be matched keeps no photo field at all - not an empty string
 * and not a guessed face - so the app can draw initials and nobody sees a
 * stranger's photograph over a player's name.
 */
/** A competition shows faces only when most of its rows have one. */
const SCORER_PHOTO_MIN_SHARE = 0.6;

async function attachScorerPhotos(scorers, teams) {
  if (!Array.isArray(scorers) || !scorers.length) return scorers;
  // Two at a time, not four: Wikipedia rate limits by client, and a burst is
  // what turned a card of faces into a card of initials.
  const rows = await mapLimit(scorers, 2, async (row) => {
    const club = teams?.[row.teamId]?.name?.en ?? '';
    // A GOAL-sourced row carries go-<key>-<vendorTeamId>; the vendor id is what
    // their player search matches on.
    const vendorTeamId = /^go-.+-(.+)$/.exec(String(row.teamId ?? ''))?.[1] ?? null;
    try {
      const photo = await findScorerPhoto({
        name: row.name?.en ?? '', club, vendorTeamId, goalKey: GOAL_KEY, cache: scorerPhotoCache,
      });
      // The Arabic name, from an Arabic source with a provable link to this
      // player - never generated. Null means the app shows the Latin name.
      let ar = null;
      try {
        ar = await findArabicName({
          name: row.name?.en ?? '', club, vendorTeamId, goalKey: GOAL_KEY, cache: playerNameCache,
        });
      } catch {
        ar = null;
      }
      // No Arabic name from the name source: the Arabic Wikipedia's own title for
      // this player is the name, and it is a real one rather than a transliteration.
      if (!ar) {
        try {
          ar = await arabicNameFromWikipedia({ name: row.name?.en ?? '' });
        } catch {
          ar = null;
        }
      }
      return {
        ...row,
        // The resolved Arabic name, then whatever Arabic the row already had,
        // then the Latin name - never null while a name exists at all.
        name: { ar: ar ?? row.name?.ar ?? row.name?.en ?? '', en: row.name?.en ?? ar ?? '' },
        photoUrl: photo?.url ?? null,
        ...(photo ? { photo } : {}),
      };
    } catch {
      return { ...row, photoUrl: null };
    }
  });
  const withPhoto = rows.filter((r) => r.photo);
  persistPlayerArabicNames();
  if (!withPhoto.length) { persistScorerPhotos(); return rows; }
  const credits = await fetchCredits(withPhoto.map((r) => r.photo));
  persistScorerPhotos();
  return rows.map((r) => {
    if (!r.photo) return r;
    const credit = credits.get(r.photo.file) ?? null;
    // A Commons file we cannot credit is a file we may not show. The row keeps
    // its name and the app draws a silhouette, which is the honest answer; a
    // generic "from Wikimedia Commons" line does not satisfy the licence.
    if (!creditComplete(credit)) {
      return { ...r, photoUrl: null, photo: null, photoCreditMissing: true };
    }
    return {
      ...r,
      photoSource: 'commons',
      photo: {
        ...r.photo,
        photoSource: 'commons',
        credit: {
          ...credit,
          // We serve Commons' own thumbnail, which is a resized copy of the
          // original; nothing here is cropped.
          resized: /\/thumb\//.test(String(r.photo.url ?? '')),
          cropped: false,
        },
      },
      photoCredit: {
        ...credit,
        resized: /\/thumb\//.test(String(r.photo.url ?? '')),
        cropped: false,
      },
    };
  });
}

async function standingsScorers(cand, season, teams, force) {
  const ttlMs = cand.provider === 'football-data' ? TABLE_TTL_FD : TABLE_TTL;
  // The list also lives in Postgres. The free host wipes the container on every
  // deploy, and a scorers list that has to be rebuilt from scratch each time is a
  // list that is empty whenever the account's ten-a-minute budget happens to be
  // spent - which is exactly what a reader saw. Memory first, then the database,
  // and only a real answer is stored.
  const dbKey = `scorers:v1:${cand.provider}:${cand.vendorId}:${season}`;
  return standingsCache.get(`scorers:${cand.provider}:${cand.vendorId}:${season}`, async () => {
    const own = { ...teams };
    try {
      let result;
      if (cand.provider === 'football-data') {
        const code = cand.code ?? CODES[cand.key];
        await fdGate();
        const body = await get(`/competitions/${code}/scorers?season=${season}&limit=50`);
        const scorers = mapFdScorers(cand.key, body, own, cand.country);
        // The provider's own answer travels with ours: if its shape changes, the
        // list can be re-normalised without spending another request on it.
        result = { scorers: await attachScorerPhotos(scorers, own), teams: own, scorersSource: 'official', raw: body };
      } else {
        const raw = await fetchGoalTopScorers(cand.vendorId, GOAL_KEY);
        const scorers = mapGoalScorers(cand.key, raw, own, cand.country);
        // GOAL publishes its own table; it is not the competition's official list,
        // and the payload names the source it actually came from.
        result = { scorers: await attachScorerPhotos(scorers, own), teams: own, scorersSource: 'goal.com' };
      }
      if (result.scorers?.length) {
        stageStore?.write(dbKey, result).then((ok) => {
          if (!ok) console.warn(`[scorers] could not store ${dbKey}`);
        }).catch((e) => console.warn(`[scorers] store ${dbKey} failed:`, String(e?.message ?? e)));
      }
      return result;
    } catch (e) {
      const row = await stageStore?.read(dbKey).catch(() => null);
      if (row?.body?.scorers?.length) return { ...row.body, durable: true, stale: true };
      throw e;
    }
  }, { force, ttlMs });
}

/* ------------------------------------------------------------------ *
 * The table and the scorers for one competition, from whichever source
 * answers.
 *
 * /api/standings is this function with a status code on top, and /api/league
 * fills its own standings[leagueId] and scorers[leagueId] from it, so the tab
 * shows one table whichever of the two the app read first.
 * ------------------------------------------------------------------ */

/**
 * Egypt's scorers from FilGoal, the only free source that carries them.
 *
 * GOAL owns the official list and refuses us for hours at a time; ESPN has no
 * Egyptian competition. FilGoal publishes it on a page its robots.txt allows, so
 * it is read once every six hours and kept in Postgres in between - the screen
 * reads the stored list, and a page that changes shape leaves the last good list
 * standing rather than an empty one.
 */
const EGYPT_KEY = 'scorers:v1:egypt';
// The last reason the fuller page could not be read, so the payload can say why the
// list is the short one instead of leaving it to be guessed from a row count.
let egyptLastError = null;
// When the fuller page was last tried and whether it answered, so a failing page is
// retried every ten minutes rather than on every request.
const egyptLastTry = { at: 0, ok: false };
const EGYPT_TTL = 6 * 60 * 60_000;

/**
 * Egypt's scorer table, summed from PitchAPI's per-match player lines.
 *
 * The crawl runs off the request path, a few matches per tick, and keeps its progress
 * in Postgres so a deploy resumes rather than starting again. The list is only served
 * once every finished match of the season has been summed: a half-summed table is not
 * a shorter table, it is a wrong one.
 */
// The Egyptian season starts in August and runs into the following summer, so the
// calendar year is the wrong label: on 1 January every store keyed by it started empty
// and the season's ratings, cards and match rows were left behind in the old key - a
// night's quiet-hours work gone at midnight. The label is the year the season began.
const EGYPT_AGG_SEASON = () => {
  const now = new Date();
  return now.getMonth() >= 7 ? now.getFullYear() : now.getFullYear() - 1;
};
const EGYPT_AGG_BATCH = 6;
const EGYPT_AGG_GAP_MS = 5_000;
let egyptAggRunning = false;
/** The last Egyptian table this process built, so a slow rebuild never empties the tab. */
let lastStanding = null;
// The last reason a match could not be read, so the status route can say it.
let lastEgyptAggError = null;

const egyptAggKey = () => `egypt-agg:v1:${EGYPT_AGG_SEASON()}`;
/**
 * Every player's line in every finished match of the season.
 *
 * The totals above answer "how many", this answers "which ones": for each match a
 * player appears in, the competition, the date, the opponent, his goals, assists,
 * cards and the vendor's rating. It is filled by the same crawl, from the same
 * per-match payload, and kept apart from the totals so a half-filled match list can
 * never thin the scorer table.
 */
const egyptMatchesKey = () => `egypt-matches:v1:${EGYPT_AGG_SEASON()}`;

async function readEgyptAgg() {
  const row = await stageStore?.read(egyptAggKey()).catch(() => null);
  return row?.body ?? null;
}

async function readEgyptMatches() {
  const row = await stageStore?.read(egyptMatchesKey()).catch(() => null);
  return row?.body ?? null;
}

/**
 * A match page's cards and ratings, written into the per-match store.
 *
 * The vendor's per-match player lines carry goals and assists only, so the store has no
 * cards and no rating for any match. Both are in the match detail we fetch when someone
 * opens a match - the lineups carry contributions {goals, assists, yellow, red} and a
 * rating - so opening a match fills that match's rows. Only for a match the crawl has
 * already marked done, and only fields the row does not already have, so the two writers
 * cannot fight over a value. Coverage therefore grows with the matches we actually hold.
 */
const egyptDetailKey = () => `egypt-details:v1:${EGYPT_AGG_SEASON()}`;
let egyptDetailRunning = false;

/**
 * The quiet-hours pass that fills the season's cards and ratings.
 *
 * Every finished match needs its detail read once to get cards and a rating per player,
 * which is 128 detail fetches - about seventeen minutes of vendor calls at eight seconds
 * apart. It runs only between 23:00 and 06:00 Cairo, so it never competes with the live
 * reads a match screen needs, and it stops entirely while any Egyptian fixture is inside
 * its window. Progress is kept in the database per match, so a restart resumes instead of
 * starting the season again.
 */
async function runEgyptDetailPass({ now = Date.now(), perTick = 8, gapMs = 8_000 } = {}) {
  if (egyptDetailRunning || !PITCH_KEY || !stageStore) return 0;
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: DEFAULT_TZ, hour: '2-digit', hour12: false }).format(new Date(now)));
  if (!(hour >= 23 || hour < 6)) return 0;
  egyptDetailRunning = true;
  try {
    const body = await teamLeagueBody('pa-egy');
    const finished = (body?.matches ?? []).filter((m) => m.status === 'finished' && m.id);
    // The live path comes first: while any Egyptian fixture is in its window, this pass
    // does not spend a single vendor call.
    if (finished.some((m) => inWindow(m.kickoff, now))) return 0;
    const state = (await stageStore.read(egyptDetailKey()).catch(() => null))?.body ?? { done: [] };
    const done = new Set(state.done ?? []);
    const pending = finished.filter((m) => !done.has(m.id)).slice(0, perTick);
    let filled = 0;
    for (const match of pending) {
      try {
        const detail = await fillLineupArabic(await buildMatchDetail({
          id: match.id, leagueId: 'pa-egy', key: KEY, pitchKey: PITCH_KEY, gate: warmGate,
          seasonCache, pitchCache, pitchSeasonCache,
        }));
        await recordEgyptMatchDetail(match.id, detail).catch(() => null);
        done.add(match.id);
        await stageStore.write(egyptDetailKey(), { done: [...done], expected: finished.length, updatedAt: new Date().toISOString() }).catch(() => {});
        filled += 1;
      } catch (e) {
        // A read that fails leaves the match pending rather than marking it done, and a
        // rate limit ends the tick so the live path is never queued behind this.
        console.warn('[egypt-details] match failed:', match.id, String(e?.message ?? e));
        if (/\b429\b/.test(String(e?.message ?? e))) break;
      }
      await sleep(gapMs);
    }
    if (filled) console.log(`[egypt-details] filled ${filled}, ${done.size}/${finished.length} done`);
    return filled;
  } finally {
    egyptDetailRunning = false;
  }
}

async function recordEgyptMatchDetail(matchId, body) {
  if (!stageStore || !String(matchId ?? '').startsWith('pa-egy-')) return;
  const state = await readEgyptMatches().catch(() => null);
  if (!state?.byPlayer || !(state.done ?? []).includes(matchId)) return;
  const lines = [];
  for (const side of body?.detail?.lineups ?? []) {
    for (const p of [...(side?.starters ?? []), ...(side?.bench ?? [])]) {
      if (!p?.playerId) continue;
      const c = p.contributions ?? {};
      lines.push({ playerId: String(p.playerId), yellow: c.yellow, red: c.red, rating: p.rating });
    }
  }
  if (!lines.length) return;
  const byPlayer = { ...state.byPlayer };
  let changed = false;
  for (const line of lines) {
    const rows = byPlayer[line.playerId];
    if (!Array.isArray(rows)) continue;
    const idx = rows.findIndex((r) => r.matchId === matchId);
    if (idx < 0) continue;
    const row = rows[idx];
    const patch = {};
    if (Number.isFinite(line.yellow) && row.yellow === undefined) patch.yellow = line.yellow;
    if (Number.isFinite(line.red) && row.red === undefined) patch.red = line.red;
    if (Number.isFinite(line.rating) && row.rating === undefined) { patch.rating = line.rating; patch.ratingSource = 'vendor'; }
    if (!Object.keys(patch).length) continue;
    const next = [...rows];
    next[idx] = { ...row, ...patch };
    byPlayer[line.playerId] = next;
    changed = true;
  }
  if (!changed) return;
  await stageStore.write(egyptMatchesKey(), { ...state, byPlayer, updatedAt: new Date().toISOString() })
    .catch((e) => console.warn('[egypt-matches] detail merge failed:', String(e?.message ?? e)));
}

/**
 * One match's player lines -> one row per player, with the match around them.
 *
 * The club comes from the league body (Arabic natively) and the opponent is the other
 * side of that fixture. A field the vendor did not send is left out rather than set to
 * zero: an unknown card count is not "no cards".
 */
function addMatchRows(byPlayer, match, body, contributions) {
  const next = { ...byPlayer };
  for (const c of contributions ?? []) {
    const teamId = String(c.teamId ?? '');
    const homeId = String(match.homeId ?? '');
    const isHome = Boolean(teamId) && homeId.endsWith(teamId);
    const oppId = isHome ? match.awayId : match.homeId;
    const opp = body?.teams?.[oppId]?.name ?? null;
    const row = {
      matchId: match.id,
      kickoff: match.kickoff ?? null,
      competition: match.competition ?? null,
      opponent: opp,
      home: isHome,
      goals: c.goals ?? 0,
      assists: c.assists ?? 0,
      ...(c.yellow !== undefined ? { yellow: c.yellow } : {}),
      ...(c.red !== undefined ? { red: c.red } : {}),
      ...(c.rating !== undefined ? { rating: c.rating, ratingSource: 'vendor' } : {}),
    };
    const list = next[c.playerId] ?? [];
    if (!list.some((r) => r.matchId === row.matchId)) next[c.playerId] = [...list, row];
  }
  return next;
}

/** One pass: sum the next few finished matches into the stored totals. */
async function runEgyptAggregation() {
  if (egyptAggRunning || !PITCH_KEY || !stageStore) return;
  egyptAggRunning = true;
  try {
    const body = await teamLeagueBody('pa-egy');
    const finished = (body?.matches ?? []).filter((m) => m.status === 'finished' && m.id);
    if (!finished.length) return;
    const state = (await readEgyptAgg()) ?? { totals: {}, done: [] };
    const done = new Set(state.done ?? []);
    let totals = state.totals ?? {};
    const matchState = (await readEgyptMatches()) ?? { byPlayer: {}, done: [] };
    const matchDone = new Set(matchState.done ?? []);
    let byPlayer = matchState.byPlayer ?? {};
    // One fetch feeds both stores: a match already summed into the totals may still be
    // missing from the per-match list, and that is the only reason to read it again.
    const pending = finished.filter((m) => !done.has(m.id) || !matchDone.has(m.id)).slice(0, EGYPT_AGG_BATCH);
    for (const match of pending) {
      try {
        // The card carries the app's own id ("pa-egy-m_4eeLsT"); the vendor only
        // answers to the bare one ("m_4eeLsT").
        const vendorId = String(match.id).slice(String(match.id).lastIndexOf('m_') === -1 ? 0 : String(match.id).lastIndexOf('m_'));
        const raw = await fetchMatchPlayers(vendorId, PITCH_KEY);
        if (raw) {
          const contributions = matchContributions(raw);
          if (!done.has(match.id)) {
            totals = addToTotals(totals, contributions);
            done.add(match.id);
          }
          if (!matchDone.has(match.id)) {
            byPlayer = addMatchRows(byPlayer, match, body, contributions);
            matchDone.add(match.id);
          }
        } else {
          lastEgyptAggError = `no player lines for ${vendorId}`;
        }
      } catch (e) {
        // A match that cannot be read stays pending; it is not counted as goalless.
        lastEgyptAggError = String(e?.message ?? e);
        console.warn('[egypt-agg] match failed:', match.id, lastEgyptAggError);
      }
      await sleep(EGYPT_AGG_GAP_MS);
    }
    // The per-match store is the fuller record: it was built by re-reading every finished
    // match, while the totals were summed over days and can be a goal or a match short.
    // Once the per-match store covers the season, the totals are summed from it, so a
    // scorer's count and his own match list can never disagree. Until then the old totals
    // stand rather than being replaced by a half-filled sum.
    if (matchDone.size >= finished.length && Object.keys(byPlayer).length) {
      const rebuilt = {};
      for (const [pid, rows] of Object.entries(byPlayer)) {
        const base = totals[pid] ?? {};
        const sum = rows.reduce((acc, r) => ({
          goals: acc.goals + (Number(r.goals) || 0),
          assists: acc.assists + (Number(r.assists) || 0),
          matches: acc.matches + 1,
        }), { goals: 0, assists: 0, matches: 0 });
        rebuilt[pid] = { ...base, playerId: pid, goals: sum.goals, assists: sum.assists, matches: sum.matches };
      }
      // A player the totals knew and the per-match list does not is kept, not dropped.
      for (const [pid, t] of Object.entries(totals)) if (!rebuilt[pid]) rebuilt[pid] = t;
      totals = rebuilt;
    }
    // The vendor names players in Latin only, so each name is asked for once from the
    // Arabic Wikipedia title the rest of the app already uses, and the answer is kept
    // in the totals. The club comes from the league body, which carries Arabic names
    // natively - no lookup, and no chance of naming the wrong club.
    const teamAr = {};
    for (const [tid, team] of Object.entries(body?.teams ?? {})) {
      const raw = String(tid).replace(/^pa-egy-/, '');
      if (team?.name?.ar) teamAr[raw] = team.name.ar;
    }
    const bump = (id, patch) => { totals = { ...totals, [id]: { ...totals[id], ...patch } }; };
    for (const [tid, ar] of Object.entries(teamAr)) {
      for (const p of Object.values(totals)) {
        if (String(p.teamId ?? '').replace(/^pa-egy-/, '') === tid && !p.teamNameAr) bump(p.playerId, { teamNameAr: ar });
      }
    }
    let nameBudget = 12;
    const named = Object.values(totals)
      .filter((p) => p.goals > 0)
      .sort((a, b) => b.goals - a.goals || b.assists - a.assists)
      .slice(0, 40);
    for (const p of named) {
      // A miss is retried once more after the lookup itself improves (a Wikidata
      // fallback was added), then left alone rather than asked for on every pass.
      if (p.nameAr || (p.nameArTried ?? 0) >= 2 || nameBudget <= 0) continue;
      nameBudget -= 1;
      const ar = await arabicNameFromWikipedia({ name: p.name }).catch(() => null);
      bump(p.playerId, ar ? { nameAr: ar } : { nameArTried: (p.nameArTried ?? 0) + 1 });
    }
    await stageStore.write(egyptAggKey(), {
      totals, done: [...done], expected: finished.length, updatedAt: new Date().toISOString(),
      ...(lastEgyptAggError ? { lastError: lastEgyptAggError } : {}),
    }).catch((e) => console.warn('[egypt-agg] store failed:', String(e?.message ?? e)));
    await stageStore.write(egyptMatchesKey(), {
      byPlayer, done: [...matchDone], expected: finished.length, updatedAt: new Date().toISOString(),
    }).catch((e) => console.warn('[egypt-matches] store failed:', String(e?.message ?? e)));
  } catch (e) {
    console.warn('[egypt-agg] pass failed:', String(e?.message ?? e));
  } finally {
    egyptAggRunning = false;
  }
}

/** The aggregated list, when it covers every finished match of the season. */
async function egyptAggregatedScorers(official = []) {
  const state = await readEgyptAgg();
  if (!state?.totals || !state?.expected) return null;
  if ((state.done?.length ?? 0) < state.expected) return null;
  const base = markNames(toScorerRows(state.totals, { limit: 10 }));
  if (!base.length) return null;
  // What the list has to clear to be served: every row names its club in Arabic, and
  // every row carries a name in some script. A Latin name is allowed when the row says
  // so - nameScript: 'latin' - so the app prints it as Latin rather than passing an
  // English word off as Arabic; a wrong Arabic name would be the failure, so nothing
  // here is transliterated.
  const arabicText = (v) => /[\u0600-\u06FF]/.test(String(v ?? ''));
  if (!base.every((r) => arabicText(r?.teamName?.ar))) return null;
  if (!base.every((r) => r?.name?.ar || r?.name?.en)) return null;
  // Where the official page names a player, its Arabic spelling and its number win:
  // they are what fans will check, and a difference is recorded rather than quietly
  // replaced.
  const differences = mergeOfficialNames(base, official);
  // An Arabic name from a nickname or a mismatched article is withheld, not shipped:
  // the row goes back to its marked Latin form with the reason kept beside it.
  const rows = markUnconfirmedNames(markNames(base))
    .sort((a, b) => b.goals - a.goals || b.assists - a.assists)
    .map((r, i) => ({ ...r, rank: i + 1 }));
  return {
    rows,
    matches: state.expected,
    differences,
    naming: {
      arabic: rows.filter((r) => r.nameScript === 'ar').length,
      latin: rows.filter((r) => r.nameScript === 'latin').length,
      latinNames: rows.filter((r) => r.nameScript === 'latin').map((r) => r.name.en),
    },
  };
}

async function filgoalScorersFor(teams) {
  const stored = await stageStore?.read(EGYPT_KEY).catch(() => null);
  const storedAt = stored?.updatedAt ? Date.parse(stored.updatedAt) : 0;
  const storedRows = stored?.body?.scorers?.length ?? 0;
  // A short list is not the whole list: FilGoal prints the top four, the fuller page
  // prints the season's scorers. A short list is therefore never served as the
  // answer while a live read is worth trying - it is the fallback when that read
  // fails, which is what kept the tab at four rows for six hours at a time.
  const short = storedRows > 0 && storedRows < 10;
  const fresh = storedRows > 0 && !short && Date.now() - storedAt < EGYPT_TTL;
  if (fresh) return stored.body.scorers;
  // A failed read is not retried on every request: ten minutes between tries, and
  // the short stored list answers in the meantime.
  if (short && egyptLastTry.at && Date.now() - egyptLastTry.at < 10 * 60_000 && !egyptLastTry.ok) {
    return stored.body.scorers;
  }
  try {
    // Yalla Kora first: it publishes the whole list, where FilGoal publishes the
    // top four. FilGoal answers only if the fuller page cannot be read, so a
    // four-row list still beats an empty tab.
    let rows = null;
    let yallakoraError = null;
    egyptLastTry.at = Date.now();
    egyptLastTry.ok = false;
    try {
      rows = await fetchYallaKoraEgyptScorers({ limit: 20 });
      egyptLastTry.ok = Array.isArray(rows) && rows.length >= 10;
    } catch (e) {
      yallakoraError = String(e?.message ?? e);
      console.warn('[egypt] yallakora failed:', yallakoraError);
      rows = await fetchFilgoalEgyptScorers({ limit: 20 });
    }
    if (yallakoraError) egyptLastError = yallakoraError;
    const pool = Object.values(teams ?? {});
    const norm = (v) => normName(String(v ?? ''));
    const scorers = rows.map((r) => {
      const want = norm(r.club);
      const hit = want ? pool.filter((t) => norm(t?.name?.ar) === want || (norm(t?.name?.ar) && norm(t.name.ar).includes(want))) : [];
      return {
        playerId: `egp-${r.yallakoraPlayerId ?? r.filgoalPersonId ?? encodeURIComponent(r.name)}`,
        // The name is the Arabic one the page prints; there is no Latin name to
        // show beside it and none is invented.
        name: { ar: r.name, en: r.name },
        teamId: hit.length === 1 ? hit[0].id : null,
        teamName: r.club ? { ar: r.club, en: r.club } : null,
        goals: r.goals,
        assists: null,
        apps: r.apps,
        photoUrl: null,
      };
    });
    if (scorers.length) stageStore?.write(EGYPT_KEY, { scorers, teams: {} }).catch((e) => console.warn('[filgoal] store failed:', String(e?.message ?? e)));
    return scorers;
  } catch (e) {
    console.warn('[filgoal] read failed:', String(e?.message ?? e));
    return stored?.body?.scorers ?? [];
  }
}

/** The Egyptian scorers keys a league body carries, whichever id it was asked by. */
const EGYPT_SCORER_KEYS = ['pa-egy', 'l_46aZMC', 'pa-l_46aZMC', 'go-l_46aZMC', 'go-egy'];

/**
 * The freshest Egyptian scorers we hold, over whatever a cached body carries.
 *
 * A competition body is cached for hours, so a short list baked into it stayed
 * short for hours after the fuller source answered again. The body keeps its shape;
 * only the rows are swapped for the longer list we hold.
 */
async function overlayEgyptScorers(body) {
  if (!body?.scorers) return body;
  const present = EGYPT_SCORER_KEYS.filter((k) => Array.isArray(body.scorers[k]));
  if (!present.length) return body;
  const stored = await stageStore?.read(EGYPT_KEY).catch(() => null);
  const rows = stored?.body?.scorers ?? [];
  const longest = Math.max(...present.map((k) => body.scorers[k].length));
  if (rows.length <= longest) return body;
  for (const k of present) body.scorers[k] = rows;
  return body;
}

/**
 * Ask again for the fuller scorers list while what we hold is short.
 *
 * Yalla Kora publishes the whole list and FilGoal prints its top four, so a night
 * when Yalla Kora refuses leaves four rows in place. This retries on its own clock,
 * so the fuller list is picked up the moment it answers again, with no deploy and
 * nobody opening the tab.
 */
async function retryEgyptScorersWhenShort() {
  const stored = await stageStore?.read(EGYPT_KEY).catch(() => null);
  const rows = stored?.body?.scorers?.length ?? 0;
  if (rows >= 10) return;
  try {
    await filgoalScorersFor({});
  } catch { /* the tab keeps what it has */ }
}

/** The ESPN competition slug for the leagues the app shows, by app key. */
const ESPN_SCORER_SLUGS = {
  ksa: 'ksa.1', pl: 'eng.1', pd: 'esp.1', bl1: 'ger.1', fl1: 'fra.1', cl: 'uefa.champions',
};

/**
 * ESPN's leaders, pointed at the app's own clubs.
 *
 * A row whose club cannot be matched to one of ours keeps the club name ESPN
 * sent and no teamId, so the name is right even when the link is missing, rather
 * than a row pointing at a club nobody has heard of.
 */
async function espnScorersFor(appKey, teams) {
  const slug = ESPN_SCORER_SLUGS[String(appKey ?? '')];
  if (!slug) return null;
  const season = new Date().getFullYear();
  const dbKey = `scorers:v1:espn:${slug}:${season}`;
  const stored = await stageStore?.read(dbKey).catch(() => null);
  if (stored?.body?.scorers?.length) {
    return { scorers: stored.body.scorers, teams: stored.body.teams ?? {}, durable: true };
  }
  try {
    const rows = await fetchEspnScorers({ slug, season, limit: 20 });
    if (!rows?.length) return null;
    const pool = Object.values(teams ?? {});
    const mapped = rows.map((r) => {
      const want = nameTokens(r.teamName);
      const hit = want.length
        ? pool.filter((t) => { const have = nameTokens(t?.name?.en); return want.every((w) => have.includes(w)); })
        : [];
      return {
        playerId: `espn-p${r.espnAthleteId}`,
        name: { ar: '', en: r.name },
        teamId: hit.length === 1 ? hit[0].id : null,
        teamName: r.teamName ? { ar: '', en: r.teamName } : null,
        goals: r.goals,
        assists: r.assists,
        apps: null,
        photoUrl: null,
      };
    });
    const scorers = await attachScorerPhotos(mapped, teams);
    stageStore?.write(dbKey, { scorers, teams: {} }).catch((e) => console.warn(`[scorers] store ${dbKey} failed:`, String(e?.message ?? e)));
    return { scorers };
  } catch (e) {
    return { scorers: [], error: String(e?.message ?? e) };
  }
}

/** football-data's clubs for one competition, from the dataset already built. */
function datasetTeamsFor(key) {
  const out = {};
  const body = footballCache._state?.().body ?? null;
  for (const t of Object.values(body?.teams ?? {})) if (t?.leagueId === key) out[t.id] = t;
  return out;
}

/**
 * The second source for a big-five table: ESPN, pointed at the app's own clubs.
 *
 * Reached only when football-data refused the table (its ten-a-minute budget is
 * spent), and never trusted further than mapEspnTable checks it. A club the app
 * has never held keeps its own id and ESPN's crest instead of being dropped.
 */
async function espnTableFor(cand, season, teams) {
  const key = cand.provider === 'football-data' ? (cand.key ?? cand.vendorId) : null;
  if (!key || !ESPN_TABLE_LEAGUES[key]) return null;
  try {
    const pool = { ...datasetTeamsFor(key), ...(teams ?? {}) };
    const payload = await fetchEspnStandings(key, { season });
    const mapped = mapEspnTable(payload, { code: key, teams: pool, country: cand.country, season });
    if (!mapped) return null;
    // The rows are pointed at the app's own clubs, so those clubs have to travel
    // with the table: a row whose club is missing from the answer draws an id
    // instead of a name, a crest and an Arabic label.
    return { table: mapped.table, teams: { ...pool, ...mapped.teams } };
  } catch {
    return null;
  }
}

/**
 * One competition's table and scorers, from whichever source can answer.
 *
 * Official tables first (football-data.org, then GOAL), then ESPN for the big
 * five when football-data refuses, then the table PitchAPI's fixtures compute.
 * A competition with no table in any source answers with an empty table and an
 * Arabic sentence the app can print - never a table of zeros that reads as real.
 */
async function resolveStandings({ id, provider = '', vendorId = '', part = 'all', season, force = false, refreshEgy = false, teams: seed = {} }) {
  const errors = [];
  const teams = { ...(seed ?? {}) };
  const out = {
    id,
    leagueId: id,
    provider: null,
    name: L('', ''),
    country: L('', ''),
    logoUrl: null,
    table: [],
    scorers: [],
    teams,
    tableSource: 'none',
    scorersSource: 'none',
    notes: {},
    errors,
    cached: false,
    stale: false,
    failedTable: false,
    failedScorers: false,
    scorersRetry: false,
  };

  const candidates = await standingsCandidates(id, provider, vendorId);

  // A cold instance is the first request's problem, not the reader's: a vendor
  // call that fails on the way up (a socket that was not there yet, a DNS miss
  // while the box wakes) is retried once before the league is called empty.
  const withOneRetry = async (fn) => {
    try {
      return await fn();
    } catch (first) {
      await sleep(600);
      try {
        return await fn();
      } catch {
        throw first;
      }
    }
  };

  for (const cand of candidates) {
    try {
      const body = await withOneRetry(() => standingsTable(cand, season, force));
      if (body.table?.length) {
        const aligned = await alignToAppClubs(cand, body.table, body.teams ?? {});
        out.table = aligned.table;
        Object.assign(teams, aligned.teams);
        out.tableSource = body.tableSource ?? 'official';
        out.served = cand;
        out.cached = Boolean(body.cached);
        out.stale = Boolean(body.stale);
        break;
      }
      Object.assign(teams, body.teams ?? {});
      errors.push(`${cand.provider}: no table`);
    } catch (e) {
      out.failedTable = true;
      const message = String(e?.message ?? e);
      errors.push(`${cand.provider}: ${message}`);
      // football-data refused the table for a competition ESPN can read: the
      // second source answers before this competition is called empty.
      const second = await espnTableFor(cand, season, teams);
      if (second) {
        out.table = second.table;
        Object.assign(teams, second.teams);
        out.tableSource = 'second-source';
        out.served = cand;
        errors.push('espn: table used instead');
        break;
      }
    }
  }

  if (part !== 'table') {
    // Scorers come from the same competition the table came from when one
    // answered, and only from a provider that publishes them. The table's
    // provider is tried first, but a provider that owns the table and publishes
    // no scorers (PitchAPI) must not end the search: Egypt's table is computed
    // from PitchAPI while its scorer list belongs to GOAL.
    const scorerOrder = [
      ...(out.served ? [out.served] : []),
      ...candidates.filter((c) => !out.served || c.provider !== out.served.provider || c.vendorId !== out.served.vendorId),
    ];
    for (const cand of scorerOrder) {
      if (cand.provider === 'pitchapi') continue;
      try {
        const body = await standingsScorers(cand, season, teams, force);
        Object.assign(teams, body.teams ?? {});
        if (body.scorers?.length) {
          out.scorers = body.scorers;
          out.scorersSource = body.scorersSource ?? 'official';
          if (!out.served) out.served = cand;
          break;
        }
        errors.push(`${cand.provider}: no scorers`);
      } catch (e) {
        out.failedScorers = true;
        errors.push(`${cand.provider} scorers: ${String(e?.message ?? e)}`);
      }
      // The owner of the list answered empty or refused: the second source gets
      // a turn before the tab is called empty.
      // ESPN answers leaders for the competitions it covers - the Saudi league
      // among them - and it carries the club and the assists, so it is the second
      // source before the tab is called empty.
      const espn = await espnScorersFor(cand.key, teams);
      if (espn?.scorers?.length) {
        out.scorers = espn.scorers;
        out.scorersSource = 'espn';
        out.failedScorers = false;
        Object.assign(teams, espn.teams ?? {});
        break;
      }
      if (espn?.error) errors.push(`espn scorers: ${espn.error}`);
      const tifo = await tifoScorersFor(cand.key, teams);
      if (tifo?.scorers?.length) {
        out.scorers = await attachScorerPhotos(tifo.scorers, teams);
        out.scorersSource = 'fallback';
        out.notes.scorersFallback = { source: 'tifo.elyoxe.com', upstream: tifo.source ?? null, season: tifo.season ?? null };
        out.failedScorers = false;
        break;
      }
      if (tifo?.rejected) errors.push(`tifo scorers: ${tifo.rejected}`);
    }
  }

  // The candidates can all decline before a single one of them is tried - Egypt's
  // table belongs to GOAL and PitchAPI is skipped for scorers - so the second
  // source also gets a turn after the loop, keyed by the id the caller asked for.
  if (part !== 'table' && !out.scorers.length) {
    const espnKey = String(id ?? '').replace(/^(pa|go)-/, '');
    const espn = await espnScorersFor(espnKey, teams);
    if (espn?.scorers?.length) {
      out.scorers = espn.scorers;
      out.scorersSource = 'espn';
      out.failedScorers = false;
      Object.assign(teams, espn.teams ?? {});
    } else if (espn?.error) {
      errors.push(`espn scorers: ${espn.error}`);
    }
  }

  // Egypt's scorer list is summed from the season and it blocks the process while it
  // does: a health check that normally answers in 0.12 seconds took 2.24 seconds while
  // one of these was running. That is why a reader waited three seconds for a table he
  // could have had in a tenth of one. So the list is kept, in memory and in Postgres,
  // and a request reads it instead of building it; the rebuild happens behind the
  // request, at most once per ten minutes.
  const EGY_SCORERS_TTL_MS = 10 * 60_000;
  const egyScorersMem = new Map();
  const egyScorersBuilding = new Set();
  const egyScorersKey = (seasonYear) => `scorers-egy:v1:${seasonYear}`;
  const readEgyScorers = async (seasonYear) => {
    const key = egyScorersKey(seasonYear);
    const heldMem = egyScorersMem.get(key);
    if (heldMem?.rows?.length) return heldMem;
    if (!stageStore) return null;
    const row = await Promise.race([stageStore.read(key), sleep(1000).then(() => null)]).catch(() => null);
    const body = row?.body;
    if (!body?.rows?.length) return null;
    egyScorersMem.set(key, body);
    return body;
  };
  const writeEgyScorers = (seasonYear, payload) => {
    const key = egyScorersKey(seasonYear);
    egyScorersMem.set(key, payload);
    stageStore?.write(key, payload).catch(() => {});
  };
  const refreshEgyScorers = (seasonYear, argsForRefresh) => {
    const key = egyScorersKey(seasonYear);
    if (egyScorersBuilding.has(key)) return;
    egyScorersBuilding.add(key);
    setTimeout(() => {
      resolveStandings({ ...argsForRefresh, force: true, refreshEgy: true })
        .catch(() => {})
        .finally(() => egyScorersBuilding.delete(key));
    }, 50).unref?.();
  };

  // Egypt last: the official list first, then the page that publishes it. The page
  // that prints the whole season refuses this server, so the official top four is
  // what Egypt has, and it says so (the partial flag is set below).
  if (part !== 'table' && /^(pa-|go-)?egy$/.test(String(id ?? '').trim())) {
    // The order for Egypt: our own summed table once it reads Arabic with clubs, then
    // the official list, and only then a third-party top-N - GOAL's table is Latin with
    // no clubs, so it is the last resort rather than the second choice. The official
    // list is asked for on every request and wins over whatever answered before it;
    // its own cache and failure guard keep that cheap.
    const heldEgy = refreshEgy ? null : await readEgyScorers(season);
    if (heldEgy?.rows?.length) {
      out.scorers = heldEgy.rows;
      out.scorersSource = heldEgy.source ?? 'own-aggregation';
      out.failedScorers = false;
      if (heldEgy.notes) out.notes.scorersSource = heldEgy.notes;
      const age = Date.now() - (Number(heldEgy.at) || 0);
      if (age > EGY_SCORERS_TTL_MS) refreshEgyScorers(season, { id, provider, vendorId, part: 'all', season, teams });
    } else {
    try {
      const rows = await filgoalScorersFor(teams);
      if (rows?.length) {
        out.notes.scorersSource = {
          source: egyptLastError ? 'filgoal.com' : 'yallakora.com',
          rows: rows.length,
          ...(egyptLastError ? { yallakoraError: egyptLastError } : {}),
        };
        if (egyptLastError) out.egyptScorersError = egyptLastError;
        out.scorers = rows;
        out.scorersSource = egyptLastError ? 'filgoal.com' : 'yallakora.com';
        out.failedScorers = false;
      }
      // Our own table, summed from every finished match of the season, replaces the
      // short official one only when the crawl has covered the whole season so far.
      // The league's own scorer list goes into that merge first: it names every scorer
      // of the season at his club, in Arabic, which is the one thing the vendor cannot
      // give us. A failure there is not a failure of the tab - the merge simply runs on
      // the shorter list.
      let leagueOfficial = [];
      try {
        leagueOfficial = await leagueScorers();
      } catch (e) {
        errors.push(`league scorers: ${String(e?.message ?? e)}`);
      }
      const aggregated = await egyptAggregatedScorers([...leagueOfficial, ...(out.scorers ?? [])]);
      if (aggregated) {
        out.scorers = aggregated.rows;
        out.scorersSource = 'own-aggregation';
        out.failedScorers = false;
        // A player with no Arabic name anywhere keeps the Latin one, and the row says
        // which script it is in, so the screen prints it as Latin instead of passing an
        // English word off as Arabic. The payload also carries the sentence to print.
        const latinRows = aggregated.rows.filter((r) => r.nameScript === 'latin');
        out.notes.scorersSource = {
          source: 'korva aggregation of PitchAPI match player stats',
          matches: aggregated.matches,
          rows: aggregated.rows.length,
          arabicNames: aggregated.naming.arabic,
          latinNames: aggregated.naming.latin,
          ...(leagueOfficial.length ? { leagueNameRows: leagueOfficial.length } : {}),
          ...(latinRows.length ? {
            latinRows: latinRows.map((r) => ({
              name: r.name.en,
              club: r.teamName?.ar ?? null,
              goals: r.goals,
              // Why the name is Latin: nothing Arabic exists, or an Arabic spelling
              // was found but could not be tied to this player at this club.
              ...(r.nameLatinReason ? { reason: r.nameLatinReason } : {}),
            })),
            note: L('الأسماء اللي بالإنجليزي دي لإن مفيش ليها اسم عربي متاح لحد دلوقتي', 'These names are in Latin because no Arabic spelling is available for them yet'),
          } : {}),
          ...(aggregated.differences.length ? { officialDifferences: aggregated.differences } : {}),
        };
      }
    } catch (e) {
      errors.push(`filgoal scorers: ${String(e?.message ?? e)}`);
    }
    if (out.scorers?.length) {
      writeEgyScorers(season, {
        rows: out.scorers,
        source: out.scorersSource,
        notes: out.notes.scorersSource ?? null,
        at: Date.now(),
      });
    }
    }
  }

  applyClubColours(teams);
  const base = out.served ?? candidates[0] ?? null;
  out.leagueId = base ? leagueIdOf(base) : id;
  out.provider = base?.provider ?? null;
  out.name = base?.name ?? L('', '');
  out.country = base?.country ?? L('', '');
  out.logoUrl = base?.logoUrl ?? null;

  if (!out.table.length) out.notes.table = NO_TABLE;
  if (out.tableSource === 'computed') {
    // How much the computed table is actually built from: a table summed from
    // forty results is not the same claim as one summed from four hundred, and
    // the app can say which. Every row counts its own played matches, so the
    // total is half the sum.
    const played = out.table.reduce((n, r) => n + (Number(r?.played) || 0), 0);
    const matches = Math.round(played / 2);
    out.tableMatches = matches;
    out.notes.tableComputed = matches
      ? L(`الجدول محسوب من نتايج ${matches} ماتش`, `Table computed from ${matches} results in the feed`)
      : COMPUTED_TABLE;
  }
  if (part !== 'table' && !out.scorers.length && !out.failedScorers) out.notes.scorers = NO_SCORERS;
  // The table is there but its scorer list was refused: say come back rather
  // than telling the app this competition has none, and do not throw the table
  // away with it.
  if (part !== 'table' && !out.scorers.length && out.failedScorers) {
    if (out.table.length) {
      out.notes.scorers = SCORERS_LATER;
      out.scorersRetry = true;
    }
  }
  // The scorers list is here but no face could be matched for this competition,
  // so the app draws initials and says why instead of leaving a half-filled
  // field.
  if (part !== 'table' && out.scorers.length && !out.scorers.some((r) => r.photoUrl)) {
    out.notes.scorerPhotos = L('صور اللاعبين مش متاحة للبطولة دي', 'Player photos are not available for this competition');
  }
  return out;
}

/**
 * The ids the app might key this competition's table by.
 *
 * The app draws a competition from the catalogue (id `pa-l_4WFCIZ`), from the
 * day dataset (`pl`, `pa-egy`, `go-ksa`) or from the id it asked this server
 * with, and it reads `standings[thatId]`. The same table is filed under each, so
 * whichever id it holds finds it.
 */
function standingsKeysFor({ id, provider, vendorId, leagueId }) {
  const keys = new Set();
  const add = (v) => {
    const s = String(v ?? '').trim();
    if (s) keys.add(s);
  };
  add(leagueId);
  add(id);
  if (vendorId) {
    add(vendorId);
    add(`pa-${vendorId}`);
    add(`go-${vendorId}`);
  }
  if (provider === 'pitchapi' && vendorId) add(`pa-${pitchKeyFor(vendorId)}`);
  if (provider === 'goalapi' && vendorId) add(`go-${goalKeyFor(vendorId)}`);
  if (CODES[id]) add(id);
  for (const [appId, target] of Object.entries(FEED_TARGETS)) {
    if (target.vendorId === vendorId || target.key === leagueId?.replace(/^(pa|go)-/, '')) add(appId);
  }
  return [...keys];
}

/**
 * One league payload with its table and scorers filled in.
 *
 * The app reads standings[leagueId] and scorers[leagueId] out of /api/league and
 * prefers /api/standings when that answers; this is what it falls back to when
 * the second request is refused. The fill is best effort on a budget: the tab
 * still has its own request to answer with, so a slow source must not hold the
 * whole league payload open.
 */
/**
 * Arabic names for the formation: every player on the sheet, and the coach.
 *
 * The lineup comes from the provider in Latin script, and the app is Arabic, so a
 * sheet of Latin names beside an Arabic header is the wrong shape. The Arabic
 * Wikipedia's own title is the name, and it is asked for once per player and kept -
 * in memory and in Postgres - so a sheet costs its lookups once, not on every open.
 * A short budget keeps a cold sheet from holding the match open: the names that
 * are ready are used, and the rest are filled on the next open.
 */
/**
 * One Latin name -> its Arabic name, through the path the formation uses: the
 * table the app already carries, then the Arabic Wikipedia's own title, asked
 * once per player and kept in memory and in Postgres.
 */
async function arabicNameForLatin(latin) {
  const text = String(latin ?? '').trim();
  if (!text) return null;
  const known = arabicPlayerName(text);
  if (known) return known;
  const key = `langlink:${text.toLowerCase()}`;
  // Only a name counts as cached. A stored "no article" is kept so a repeat costs
  // nothing, but it must not stop a better resolver from trying again later: the
  // nulls stored before the hyphenated spelling was tried kept a Saudi squad Latin.
  const hit = playerNameCache.get(key);
  // A name stored before the qualifier was dropped is still in Postgres, so it is
  // cleaned on the way out as well as on a fresh lookup.
  if (hit?.ar) return cleanArabicName(hit.ar) ?? hit.ar;
  const knownTitle = articleTitleFor(text);
  const ar = await arabicNameFromWikipedia({ name: knownTitle ?? text }).catch(() => null);
  playerNameCache.set(key, { at: Date.now(), ar });
  return ar;
}

/**
 * Many names at once, from the table and the cache first, then one Wikipedia query
 * for whatever is left. A timeline or a formation is twenty names, and asking one
 * at a time spent the whole budget on the first three.
 */
async function arabicNamesFor(latinNames) {
  const out = new Map();
  const ask = [];
  for (const raw of latinNames) {
    const text = String(raw ?? '').trim();
    if (!text) continue;
    const key = text.toLowerCase();
    if (out.has(key) || ask.some((a) => a.toLowerCase() === key)) continue;
    const known = arabicPlayerName(text);
    if (known) { out.set(key, known); continue; }
    const hit = playerNameCache.get(`langlink:${key}`);
    if (hit?.ar) { out.set(key, cleanArabicName(hit.ar) ?? hit.ar); continue; }
    ask.push(text);
  }
  if (ask.length) {
    const found = await arabicNamesFromWikipedia({ names: ask }).catch(() => new Map());
    for (const text of ask) {
      const key = text.toLowerCase();
      const ar = found.get(key) ?? null;
      out.set(key, ar);
      playerNameCache.set(`langlink:${key}`, { at: Date.now(), ar });
    }
  }
  return out;
}

/**
 * Arabic names for the events timeline, through the same path as the formation.
 *
 * The timeline is drawn beside the formation, so the same player has to read the
 * same way in both: an Arabic sheet above a Latin timeline is the bug this closes.
 * The lookups are shared with the formation, so a match costs each name once.
 * A substitution carries the player going off inside its label ("Off: X"), so that
 * name is resolved too and the Arabic label is rewritten with it.
 */
async function fillEventsArabic(body) {
  const events = body?.detail?.events;
  if (!Array.isArray(events) || !events.length) return;
  const slots = [];
  const subs = [];
  for (const e of events) {
    if (!e || typeof e !== 'object') continue;
    if (e.player?.en && (!e.player.ar || e.player.ar === e.player.en)) slots.push(e.player);
    if (e.assist?.en && (!e.assist.ar || e.assist.ar === e.assist.en)) slots.push(e.assist);
    const off = typeof e?.detail?.en === 'string' ? e.detail.en.match(/^Off:\s*(.+)$/) : null;
    if (e.type === 'sub' && off) subs.push({ event: e, latin: off[1].trim() });
  }
  if (!slots.length && !subs.length) return;
  const names = await arabicNamesFor([...slots.map((s) => s.en), ...subs.map((s) => s.latin)]);
  for (const slot of slots) {
    const ar = names.get(String(slot.en ?? '').trim().toLowerCase());
    if (ar) slot.ar = ar;
  }
  for (const s of subs) {
    const ar = names.get(s.latin.toLowerCase());
    if (ar) s.event.detail = { ar: `خرج: ${ar}`, en: s.event.detail.en };
  }
  persistPlayerArabicNames();
}

async function fillFormationArabic(body) {
  const lineups = body?.detail?.lineups;
  if (!Array.isArray(lineups) || !lineups.length) return;
  const needs = [];
  for (const side of lineups) {
    const coach = side?.coach;
    if (coach && (!coach.ar || coach.ar === coach.en) && coach.en) needs.push(coach);
    for (const p of [...(side?.starters ?? []), ...(side?.bench ?? [])]) {
      if (p?.name && (!p.name.ar || p.name.ar === p.name.en) && p.name.en) needs.push(p.name);
    }
  }
  if (!needs.length) return;
  const names = await arabicNamesFor(needs.map((slot) => slot.en));
  for (const slot of needs) {
    const ar = names.get(String(slot.en ?? '').trim().toLowerCase());
    if (ar) slot.ar = ar;
  }
  persistPlayerArabicNames();
}

/**
 * Arabic names for the clubs, wherever a club appears.
 *
 * The app is Arabic and a club is "Inter Milan" in every payload. The names come
 * from the table the app already carries (server/club-names.mjs) first, then from
 * the Arabic Wikipedia's own title for the club - a name someone actually uses,
 * not a transliteration. A club with neither keeps its Latin name; nothing here
 * invents one.
 *
 * A name is asked for once: the answer is kept in memory and in Postgres, so a
 * deploy does not throw the work away.
 */
/**
 * A Wikipedia title is not always a name: "النادي الأهلي (توضيح)" is the page that
 * lists the clubs with that name, and "(football club)" is a qualifier. The
 * qualifier is dropped; a disambiguation page is refused outright rather than
 * shortened into a club that may not be this one.
 */
function sanitiseArabicTitle(raw) {
  let ar = typeof raw === 'string' ? raw.trim() : null;
  if (ar && /توضيح|disambiguation/i.test(ar)) return null;
  if (ar) ar = ar.replace(/\s*[(（][^()（）]*[)）]\s*$/u, '').trim() || null;
  return ar;
}

async function arabicClubNameFor(nameEn, { offline = false } = {}) {
  const latin = String(nameEn ?? '').trim();
  if (!latin) return null;
  const known = AR_CLUBS[normName(latin)];
  if (known) return known;
  const key = `club:${normName(latin)}`;
  const hit = playerNameCache.get(key);
  // A name stored before the qualifier was dropped is still in Postgres, so the
  // sanitiser runs on the way out too, not only on a fresh lookup. A stored null is
  // not an answer: it is a miss, and it kept "Al Ahli" Latin after the article title
  // was fixed.
  if (hit?.ar) return sanitiseArabicTitle(hit.ar);
  // The offline pass answers from the tables and the cache only, so a payload with
  // forty clubs spends its budget on the ones that need the network rather than on
  // the ones the table already knows.
  if (offline) return null;
  const knownTitle = articleTitleFor(latin);
  const raw = await arabicNameFromWikipedia({ name: knownTitle ?? latin }).catch(() => null);
  // A Wikipedia title is not always a name: "النادي الأهلي (توضيح)" is the page that
  // lists the clubs with that name, and "(football club)" is a qualifier. Neither
  // belongs on a card, so the qualifier is dropped and a disambiguation page is
  // refused outright rather than shortened into a club that may not be this one.
  const ar = sanitiseArabicTitle(raw);
  playerNameCache.set(key, { at: Date.now(), ar });
  return ar;
}

/** Fill every club's Arabic name in a payload's team map, within a small budget. */
async function fillClubArabicNames(payload) {
  const teams = payload?.teams;
  if (!teams || typeof teams !== 'object') return payload;
  let changed = false;
  const pending = [];
  for (const team of Object.values(teams)) {
    const name = team?.name;
    if (!name?.en) continue;
    // A name that is present but wrong is corrected first: a vendor that translates
    // "Grasshopper" literally calls the club an insect.
    const fix = VENDOR_AR_FIX[normName(name.en)];
    if (fix) {
      if (name.ar !== fix) { name.ar = fix; changed = true; }
      continue;
    }
    if (name.ar && name.ar !== name.en) continue;
    pending.push(name);
  }
  // First the clubs the table or the cache already knows - no network, no budget - so
  // a league with forty clubs does not spend its two seconds on the first few and
  // leave "Al-Taawoun" in Latin further down the list.
  const rest = [];
  for (const name of pending) {
    const known = await arabicClubNameFor(name.en, { offline: true });
    if (known) { name.ar = known; changed = true; } else rest.push(name);
  }
  const deadline = Date.now() + 2_000;
  for (const name of rest) {
    if (Date.now() > deadline) break;
    const ar = await arabicClubNameFor(name.en);
    if (ar) { name.ar = ar; changed = true; }
  }
  if (changed) persistPlayerArabicNames();
  return payload;
}

/** Stored lists whose faces are being re-resolved, so a burst asks once. */
const refreshingScorerFaces = new Set();

async function withLeagueStandings(body, { id, provider, vendorId, budgetMs = 1_200 }) {
  if (!body || body.cup) return body;
  const leagueId = body.leagues?.[0]?.id ?? id;
  const keys = standingsKeysFor({ id, provider, vendorId, leagueId });
  // Ask the resolver with the id the feed targets know this competition by when
  // there is one: Egypt's official table belongs to GOAL, and only the app id
  // "pa-egy" says so, so a request by vendor id would never look at GOAL and
  // would come back with a computed table and no scorers.
  const targetId = Object.entries(FEED_TARGETS).find(([, t]) => t.vendorId === vendorId)?.[0] ?? id;
  /**
   * The stored list first, before anything is asked of a vendor.
   *
   * A deploy empties memory, and the request that arrives first used to pay for
   * the whole rebuild - twenty football-data and Wikipedia calls on the critical
   * path - while the screen sat on its skeletons. This is one indexed lookup on
   * the small table: if a list was ever stored for this competition it is in the
   * answer before the rebuild even starts.
   */
  const seasonYear = new Date().getFullYear();
  const storedFdKey = Object.entries(PITCH_COMPETITIONS).find(([, v]) => v === vendorId)?.[0]
    ?? (CODES[targetId] ? targetId : null);
  const storedKeys = [];
  if (storedFdKey) storedKeys.push(`scorers:v1:football-data:${storedFdKey}:${seasonYear}`);
  if (provider && vendorId) storedKeys.push(`scorers:v1:${provider}:${vendorId}:${seasonYear}`);
  // The ESPN list is stored under its own slug, and the id this request carries
  // is a vendor id ("pa-l_0Lpz1f") or an app id ("pa-ksa"), neither of which is
  // the slug. Every form is tried before the fast path is called empty.
  const espnSlug = [storedFdKey, id, targetId, vendorId]
    .map((v) => String(v ?? '').replace(/^(pa|go)-/, ''))
    .map((v) => ESPN_SCORER_SLUGS[v])
    .find(Boolean);
  if (espnSlug) storedKeys.push(`scorers:v1:espn:${espnSlug}:${seasonYear}`);
  // Egypt's list is stored under its own key by the FilGoal reader, and the fast
  // path has to look there too: the first request after a deploy only warms it,
  // and without this key every request would warm it again and answer empty.
  const strippedId = [id, targetId].map((v) => String(v ?? '').replace(/^(pa|go)-/, '').trim());
  if (strippedId.some((v) => v === 'egy')) storedKeys.push(EGYPT_KEY);
  let stored = null;
  let storedKey = null;
  for (const k of storedKeys) {
    const row = await stageStore?.read(k).catch(() => null);
    if (row?.body?.scorers?.length) { stored = row.body; storedKey = k; break; }
  }
  // A stored list that is mostly faces-less is a list that was stored while the
  // lookups were being refused. It is served, and a rebuild is asked for behind
  // the answer, so the next reader gets the faces without anyone waiting.
  if (stored?.scorers?.length) {
    const withFace = stored.scorers.filter((r) => r?.photoUrl).length;
    if (withFace / stored.scorers.length < 0.6 && !refreshingScorerFaces.has(storedKey)) {
      refreshingScorerFaces.add(storedKey);
      setTimeout(() => {
        resolveStandings({ id, provider, vendorId, part: 'all', season: new Date().getFullYear(), teams: body.teams ?? {}, force: true })
          .catch(() => {})
          .finally(() => refreshingScorerFaces.delete(storedKey));
      }, 50);
    }
  }
  const fill = resolveStandings({ id: targetId, provider, vendorId, part: 'all', season: new Date().getFullYear(), teams: body.teams ?? {} })
    .catch((e) => ({ table: [], scorers: [], teams: {}, notes: { table: NO_TABLE }, errors: [String(e?.message ?? e)] }));
  let result = await Promise.race([fill, sleep(budgetMs).then(() => null)]);
  // A catalogue id (pa-l_4WFCIZ for the Premier League) names the competition the
  // way the catalogue does, and PitchAPI - which is what that id resolves to -
  // publishes no scorers at all. The same competition under football-data does,
  // so when the PitchAPI resolution leaves the list empty, the football-data
  // competition is asked for it and the answer is filed under the keys the
  // caller will read. Without this, the app's own request for the Premier League
  // came back with a face-less, row-less list while ?id=pl had twenty rows.
  if (!result?.scorers?.length) {
    const fdKey = Object.entries(PITCH_COMPETITIONS).find(([, v]) => v === vendorId)?.[0] ?? null;
    if (fdKey) {
      try {
        const second = await resolveStandings({ id: fdKey, provider: 'football-data', vendorId: fdKey, part: 'all', season, teams: body.teams ?? {} });
        if (second?.scorers?.length || second?.table?.length) {
          result = result
            ? { ...result, scorers: second.scorers?.length ? second.scorers : result.scorers, table: second.table?.length ? second.table : result.table, teams: { ...(result.teams ?? {}), ...(second.teams ?? {}) } }
            : second;
        }
      } catch { /* the empty list stands rather than a wrong one */ }
    }
  }
  // A source that is still working is not worth holding the fixtures list open
  // for: the resolution carries on in the background and warms the cache, and
  // the next request for this competition carries the table. The app has its own
  // /api/standings request for the first time it opens the tab.
  // Egypt, on the league path: the resolve can end without a scorer list (its
  // official source refuses, and its table build is slow enough to lose the race),
  // so the page that publishes the list is read here directly. It reads Postgres
  // first, so only the first request every six hours pays for the fetch.
  // Not only when the list is empty: the official source publishes the top four,
  // so a four-row list is the short one, and the page that prints the season's
  // scorers is asked for it and wins when it has more rows.
  const egyptShort = (result?.scorers?.length ?? 0) < 10;
  if (egyptShort && String(targetId ?? id ?? '').replace(/^(pa|go)-/, '').trim() === 'egy') {
    try {
      const rows = await Promise.race([filgoalScorersFor(body.teams ?? {}), sleep(4000).then(() => null)]);
      if (rows?.length > (result?.scorers?.length ?? 0)) {
        result = {
          ...(result ?? { table: [], teams: {}, notes: {} }),
          scorers: rows,
          scorersSource: egyptLastError ? 'filgoal.com' : 'yallakora.com',
          // The list says where it came from and, when it is the short one, why the
          // fuller page could not be read - on the payload, not only in the logs.
          ...(egyptLastError ? { egyptScorersError: egyptLastError } : {}),
        };
      }
    } catch (e) {
      console.warn('[filgoal] league path failed:', String(e?.message ?? e));
    }
  }

  // A rebuild that failed or came back empty never replaces a list we already
  // hold: the stored one is the answer, and the screen keeps its rows.
  if ((!result || !result.scorers?.length) && stored?.scorers?.length) {
    result = { ...(result ?? { table: [], teams: {}, notes: {} }), scorers: stored.scorers, teams: { ...(stored.teams ?? {}), ...(result?.teams ?? {}) }, durable: true };
  }
  if (!result) return body;

  const standings = { ...(body.standings ?? {}) };
  const scorers = { ...(body.scorers ?? {}) };
  if (result.table?.length) for (const k of keys) standings[k] = result.table;
  if (result.scorers?.length) for (const k of keys) scorers[k] = result.scorers;

  // A list that is not the whole season is marked as partial, so the screen can say
  // so instead of drawing four rows - or twenty - as if they were everyone. Egypt's
  // own summed table is the only list that covers the season; every other source for
  // it is a top-N, whatever its length.
  const partialScorers = {};
  if (String(id ?? '').replace(/^(pa-|go-)/, '') === 'egy' && result.scorersSource !== 'own-aggregation') {
    for (const k of keys) partialScorers[k] = true;
  }
  const teamsMerged = { ...(body.teams ?? {}), ...(result.teams ?? {}) };
  // A club record the sources cannot name and that plays none of these fixtures
  // is a record, not a club: it was drawing as "Team FC" beside a real badge on
  // a screen someone reads every day. A club that plays keeps its row even
  // while its name is still a placeholder, because a fixture without a club is
  // worse than a name that is not right yet.
  const playing = new Set();
  for (const m of body.matches ?? []) { playing.add(m.homeId); playing.add(m.awayId); }
  for (const [key, team] of Object.entries(teamsMerged)) {
    if (playing.has(key)) continue;
    if (isPlaceholderName(team?.name?.en) || isPlaceholderName(team?.name?.ar)) delete teamsMerged[key];
  }
  const filled = {
    ...body,
    teams: teamsMerged,
    standings,
    scorers,
    // Egypt's fuller list is read through a different source than the rest of the
    // table, and when it cannot be read the payload says so: a four-row list with no
    // reason on it is a list nobody can act on.
    ...(egyptLastError ? { egyptScorersError: egyptLastError } : {}),
    ...(Object.keys(partialScorers).length ? { scorersPartial: partialScorers } : {}),
  };
  if (result.notes && Object.keys(result.notes).length) {
    filled.standingsNotes = { ...(body.standingsNotes ?? {}), [leagueId]: result.notes };
  }
  // Which source answered, on the payload itself: the app prints it beside the list.
  if (result.scorersSource && result.scorersSource !== 'none') {
    filled.scorersSource = { ...(body.scorersSource ?? {}), [leagueId]: result.scorersSource };
  }
  if (result.egyptScorersError) filled.egyptScorersError = result.egyptScorersError;
  if (result.tableSource && result.tableSource !== 'none') filled.standingsSource = { [leagueId]: { table: result.tableSource, scorers: result.scorersSource } };
  // How many results the computed table was summed from, as a number beside the
  // sentence, so the app can print it or decide not to trust a thin table.
  if (typeof result.tableMatches === 'number') {
    filled.standingsMatches = { ...(body.standingsMatches ?? {}), [leagueId]: result.tableMatches };
  }
  return filled;
}

async function footballData({ gate = fdGate } = {}) {
  return footballCache.get(() => buildDataset({ key: KEY, gate }));
}
async function footballDataParts({ gate } = {}) {
  if (!KEY) return [];
  const body = await footballData(gate ? { gate } : undefined);
  const parts = partsFromDataset(body, 'football-data.org', true);
  // A competition that failed has no fixtures, so the day would drop it without
  // a word. Carry the builder's own errors onto the parts, where buildDay
  // reports them even when there is nothing to show.
  for (const message of body.errors ?? []) {
    const id = String(message).split(':')[0].trim();
    const part = parts.find((p) => p.id === id);
    if (part) part.error = `football-data: ${String(message).replace(`${id}:`, '').trim()}`;
  }
  return parts;
}

/**
 * The cups in one day.
 *
 * A cup's fixtures come from its own source and are cached for an hour, so a day
 * build normally slices a list it already holds. A cup that cannot be read is
 * absent from the day and says why in `errors`: a header with nothing under it
 * is worse than a missing competition.
 */
async function cupParts({ date, tz = DEFAULT_TZ } = {}) {
  const sourceCups = CUPS.filter((c) => c.provider === 'espn' || c.provider === 'koorayoum');
  return mapLimit(sourceCups, 3, async (cup) => {
    const def = {
      id: cup.id, name: cup.name, country: cup.country, provider: cup.provider,
      short: cup.short, color: cup.color, colorAlt: cup.colorAlt,
      matches: [], teams: {},
    };
    try {
      const body = await cupLeagueBody(cup);
      return { ...def, matches: body.matches, teams: body.teams };
    } catch (e) {
      return { ...def, error: `${cup.provider}: ${String(e?.message ?? e)}` };
    }
  });
}

async function arabParts({ date = null, tz = DEFAULT_TZ } = {}) {
  const out = [];
  if (PITCH_KEY) {
    try {
      out.push(...partsFromDataset(await buildPitchDataset(PITCH_KEY, { keys: ['egy'], cache: pitchStore }), 'pitchapi'));
    } catch (e) {
      out.push({ id: 'egy', name: L('الدوري المصري', 'Egyptian Premier League'), country: L('مصر', 'Egypt'), provider: 'pitchapi', matches: [], teams: {}, error: String(e.message ?? e) });
    }
  }
  if (GOAL_KEY) {
    // GOAL first: it owns the Saudi fixtures, the scores and the table. When it
    // refuses or answers empty, the league does not disappear - PitchAPI's Saudi
    // fixtures answer instead, after the dedupe rules in server/ksa-fallback.mjs.
    // The part says which source answered, so a league that looks odd can be
    // traced back to the provider that filled it.
    let goalPart = null;
    let goalError = null;
    try {
      const parts = partsFromDataset(await buildGoalDataset(GOAL_KEY, { keys: ['ksa'], cache: goalStore }), 'goalapi');
      goalPart = parts.find((p) => (p.matches ?? []).length) ?? null;
    } catch (e) {
      goalError = String(e?.message ?? e);
    }
    // GOAL answering is not the same as GOAL having this day. A partial answer
    // left the league out of the day entirely, so the test is whether GOAL has a
    // fixture ON THIS DAY, and the fallback covers the day it does not.
    const goalHasDay = goalPart && (!date || (goalPart.matches ?? []).some((m) => m.kickoff && dayKey(m.kickoff, tz) === date));
    if (goalPart && goalHasDay) {
      out.push(goalPart);
    } else {
      const fb = await pitchSaudiPart({ key: PITCH_KEY, cache: pitchSeasonCache });
      const usable = (fb.matches ?? []).length > 0;
      out.push({
        ...fb,
        goalError: goalError ?? 'goal returned no saudi fixtures',
        ...(usable ? {} : { error: fb.error ?? goalError ?? 'no saudi fixtures from either source' }),
      });
    }
  }
  return out;
}

/**
 * The competitions beyond the fixed set come from server/day-leagues.mjs: a
 * curated, ordered list with its inclusion rules written down, capped at
 * DAY_LEAGUE_CAP competitions a day. DAY_LEAGUES in the environment overrides
 * it as "provider:vendorId[:English name][:Arabic name]" entries.
 *
 * Each is fetched through the same 5-minute per-league cache, three at a time,
 * so a wide day never opens a connection per competition. One that fails is
 * left out of the day entirely - a competition that cannot be reached must not
 * appear, and a header with nothing under it is worse than a missing league.
 */
const DAY_ENV = (process.env.DAY_LEAGUES ?? '').split(',').map((x) => x.trim()).filter(Boolean);

const DAY_LIST = DAY_ENV.length
  ? dayLeagues(DAY_ENV.map((raw) => {
    const [provider, vendorId, en, ar] = raw.split(':');
    const row = DAY_LEAGUES_DEFAULT.find((l) => l.vendorId === vendorId);
    return row ?? {
      provider, vendorId, name: { ar: ar || en || vendorId, en: en || vendorId }, country: { ar: '', en: '' },
    };
  }))
  : dayLeagues(DAY_LEAGUES_DEFAULT);

/**
 * The day route's own ceiling.
 *
 * Ahmed opens the app on this screen. Every competition in it is a vendor call,
 * so without a ceiling one slow league is a screen that never paints. The route
 * now answers with whatever came back inside the budget, and a competition that
 * did not is absent with its reason in `errors` - which the app already reads.
 */
const DAY_BUDGET_MS = 8_000;
/** What the extras may spend before they are dropped; leaves room to assemble. */
const DAY_EXTRAS_MS = 5_500;

const sleepUntil = (ms) => new Promise((resolve) => { setTimeout(resolve, Math.max(0, ms)); });

/** Resolve with `fallback` if `promise` has not settled by the deadline. */
const withinBudget = (promise, deadline, fallback) => {
  const left = Math.max(0, deadline - Date.now());
  return Promise.race([promise, sleepUntil(left).then(() => fallback)]);
};

/**
 * Does a competition we already hold a body for play on this date?
 *
 * `null` means we hold nothing for it - it has never been read - and `false` means we
 * hold a fixture list and that list has nothing on this day. The difference decides
 * whether a failure is a gap on the screen or silence.
 */
async function heldFixturesOn(provider, vendorId, def, date, tz = DEFAULT_TZ) {
  if (!date) return null;
  const key = `${provider}:${vendorId}:${def?.id ?? ''}`;
  const inMemory = leagueCache.get(key)?.body ?? null;
  const stored = inMemory ? null : (await stageStore?.read(`${LEAGUE_STORE_PREFIX}:${key}`).catch(() => null))?.body ?? null;
  const body = inMemory ?? stored;
  if (!body || !Array.isArray(body.matches)) return null;
  return body.matches.some((m) => dayKey(m?.kickoff ?? m?.date, tz) === date);
}

/**
 * The fixtures we already hold for a competition, and a part built from them.
 *
 * When a provider refuses a read, the day used to lose that competition entirely - a
 * refusal is not a competition that does not exist, and dropping it is the one thing a
 * day list must never do silently. So a refused competition is filled from the last
 * read we hold, every row stamped with the time that read happened, and the refusal
 * stays in `errors`. Nothing is invented: a score or a minute is only what the source
 * said at that time, and the stamp says when.
 */
async function heldBody(provider, vendorId, def) {
  const key = `${provider}:${vendorId}:${def?.id ?? ''}`;
  const inMemory = leagueCache.get(key)?.body ?? null;
  if (inMemory) return inMemory;
  return (await stageStore?.read(`${LEAGUE_STORE_PREFIX}:${key}`).catch(() => null))?.body ?? null;
}

const dayFixturesKey = (provider, vendorId, date) => `dayfx:v1:${provider}:${vendorId}:${date}`;

/** Keep the rows a competition had on one date, so a refusal tomorrow can still fill it. */
function rememberDayFixturesFor(provider, vendorId, part, date, tz = DEFAULT_TZ) {
  if (!stageStore || !date || !part) return;
  const rows = (part.matches ?? []).filter((m) => m?.kickoff && dayKey(m.kickoff, tz) === date);
  if (!rows.length) return;
  stageStore.write(dayFixturesKey(provider, vendorId, date), {
    rows, teams: part.teams ?? {}, name: part.name ?? null, country: part.country ?? null,
    short: part.short ?? null, color: part.color ?? null, colorAlt: part.colorAlt ?? null,
    logoUrl: part.logoUrl ?? null, updatedAt: new Date().toISOString(),
  }).catch(() => {});
}

async function heldPartFor({ provider, vendorId, def, date, tz = DEFAULT_TZ, message }) {
  if (!date) return null;
  // The rows this competition had on this date are small and kept on their own; the
  // whole season is not, and a big league's body is refused by the store's size ceiling,
  // which left nothing to fill from.
  const forDate = await stageStore?.read(dayFixturesKey(provider, vendorId, date)).catch(() => null);
  if (forDate?.body?.rows?.length) {
    const readAt = forDate.body.updatedAt ?? null;
    return {
      id: vendorId, name: forDate.body.name ?? def.name, country: forDate.body.country ?? def.country,
      provider, short: forDate.body.short ?? null, color: forDate.body.color ?? null,
      colorAlt: forDate.body.colorAlt ?? null, logoUrl: forDate.body.logoUrl ?? null,
      teams: forDate.body.teams ?? {},
      matches: forDate.body.rows.map((m) => ({ ...m, readAt, heldRead: true })),
      fallback: true, source: `${provider} stored read`, readAt, heldRead: true,
      ...(message ? { error: String(message) } : {}),
    };
  }
  const body = await heldBody(provider, vendorId, def).catch(() => null);
  if (!body || !Array.isArray(body.matches)) return null;
  const onDate = body.matches.filter((m) => m?.kickoff && dayKey(m.kickoff, tz) === date);
  if (!onDate.length) return null;
  const part = partsFromDataset(body, provider)[0];
  if (!part) return null;
  const readAt = body.updatedAt ?? null;
  // The stamp rides on the rows as well as the competition: a row lifted from a stored
  // read must be able to say when it was true, and a screen that shows it without that
  // time is showing an old fact as a current one.
  const matches = (part.matches ?? []).map((m) => (m?.kickoff && dayKey(m.kickoff, tz) === date
    ? { ...m, readAt, heldRead: true }
    : m));
  return {
    ...part,
    matches,
    fallback: true,
    source: `${provider} stored read`,
    readAt,
    heldRead: true,
    ...(message ? { error: String(message) } : {}),
  };
}

async function extraParts({ date, tz = DEFAULT_TZ } = {}) {
  const deadline = Date.now() + DAY_EXTRAS_MS;
  return mapLimit(DAY_LIST, 4, async (x) => {
    const def = {
      key: x.vendorId, id: x.vendorId, season: '2026/2027',
      name: x.name, country: x.country, logoUrl: x.logoUrl,
      short: String(x.name?.en ?? x.vendorId).replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'LG',
      color: '#121722', colorAlt: '#B7FF3C',
    };
    const dropped = { id: x.vendorId, name: def.name, country: def.country, provider: x.provider, matches: [], teams: {}, error: 'timed out inside the day budget', neverRead: true };
    try {
      const body = await withinBudget(leagueBody(x.provider, x.vendorId, def), deadline, null);
      if (!body) {
        // The same judgement as a refusal: nothing on today is not a gap. What we hold
        // still fills the day when it has a fixture on this date.
        const held = await heldPartFor({ provider: x.provider, vendorId: x.vendorId, def, date, tz, message: 'timed out inside the day budget' }).catch(() => null);
        if (held) return held;
        const onThisDay = await heldFixturesOn(x.provider, x.vendorId, def, date, tz).catch(() => null);
        if (onThisDay === false) dropped.quiet = true;
        if (onThisDay !== null) dropped.neverRead = false;
        return dropped;
      }
      const built = partsFromDataset(body, x.provider)[0];
      rememberDayFixturesFor(x.provider, x.vendorId, built, date, tz);
      return built;
    } catch (e) {
      // Not reachable right now: absent from the day. What the failure is worth saying
      // depends on whether this competition has anything on today. Never read at all,
      // or read before and holding no fixture on this date, and the reader has lost
      // nothing - so it is not a missing competition.
      const message = String(e?.message ?? e);
      // A refusal is not an empty competition. If we hold this competition's fixtures
      // for the date, they go in the day, stamped with when they were read, and the
      // refusal is still reported in `errors`.
      const held = await heldPartFor({ provider: x.provider, vendorId: x.vendorId, def, date, tz, message }).catch(() => null);
      if (held) return held;
      const onThisDay = await heldFixturesOn(x.provider, x.vendorId, def, date, tz).catch(() => null);
      const quiet = onThisDay === false;
      const neverRead = onThisDay === null;
      return { id: x.vendorId, name: def.name, country: def.country, provider: x.provider, matches: [], teams: {}, error: message, neverRead, quiet };
    }
  });
}

/* ------------------------------------------------------------------ *
 * Live matches.
 *
 * One snapshot per match, refreshed on a 30-second cadence while it is in play,
 * served from memory to every reader. See server/live.mjs for the rules; this
 * section is the part that talks to the vendors.
 * ------------------------------------------------------------------ */

const espnLiveCache = createEspnCache();

/** football-data's single-match resource: the score and the minute, one call. */
async function fdLiveMatch(id) {
  if (!KEY) throw new Error('server has no FOOTBALL_DATA_KEY configured');
  const hint = fdFixtureHint(id);
  const scope = hint?.leagueId ?? '*';
  // The live refresher queues for a slot instead of being refused: a match in
  // play is the one caller that must not lose its turn to the day build, and
  // waiting a few seconds here costs a snapshot's freshness, not a screen.
  await fdGate(scope, { wait: true, maxWaitMs: 8_000 });
  const res = await fetch(`https://api.football-data.org/v4/matches/${encodeURIComponent(String(id).replace(/^fd-/, ''))}`, {
    headers: { 'X-Auth-Token': KEY },
    signal: vendorSignal(),
  });
  if (res.status === 429) {
    const retryAfter = Number(res.headers?.get?.('retry-after')) || 60;
    fdNoteRateLimit(scope, retryAfter);
    const err = new Error(`football-data 429: retry in ${retryAfter}s`);
    err.retryable = true;
    err.retryAfterSeconds = retryAfter;
    throw err;
  }
  if (!res.ok) throw new Error(`football-data ${res.status}`);
  return res.json();
}

const numOrNull = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * One match's live state, from whichever source owns it.
 *
 * What each source can actually give, which is the whole point of saying it
 * plainly: football-data gives the score and the minute on its single-match
 * resource and no events on this plan, so the events come from ESPN's timeline
 * for the same fixture; PitchAPI gives events, statistics and the score from one
 * match resource; the two cup sources publish no live events at all, so a cup
 * tie reports its status and says the source has no live feed rather than
 * showing a still screen as if it were live.
 */
/**
 * A big-five match's live state from ESPN.
 *
 * ESPN's summary carries the score, the status, the clock and the key events in
 * one payload, with no key and no rate-limit headers, so the live poller does
 * not spend football-data's ten-a-minute budget that the day feed needs. The
 * event id is resolved once from the scoreboard for the fixture's day and then
 * remembered, so a steady state is one call per refresh per match.
 *
 * Score and events come from the same payload, which is the point: the
 * football-data path had the score from one source and the timeline from
 * another, and they disagreed by a minute or two mid-match.
 */
const espnEventIds = new Map();

async function espnLiveSnapshot(id) {
  const hint = fdFixtureHint(id);
  if (!hint?.homeName || !hint?.awayName || !hint?.kickoff) return null;
  const code = ESPN_LEAGUES[hint.leagueId];
  if (!code) return null;
  let eventId = espnEventIds.get(id)?.eventId ?? null;
  if (!eventId) {
    const date = String(hint.kickoff).slice(0, 10).replace(/-/g, '');
    const board = await fetchScoreboard({ code, date });
    const ev = pickEvent(board, { homeName: hint.homeName, awayName: hint.awayName });
    if (!ev?.id) return null;
    eventId = String(ev.id);
    espnEventIds.set(id, { eventId });
  }
  let summary;
  try {
    summary = await fetchSummary({ code, eventId });
  } catch (e) {
    espnEventIds.delete(id);
    throw e;
  }
  const comp = (summary?.header?.competitions ?? [])[0];
  if (!comp) {
    espnEventIds.delete(id);
    return null;
  }
  const state = comp?.status?.type?.state;
  const status = state === 'in' ? 'live' : state === 'post' ? 'finished' : 'upcoming';
  const comps = comp.competitors ?? [];
  const home = comps.find((c) => c?.homeAway === 'home') ?? null;
  const away = comps.find((c) => c?.homeAway === 'away') ?? null;
  const sideOfTeamId = (teamId) => comps.find((c) => String(c?.team?.id) === String(teamId))?.homeAway ?? null;
  const events = mapKeyEvents(summary?.keyEvents, { sideOfTeamId });
  // "45'+3'" is the base minute plus stoppage; stripping the plus read it as 453.
  const clockBase = String(comp?.status?.displayClock ?? '').replace(/[^0-9+]/g, '').split('+')[0];
  const vendorMinute = clockBase ? Number(clockBase) : null;
  const { minute, minuteComputed } = minuteFor({ vendorMinute, kickoff: hint.kickoff, status });
  const scoreOf = (c) => (c && c.score !== undefined && c.score !== null && c.score !== '' ? Number(c.score) : null);
  return {
    id,
    provider: 'espn',
    leagueId: hint.leagueId,
    status,
    minute,
    minuteComputed,
    homeScore: status === 'upcoming' ? null : scoreOf(home),
    awayScore: status === 'upcoming' ? null : scoreOf(away),
    kickoff: hint.kickoff,
    home: { name: { ar: AR_CLUBS[normName(hint.homeName)] ?? hint.homeName, en: hint.homeName } },
    away: { name: { ar: AR_CLUBS[normName(hint.awayName)] ?? hint.awayName, en: hint.awayName } },
    events,
    eventsSource: events.length ? 'espn' : 'none',
    liveSource: 'espn',
    asOf: new Date().toISOString(),
  };
}

/**
 * The day list, with the matches in play taken from the live hub.
 *
 * The carried football-data body is the authority on fixtures and finished
 * results, and this leaves both alone. It is not the authority on whether a
 * match is being played right now: a rate-limited day feed was still saying
 * "upcoming" at 81 minutes, and that is the first thing a reader sees on the
 * home screen. So every fd match that is in play, or whose kick-off has passed
 * within the last three hours, takes its status, score and minute from the same
 * ESPN path the match page reads.
 */
/**
 * A row that has since started or finished is not delayed.
 *
 * The delayed flag is set while a day is assembled, from the provider's own word; a live
 * overlay can then turn that row into a live one, and a live row marked delayed is its
 * own wrong claim.
 */
function clearDelayed(body) {
  for (const m of body?.matches ?? []) {
    if (m && m.delayed && String(m.status ?? '').toLowerCase() !== 'upcoming') {
      delete m.delayed;
      delete m.scheduledKickoff;
    }
  }
  return body;
}

/** When each match's last snapshot was written, so a live one is not rewritten per request. */
/** How long a live snapshot may be presented as the current state before it says its age. */
const LIVE_SNAPSHOT_FRESH_MS = 15 * 60_000;
const resultWriteAt = new Map();

async function overlayLive(body) {
  const matches = Array.isArray(body?.matches) ? body.matches : [];
  const nowMs = Date.now();
  // Any row the live hub can read, not only the football-data ones. A pitchapi row was
  // never patched, so a Saudi match that finished 2-1 sat on the day screen as "not
  // started" while /api/live and the league route both had it finished. The cup ids are
  // left out on purpose: nothing can read them live yet, and a row with no live source
  // keeps the honest unconfirmed mark instead of being probed every request.
  const LIVE_PREFIXES = ['fd-', 'pa-', 'go-'];
  const candidates = matches
    .filter((m) => typeof m?.id === 'string' && LIVE_PREFIXES.some((p) => m.id.startsWith(p)))
    .filter((m) => {
      if (m.status === 'live' || m.status === 'ht') return true;
      if (m.status !== 'upcoming') return false;
      const ko = Date.parse(m.kickoff ?? '');
      if (!Number.isFinite(ko) || ko > nowMs) return false;
      // A row with no score keeps asking for a while after its kick-off: one fetch fills
      // it, the result is stored, and later serves come from the store instead of asking
      // again. Without this a match the hub had let go stayed scoreless for good.
      const span = (m.homeScore == null && m.awayScore == null) ? 12 * 3600_000 : 3 * 3600_000;
      return nowMs - ko < span;
    })
    // The ceiling is there to bound the work, not to choose which rows get corrected. It
    // used to take the list in order, so on a day with eleven matches past kick-off most
    // of them were never looked at and stayed "upcoming" for hours - five finished results
    // and three live scores that /api/live already held. The rows that look most wrong go
    // first, and the ceiling is wide enough for a full day.
    .sort((a, b) => {
      const need = (m) => (m.homeScore == null && m.awayScore == null ? 2 : 0)
        + (m.status === 'upcoming' ? 1 : 0);
      const d = need(b) - need(a);
      if (d !== 0) return d;
      return Date.parse(a.kickoff ?? 0) - Date.parse(b.kickoff ?? 0);
    })
    .slice(0, 16);
  if (!candidates.length) return body;

  liveHub.track(candidates.map((m) => m.id));
  const patch = new Map();
  for (const m of candidates) {
    const snap = liveHub.snapshot(m.id);
    if (snap && !snap.pending && snap.status) patch.set(m.id, snap);
  }
  // A hub that has not filled its first snapshot yet would leave the old word
  // on screen for one cycle, and the first reader after a restart is exactly
  // the reader this is for. So those few are answered directly, inside a short
  // budget: the ESPN summary behind them is cached, so the hub's own refresh
  // that follows costs nothing extra.
  // A hub snapshot is pending for a row until its first poll lands, and four direct
  // fallbacks per request left the rest flapping: a live match read as upcoming on one
  // request and live on the next. Eight covers a full round of simultaneous kick-offs.
  const missing = candidates.filter((m) => !patch.has(m.id)).slice(0, 8);
  if (missing.length) {
    const settled = await Promise.allSettled(missing.map((m) => Promise.race([
      liveOne(m.id),
      new Promise((resolve) => setTimeout(() => resolve(null), 2500)),
    ])));
    settled.forEach((r, i) => {
      const snap = r.status === 'fulfilled' ? r.value : null;
      if (snap && snap.status) patch.set(missing[i].id, snap);
    });
  }
  if (!patch.size) return body;

  const patched = (m) => {
    const s = patch.get(m?.id);
    if (!s) return m;
    const next = { ...m, status: s.status };
    if (s.minute != null) next.minute = s.minute;
    if (s.minuteComputed) next.minuteComputed = true;
    if (s.homeScore != null && s.awayScore != null) {
      next.homeScore = s.homeScore;
      next.awayScore = s.awayScore;
    }
    if (s.liveSource) next.liveSource = s.liveSource;
    // A finished result is the one live fact worth keeping past the hub: the hub lets a
    // match go a few minutes after it ends, and the day then fell back to a stored body
    // that said "not started" for a match everyone had seen finish. Written once, read
    // back by the day edge.
    // Every snapshot the hub gives is worth keeping, not only the final one. A match the
    // hub let go between two polls lost its result entirely: on 2 January fd-560722 and
    // fd-564799 were live at 18:48 and still read upcoming two hours later, because only
    // a finished snapshot was ever stored and the hub never reported these two as
    // finished while we were looking. The last snapshot is written with its time, so a
    // later reader can tell a fresh live state from an old one.
    if (s.homeScore != null && s.awayScore != null && stageStore
      && (s.status === 'finished' || s.status === 'live' || s.status === 'ht')) {
      const lastWrite = resultWriteAt.get(m.id) ?? 0;
      const gap = s.status === 'finished' ? 0 : 60_000;
      if (Date.now() - lastWrite >= gap) {
        resultWriteAt.set(m.id, Date.now());
        stageStore.write(`result:v1:${m.id}`, {
          status: s.status, homeScore: s.homeScore, awayScore: s.awayScore,
          liveSource: s.liveSource ?? null, at: new Date().toISOString(),
        }).catch(() => {});
      }
    }
    return next;
  };
  const out = matches.map(patched);
  const live = out.filter((m) => m.status === 'live' || m.status === 'ht').length;
  // The day screen draws the competitions, not the flat list: patching only the flat
  // list left every live match saying "لم تبدأ" under its competition while the same
  // payload's flat list said live at minute 9, and the two counts disagreed. So the
  // patch goes into the nested lists and their per-competition live counts too.
  const competitions = Array.isArray(body?.competitions)
    ? body.competitions.map((c) => {
      const rows = Array.isArray(c?.matches) ? c.matches.map(patched) : c?.matches;
      if (!Array.isArray(rows)) return c;
      return { ...c, matches: rows, live: rows.filter((m) => m.status === 'live' || m.status === 'ht').length };
    })
    : body?.competitions;
  return {
    ...body,
    matches: out,
    competitions,
    counts: body?.counts ? { ...body.counts, live } : body?.counts,
    liveOverlay: { patched: patch.size, at: new Date().toISOString() },
  };
}

async function liveOne(id) {
  const parsed = parseMatchId(id);
  const asOf = new Date().toISOString();

  if (parsed.provider === 'football-data.org') {
    // ESPN first: it is the live source for the big five, and it keeps
    // football-data's budget for the day feed and the finished-match truth.
    try {
      const espn = await espnLiveSnapshot(id);
      if (espn) return espn;
    } catch { /* fall through to football-data */ }
    const raw = await fdLiveMatch(id);
    const status = fdStatus(raw?.status);
    const hint = fdFixtureHint(id);
    const leagueId = hint?.leagueId ?? String(raw?.competition?.code ?? '').toLowerCase();
    let events = [];
    let eventsSource = 'none';
    if (raw?.homeTeam?.name && raw?.awayTeam?.name) {
      try {
        const espn = await buildEspnTimeline({
          leagueId,
          kickoff: raw.utcDate,
          homeName: raw.homeTeam.name,
          awayName: raw.awayTeam.name,
          cache: espnLiveCache,
          finished: false,
        });
        events = espn.events ?? [];
        eventsSource = espn.source ?? 'none';
      } catch { /* the score still stands on its own */ }
    }
    const { minute, minuteComputed } = minuteFor({ vendorMinute: raw?.minute, kickoff: raw?.utcDate, status });
    return {
      id, provider: 'football-data.org', leagueId, status, minute, minuteComputed,
      homeScore: status === 'upcoming' ? null : numOrNull(raw?.score?.fullTime?.home),
      awayScore: status === 'upcoming' ? null : numOrNull(raw?.score?.fullTime?.away),
      kickoff: raw?.utcDate ?? null,
      home: { name: { ar: AR_CLUBS[normName(raw?.homeTeam?.name)] ?? raw?.homeTeam?.name ?? '', en: raw?.homeTeam?.name ?? '' } },
      away: { name: { ar: AR_CLUBS[normName(raw?.awayTeam?.name)] ?? raw?.awayTeam?.name ?? '', en: raw?.awayTeam?.name ?? '' } },
      events, eventsSource,
      liveSource: 'football-data.org',
      asOf,
    };
  }

  if (/^pa-/.test(id)) {
    if (!PITCH_KEY) throw new Error('server has no PITCHAPI_KEY configured');
    // The vendor wants the fixture id alone (m_...), not the app's league-prefixed id:
    // passing "egy-m_..." matched no fixture, so every PitchAPI live row came back with
    // no clubs, no kickoff and no score while the request itself succeeded.
    const vendorMatchId = parsePitchMatchId(id) ?? String(id).replace(/^pa-/, '');
    const pd = await fetchPitchDetail({ matchId: vendorMatchId, key: PITCH_KEY, cache: pitchCache, finished: false });
    const m = pd?.match ?? {};
    // Every spelling the vendor has used, and the clock when it uses one we do not
    // know: a live row that says "not started" during the match is the one failure a
    // live screen cannot afford.
    const resolved = resolveStatus({ vendorStatus: m.status, kickoff: m.kickoff ?? m.time_utc ?? null });
    let status = resolved.status;
    // In play, the vendor's live snapshot is the only thing that knows the score and
    // the clock. The stored match resource is what said "not started" during a match.
    // From just before kick-off, not only once our state says "live": the vendor's
    // stored resource lags the whistle and the snapshot does not.
    const koMs = Date.parse(m.kickoff ?? m.time_utc ?? '');
    const nearWindow = Number.isFinite(koMs) && Date.now() >= koMs - 5 * 60_000 && Date.now() <= koMs + 3 * 60 * 60_000;
    const liveSnap = (status === 'live' || (status === 'upcoming' && nearWindow))
      ? await fetchPitchLive({ matchId: parsePitchMatchId(id) ?? String(id).replace(/^pa-/, ''), key: PITCH_KEY }).catch(() => null)
      : null;
    // The snapshot decides the state: it knows when the match ended, and a row that
    // keeps saying "live" with a minute of 120 for a finished match is as wrong as the
    // pre-match screen it replaced.
    if (liveSnap?.status === 'finished') {
      status = 'finished';
      // The lists are on a ten-minute clock and the snapshot is not: a result it
      // already reports is pushed into the day and the competition body now, so a
      // match that ends does not sit in the list reading "مباشر 90".
      const kickoff = m.kickoff ?? m.time_utc ?? null;
      setTimeout(() => refreshAfterFinish({ id, kickoff }), 0);
    } else if (liveSnap?.status === 'started') status = 'live';
    // The snapshot is the authority both ways: a clock that guessed "live" off the
    // scheduled time goes back to not started when the vendor says it has not begun.
    else if (status === 'live' && resolved.statusSource === 'clock' && liveSnap
      && /not[_-]?started|schedul|pre[_-]?match|timed/i.test(String(liveSnap.status ?? ''))) status = 'upcoming';
    const { minute, minuteComputed } = minuteFor({
      vendorMinute: liveSnap?.clock?.minute ?? m.minute,
      kickoff: m.kickoff ?? m.time_utc,
      status,
    });
    return {
      id, provider: 'pitchapi', leagueId: m.leagueId ?? '', status, minute, minuteComputed,
      // Only while it still has not started: a match the snapshot turned live is live,
      // and a live row marked delayed would be its own wrong claim.
      ...(resolved.delayed && status === 'upcoming' ? { delayed: true, scheduledKickoff: m.kickoff ?? m.time_utc ?? null } : {}),
      // Begun, numbers late: the same flag the day row and the match page carry, so a
      // screen draws one state from one field wherever it reads the match.
      ...(startedWaitingFor({ status, kickoff: m.kickoff ?? m.time_utc ?? null }) ? { startedWaiting: true } : {}),
      // The detail adapter hands the match resource over in camelCase (scoreHome), the
      // raw resource spells it score_home: reading only the snake_case left a finished
      // live row with no score at all.
      homeScore: status === 'upcoming' ? null : numOrNull(liveSnap?.score_home ?? m.score_home ?? m.scoreHome),
      awayScore: status === 'upcoming' ? null : numOrNull(liveSnap?.score_away ?? m.score_away ?? m.scoreAway),
      ...(liveSnap ? {
        liveStatus: liveSnap.status ?? null,
        liveAgeSeconds: liveSnap.age_seconds ?? null,
        liveStale: Boolean(liveSnap.stale),
      } : {}),
      kickoff: m.kickoff ?? m.time_utc ?? null,
      // The Arabic name the rest of the app already resolved for this club - from the
      // table, or from the lookup the club card and the team screen made - instead of
      // a bare Latin name on a live row. The live loop never calls the network for a
      // name: it refreshes every thirty seconds and a row is not worth a lookup.
      home: { name: { ar: pitchTeamArabic.get(String(m.homeTeam?.id ?? '')) ?? await arabicClubNameFor(m.homeTeam?.name ?? '', { offline: true }).catch(() => null) ?? AR_CLUBS[normName(m.homeTeam?.name)] ?? m.homeTeam?.name ?? '', en: m.homeTeam?.name ?? '' } },
      away: { name: { ar: pitchTeamArabic.get(String(m.awayTeam?.id ?? '')) ?? await arabicClubNameFor(m.awayTeam?.name ?? '', { offline: true }).catch(() => null) ?? AR_CLUBS[normName(m.awayTeam?.name)] ?? m.awayTeam?.name ?? '', en: m.awayTeam?.name ?? '' } },
      events: pd?.events ?? [],
      eventsSource: (pd?.events ?? []).length ? 'pitchapi' : 'none',
      liveSource: 'pitchapi',
      ...(pd?.reconciled ? { timelineReconciled: pd.reconciled } : {}),
      asOf,
    };
  }

  // A cup: the source publishes no live feed, so the snapshot says so instead of
  // pretending a stale card is a live one.
  const cup = CUPS.find((c) => id.startsWith(`es-${c.id}-`) || id.startsWith(`ko-${c.id}-`));
  if (cup) {
    const body = await cupLeagueBody(cup);
    const match = (body.matches ?? []).find((m) => m.id === id);
    if (!match) throw new Error('this cup match is not in the cup any more');
    const { minute, minuteComputed } = minuteFor({ kickoff: match.kickoff, status: match.status });
    return {
      id, provider: cup.provider, leagueId: cup.id, status: match.status, minute, minuteComputed,
      homeScore: match.homeScore, awayScore: match.awayScore, kickoff: match.kickoff,
      home: { name: body.teams?.[match.homeId]?.name ?? { ar: '', en: '' } },
      away: { name: body.teams?.[match.awayId]?.name ?? { ar: '', en: '' } },
      events: [], eventsSource: 'none', liveSource: 'none',
      liveNote: { ar: 'المصدر ده مش بينشر أحداث مباشرة', en: 'this source publishes no live events' },
      asOf,
    };
  }

  throw new Error('this competition has no live source yet');
}

const liveHub = createLiveHub({ fetchOne: liveOne });
liveHub.start();

/* ------------------------------------------------------------------ *
 * The player card.
 *
 * The app passes the feed's own playerId from wherever it found the player, so
 * the endpoint has to know which id space that is. Today there are three:
 * `p_...` from PitchAPI line-ups and timeline events, `pl-<n>` from a
 * football-data scorers row, and `tifo-<n>` from the ratings feed. Each is
 * answered by the source that owns it, and an id space we cannot answer says so
 * instead of guessing.
 * ------------------------------------------------------------------ */

const playerCache = createStandingsCache({ ttlMs: 6 * 60 * 60_000 });

const pick = (obj, keys) => {
  for (const k of keys) {
    const v = obj?.[k];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
};

const numOrUndef = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
};

/** A date the app can print, or undefined. */
const dateOrUndef = (v) => {
  const t = Date.parse(v ?? '');
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : undefined;
};

const ageFrom = (birthDate) => {
  const t = Date.parse(birthDate ?? '');
  if (!Number.isFinite(t)) return undefined;
  const d = new Date(t);
  const now = new Date();
  let age = now.getUTCFullYear() - d.getUTCFullYear();
  const m = now.getUTCMonth() - d.getUTCMonth();
  if (m < 0 || (m === 0 && now.getUTCDate() < d.getUTCDate())) age -= 1;
  return age;
};

const localized = (value) => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'object') return value;
  return L(String(value), String(value));
};

/**
 * The club a player is listed under in his competition's scorer list.
 *
 * football-data's person resource sometimes names the national side where a club
 * belongs, and a card with no club reads as broken. The list the app already draws
 * has the player against his club, so it is read from Postgres - one indexed row,
 * no vendor call - and used only when it names exactly one club.
 */
async function clubFromScorers(leagueKey, playerId) {
  if (!leagueKey || !playerId) return null;
  const season = new Date().getFullYear();
  const stored = await stageStore?.read(`scorers:v1:football-data:${leagueKey}:${season}`).catch(() => null);
  const rows = stored?.body?.scorers ?? [];
  if (!rows.length) return null;
  const hit = rows.find((r) => String(r?.playerId ?? '') === String(playerId));
  if (!hit?.teamId) return null;
  // The row's own club label can be empty; the list's team map carries the club the
  // app already draws, so the name and the crest come from there when it does.
  const fromTeams = stored?.body?.teams?.[hit.teamId] ?? null;
  const name = (hit.teamName?.en || hit.teamName?.ar) ? hit.teamName : (fromTeams?.name ?? L('', ''));
  return {
    id: hit.teamId,
    name,
    crest: hit.teamCrest ?? fromTeams?.crestUrl ?? null,
    leagueName: NAMES[leagueKey] ?? null,
  };
}

/**
 * A player from an ESPN athlete id, out of the lists we already hold.
 *
 * ESPN's athlete numbers share a shape with football-data's person numbers, so
 * routing "espn-p180639" to football-data answered with a different man entirely -
 * a Swedish defender on the Saudi league's top scorer. The scorer lists we store
 * name the athlete, his club and his goals, so the card is built from that and says
 * plainly that the deeper record is not available for this id.
 */
async function playerFromEspnLists(playerId) {
  const season = new Date().getFullYear();
  for (const slug of Object.values(ESPN_SCORER_SLUGS)) {
    const stored = await stageStore?.read(`scorers:v1:espn:${slug}:${season}`).catch(() => null);
    const row = (stored?.body?.scorers ?? []).find((r) => String(r?.playerId ?? '') === String(playerId));
    if (!row) continue;
    const team = row.teamId ? stored?.body?.teams?.[row.teamId] ?? null : null;
    // The club name in the stored list is often Latin only; the Arabic name is the
    // same one the rest of the app uses, from the club table and the Arabic article.
    const teamName = [team?.name, row.teamName].find((n) => n && ((n.ar ?? '') !== '' || (n.en ?? '') !== '')) ?? null;
    if (teamName && !teamName.ar && teamName.en) {
      const ar = await arabicClubNameFor(teamName.en).catch(() => null);
      if (ar) teamName.ar = ar;
    }
    // The stored list's club label can be Latin only ("Al Ahli"), and that plain
    // name is a disambiguation page on Wikipedia, so no Arabic comes back. The app
    // already knows the club by id, with the Arabic name the vendor sends, so the
    // id is asked for when the label alone does not resolve - and it carries the
    // crest the list left out.
    let crest = team?.crestUrl ?? null;
    if (teamName && !teamName.ar && row.teamId) {
      const leagueKey = String(row.teamId).match(/^pa-([a-z0-9-]+?)-t_/)?.[1];
      if (leagueKey) {
        const known = await teamIdentity(String(row.teamId), `pa-${leagueKey}`).catch(() => null);
        if (known?.name?.ar) teamName.ar = known.name.ar;
        if (!crest && known?.crest) crest = known.crest;
      }
    }
    return {
      player: {
        id: playerId,
        name: row.name ?? L('', ''),
        ...(row.position ? { position: row.position } : {}),
      },
      team: row.teamId ? {
        id: row.teamId,
        // The list's team map can carry the id with an empty label; the row's own
        // club name is the fallback, and the Arabic table before the Latin one.
        name: teamName ?? L('', ''),
        crest,
        leagueName: null,
      } : null,
      stats: {
        ...(row.goals !== null && row.goals !== undefined ? { goals: row.goals } : {}),
        ...(row.assists !== null && row.assists !== undefined ? { assists: row.assists } : {}),
      },
      recent: [],
      partial: true,
      message: L(
        'السجل التفصيلي للاعب ده لسه مش متاح، بس أهدافه وموسمه من قايمة الهدافين',
        'The detailed record is not available for this player yet; his goals and season come from the scorer list',
      ),
      updatedAt: new Date().toISOString(),
    };
  }
  return null;
}

/**
 * A player page for an Egyptian scorer.
 *
 * The scorers tab links each row to /api/player?id=egp-..., and those ids exist only
 * on the scorers list. Without this the tap lands on "unknown player". What the list
 * knows is served, marked as coming from the list, and the fields it does not carry
 * stay null rather than being filled in.
 */
async function playerFromEgyptScorers(playerId, asked) {
  const stored = await stageStore?.read(EGYPT_KEY).catch(() => null);
  const rows = stored?.body?.scorers ?? [];
  const row = rows.find((r) => String(r?.playerId ?? '') === String(playerId));
  if (!row) return null;
  return {
    player: {
      id: asked,
      name: row.name ?? { ar: '', en: '' },
      ...(row.photoUrl ? { photoUrl: row.photoUrl, photoSource: 'scorers-list' } : {}),
    },
    team: row.teamName ? { id: row.teamId ?? null, name: row.teamName } : null,
    stats: { goals: row.goals ?? null, assists: row.assists ?? null, apps: row.apps ?? null },
    recent: [],
    partial: false,
    source: 'egypt-scorers',
    message: L('الصفحة دي متجمّعة من قايمة هدافي الدوري، مش من سجل اللاعب الكامل', 'This page is built from the league scorers list, not the full player record'),
    updatedAt: new Date().toISOString(),
    cached: false,
    stale: false,
  };
}

/* ------------------------------------------------------------------ *
 * Arabic names for a lineup.
 *
 * The vendor names most Egyptian squads in Latin, in both language slots, so a squad
 * list read half-translated. The app already knows how to put a Latin name into Arabic:
 * the table of names it has confirmed, and a Wikipedia title lookup behind it, kept in
 * Postgres so a name is resolved once. This runs that over a match's lineups - the ones
 * we already know are filled in the answer, and a few unknowns are resolved behind the
 * request so the next open of that match draws them.
 * ------------------------------------------------------------------ */
const LINEUP_AR_BUDGET = 8;

async function fillLineupArabic(body) {
  const lineups = body?.detail?.lineups ?? [];
  if (!lineups.length) return body;
  const unknown = [];
  for (const side of lineups) {
    // A coach's name is the same gap as a player's, and there are only two per match.
    for (const p of [...(side.starters ?? []), ...(side.bench ?? []), ...(side.coach ? [side.coach] : [])]) {
      if (!p?.name || p.name.ar) continue;
      const en = String(p.name.en ?? '').trim();
      if (!en) continue;
      const key = `player:${normName(en)}`;
      const known = arabicPlayerName(en) ?? playerNameCache.get(key)?.ar ?? null;
      if (known) {
        p.name = { ...p.name, ar: known, script: 'arabic' };
        continue;
      }
      unknown.push({ p, en, key });
    }
  }
  // One last pass: whatever wrote the Arabic - our table, the vendor, a fill from an
  // earlier build - the marker has to agree with the name, or a row reads Arabic and
  // says it is Latin.
  for (const side of lineups) {
    for (const p of [...(side.starters ?? []), ...(side.bench ?? []), ...(side.coach ? [side.coach] : [])]) {
      if (p?.name) p.name = withScript(p.name);
    }
  }
  // Behind the request: a handful at a time, so a match page does not spend the whole
  // budget on names and the next build of this match draws them.
  for (const { p, en, key } of unknown.slice(0, LINEUP_AR_BUDGET)) {
    Promise.resolve()
      .then(() => arabicNameFromWikipedia({ name: en }))
      .then((ar) => {
        playerNameCache.set(key, { at: Date.now(), ar: ar ?? null });
        if (!ar) return;
        // The body the cache holds is the object this closure points at, so the name
        // that arrives after the answer is drawn the next time this match is read,
        // without waiting for the whole detail to be rebuilt.
        p.name = { ...p.name, ar, script: 'arabic' };
        persistPlayerArabicNames();
      })
      .catch(() => {});
  }
  return body;
}

/* ------------------------------------------------------------------ *
 * A player's career, from Wikipedia, kept where a tap does not pay for it.
 *
 * The career table is read once a week per player and stored, so opening a player
 * page is one indexed read and never a call to Wikipedia. A player we have never
 * read answers without a career and says it is loading; the fill runs behind that
 * request, and the next open draws it. That is the same rule the rest of the app
 * follows: nothing on a tap waits for a vendor.
 * ------------------------------------------------------------------ */
const CAREER_PREFIX = 'wiki:career:v1';
const CAREER_TTL_MS = 7 * 24 * 60 * 60_000;
const careerMemory = new Map();
const careerRefreshing = new Set();

function careerKey(enName, currentClubEn) {
  return `${normName(enName)}|${normName(currentClubEn)}`;
}

/** Fill one player's career behind whatever request asked, at most once at a time. */
function refreshCareer({ key, enName, currentClubEn }) {
  if (careerRefreshing.has(key)) return;
  careerRefreshing.add(key);
  Promise.resolve()
    .then(() => careerFor({
      enName,
      currentClubEn,
      clubArabic: (name) => arabicClubNameFor(name).catch(() => null),
    }))
    .then((value) => {
      careerMemory.set(key, { at: Date.now(), value });
      return stageStore?.write(`${CAREER_PREFIX}:${key}`, value);
    })
    .catch(() => {})
    .finally(() => careerRefreshing.delete(key));
}

/**
 * The career we already hold for a player, or a note saying why there is none.
 *
 * A stale copy is still served while it is refreshed: a career that is a week and a
 * day old is the same career, and an empty box on a tap is worse.
 */
async function careerPayload({ enName, currentClubEn }) {
  if (!enName || !currentClubEn) return { career: null, reason: 'no-article' };
  const key = careerKey(enName, currentClubEn);
  const now = Date.now();
  const hit = careerMemory.get(key);
  if (hit && now - hit.at < CAREER_TTL_MS) return hit.value;
  const saved = await stageStore?.read(`${CAREER_PREFIX}:${key}`).catch(() => null);
  const savedAt = saved?.updatedAt ? Date.parse(saved.updatedAt) : NaN;
  if (saved?.body) {
    careerMemory.set(key, { at: Number.isFinite(savedAt) ? savedAt : now, value: saved.body });
    if (Number.isFinite(savedAt) && now - savedAt < CAREER_TTL_MS) return saved.body;
    refreshCareer({ key, enName, currentClubEn });
    return saved.body;
  }
  refreshCareer({ key, enName, currentClubEn });
  return { career: null, reason: 'pending' };
}

async function buildPlayerCard({ playerId, leagueId, debug = false }) {
  const asked = String(playerId);
  // The app prefixes a vendor id the way it prefixes clubs and matches, so the
  // same player arrives as p_05Kbzt, pa-p_05Kbzt or l_0bfbkO-p_05Kbzt. The
  // vendor's id is the tail after the last dash; the id the caller sent is what
  // the answer carries back, so the app can match it to the row it drew.
  const id = /(^|-)(p_[A-Za-z0-9]+)$/.test(asked) ? asked.slice(asked.lastIndexOf('p_')) : asked;
  const out = { player: { id: asked }, team: null, stats: {}, recent: [], partial: false };

  // The Egyptian scorers list carries its own player ids (egp-...), and the app links
  // a scorer row to its player page. The vendors have no player record under those
  // ids, so the card is built from the row that named the player - the Arabic name,
  // the club and the goals, and nothing that was not in that row.
  if (/^egp-/.test(id)) {
    const fromScorers = await playerFromEgyptScorers(id, asked);
    if (fromScorers) return fromScorers;
  }

  // ESPN athlete ids are not football-data person ids, even though they look alike.
  if (/^espn-p\d+$/.test(id)) {
    const fromList = await playerFromEspnLists(id);
    if (fromList) return fromList;
  }

  if (id.startsWith('p_')) {
    if (!PITCH_KEY) throw new Error('server has no PITCHAPI_KEY configured');
    const raw = await fetchPlayerById(id, PITCH_KEY);
    if (!raw) return null;
    if (debug) {
      out.shape = Object.keys(raw);
      out.rawCountryCode = raw?.country_code ?? null;
    }
    const name = pick(raw, ['name', 'full_name', 'display_name', 'fullName']);
    const pitchName = localized(name) ?? { ar: '', en: '' };
    // The vendor names every player in Latin, so a card with no Arabic name from the
    // club table asks the same Arabic title the rest of the app uses, once, and keeps
    // the answer. An Egyptian player reading "Amr Hossam" on an Arabic screen is the
    // first thing a reader notices.
    let pitchAr = arabicPlayerName(pitchName.en);
    if (!pitchAr && pitchName.en && !/[\u0600-\u06FF]/.test(pitchName.en)) {
      const key = `player:${normName(pitchName.en)}`;
      const hit = playerNameCache.get(key);
      pitchAr = hit?.ar ?? null;
      if (!pitchAr && !hit) {
        pitchAr = await arabicNameFromWikipedia({ name: pitchName.en }).catch(() => null);
        playerNameCache.set(key, { at: Date.now(), ar: pitchAr });
        if (pitchAr) persistPlayerArabicNames();
      }
    }
    // The same gate the scorers list uses, applied to the card: a single-word Latin name
    // is a nickname, and a nickname lookup on "Zizo" lands on whichever Ahmed carries it.
    // An Arabic name that cannot be tied to this player is withheld, not printed.
    if (pitchAr && !nameArabicTrustworthy({ name: { ar: pitchAr, en: pitchName.en } })) pitchAr = null;
    out.player.name = withScript(pitchAr ? { ar: pitchAr, en: pitchName.en } : pitchName);
    const position = pick(raw, ['position', 'position_name', 'positionName', 'role'])
      ?? positionLabel(pick(raw, ['position_id', 'positionId']));
    if (position) out.player.position = localized(position);
    const nat = pick(raw, ['nationality', 'country', 'country_name', 'nation'])
      ?? nationalityLabel(pick(raw, ['country_code', 'countryCode', 'nationality_code']));
    if (nat) out.player.nationality = localized(nat);
    const birth = dateOrUndef(pick(raw, ['birth_date', 'date_of_birth', 'birthDate', 'dob']));
    if (birth) {
      out.player.birthDate = birth;
      const age = ageFrom(birth);
      if (age !== undefined) out.player.age = age;
    }
    const height = numOrUndef(pick(raw, ['height', 'height_cm', 'heightCm']));
    if (height !== undefined) out.player.height = height;
    const photo = pick(raw, ['image_url', 'photo_url', 'photoUrl', 'photo', 'image']);
    if (typeof photo === 'string' && photo) {
      // A vendor portrait: licensed to us through the vendor, so no
      // Commons-style credit, and the source field says so plainly.
      // A vendor portrait is licensed to us through the vendor: the app draws
      // it with no credit line. photoSource says which kind it is, because a
      // Commons portrait may not be drawn without its creator, page and licence.
      out.player.photo = {
        url: photo, photoSource: 'vendor', source: 'pitchapi', credit: null, creditRequired: false,
      };
    }
    const teamRaw = pick(raw, ['team', 'club', 'current_team']);
    if (teamRaw && typeof teamRaw === 'object') {
      out.team = {
        id: pick(teamRaw, ['id']) ?? null,
        name: localized(pick(teamRaw, ['name'])) ?? { ar: '', en: '' },
        crest: pick(teamRaw, ['image_url', 'crest', 'logo']) ?? null,
        leagueName: null,
      };
    }
    // The vendor's player record carries no club at all. The club we already know for
    // this player - from the match lines the Egyptian table is summed from - is the
    // honest answer, and it is already Arabic.
    if (!out.team) {
      const agg = await readEgyptAgg().catch(() => null);
      const known = agg?.totals?.[String(id)];
      if (known?.teamId) {
        const leagueBody = await teamLeagueBody('pa-egy').catch(() => null);
        const club = leagueBody?.teams?.[`pa-egy-${String(known.teamId).replace(/^pa-egy-/, '')}`] ?? null;
        if (club) {
          out.team = {
            id: club.id ?? null,
            name: club.name ?? { ar: '', en: '' },
            crest: club.crestUrl ?? null,
            leagueName: leagueBody?.leagues?.[0]?.name ?? null,
          };
        }
      }
    }
    // ... and when the aggregate has not counted him either, the line-up the app is
    // already drawing names his club, in Arabic, with no lookup.
    if (!out.team) {
      const club = clubFromCachedLineups(id);
      if (club) out.team = club;
    }
    // The career table, credited to the article it came from. It is attached only when
    // the article's own last row agrees with the club above - the identity gate lives
    // in wiki-career.mjs - so a career is never drawn against a different club.
    const careerClubEn = out.team?.name?.en ?? null;
    const careerEn = pitchName.en || out.player?.name?.en || null;
    const career = await careerPayload({ enName: careerEn, currentClubEn: careerClubEn }).catch(() => null);
    if (career?.career) out.career = career.career;
    else out.careerNote = careerNote(career?.reason);
    const statsRaw = pick(raw, ['stats', 'statistics', 'season_stats']);
    if (statsRaw && typeof statsRaw === 'object') {
      const map = {
        appearances: ['appearances', 'matches', 'games', 'apps'],
        goals: ['goals', 'goal'],
        assists: ['assists', 'assist'],
        minutes: ['minutes', 'minutes_played'],
        yellowCards: ['yellow_cards', 'yellowCards', 'yellow'],
        redCards: ['red_cards', 'redCards', 'red'],
      };
      for (const [key, names] of Object.entries(map)) {
        const v = numOrUndef(pick(statsRaw, names));
        if (v !== undefined) out.stats[key] = v;
      }
    }
    const recentRaw = pick(raw, ['matches', 'recent', 'recent_matches', 'fixtures']);
    if (Array.isArray(recentRaw)) {
      out.recent = recentRaw.slice(0, 10).map((m) => ({
        matchId: pick(m, ['id', 'match_id']) ?? null,
        date: dateOrUndef(pick(m, ['date', 'kickoff', 'time_utc'])) ?? null,
        opponent: m?.opponent ? { name: localized(pick(m.opponent, ['name'])) ?? null, crest: pick(m.opponent, ['image_url', 'crest']) ?? null } : null,
        homeAway: pick(m, ['home_away', 'homeAway', 'venue']) ?? null,
        score: pick(m, ['score', 'result']) ?? null,
        goals: numOrUndef(pick(m, ['goals'])) ?? null,
        minutes: numOrUndef(pick(m, ['minutes'])) ?? null,
      }));
    }
  } else if (/^[a-z0-9]+-p?\d+$/.test(id) && KEY) {
    // The scorers list and the club card send football-data person ids as
    // <league>-p<person id>; the "p" is the app's own marker, not part of the id.
    const leagueKey = id.slice(0, id.lastIndexOf('-'));
    const personId = id.slice(id.lastIndexOf('-') + 1).replace(/^p/, '');
    let raw = null;
    try {
      raw = await fetchPerson(personId, { key: KEY, gate: fdGate, scope: CODES[leagueKey] ? leagueKey : null });
    } catch (e) {
      const message = String(e?.message ?? e);
      if (debug) out.fetchError = message;
      // A player the source does not have is a 404, not a temporary failure: the
      // app has an honest sentence for "not in the feed", and it is unreachable
      // while a missing player arrives as "try again shortly".
      if (/\b404\b/.test(message)) return null;
      if (!/\b429\b|timed out|fetch failed/i.test(message)) throw e;
    }
    if (debug) out.fetchReturned = raw === null ? 'null' : raw === undefined ? 'undefined' : typeof raw;
    if (!raw) {
      out.partial = true;
      out.message = L('بيانات اللاعب مش جاهزة دلوقتي، جرّب تاني بعد لحظات', 'The player’s details are not ready just now, try again in a moment');
    } else {
      if (debug) out.shape = Object.keys(raw);
      const fdName = localized(pick(raw, ['name'])) ?? { ar: '', en: '' };
      const fdAr = arabicPlayerName(fdName.en);
      out.player.name = fdAr ? { ar: fdAr, en: fdName.en } : fdName;
      const positionRaw = pick(raw, ['position', 'role']);
      const position = positionFromText(positionRaw) ?? (positionRaw ? localized(positionRaw) : undefined);
      if (position) out.player.position = position;
      const natRaw = pick(raw, ['nationality']);
      const nat = nationalityFromName(natRaw) ?? (natRaw ? localized(natRaw) : undefined);
      if (nat) out.player.nationality = nat;
      const birth = dateOrUndef(pick(raw, ['dateOfBirth', 'birthDate']));
      if (birth) {
        out.player.birthDate = birth;
        const age = ageFrom(birth);
        if (age !== undefined) out.player.age = age;
      }
      const shirt = numOrUndef(pick(raw, ['shirtNumber']));
      if (shirt !== undefined) out.player.shirtNumber = shirt;

      // The player's own match log: one call, free on our plan, and the only
      // route the vendor gives us to anything per player. The season totals
      // (aggregations) come back as a sentence - "As this a CPU intensive
      // operation, this is only available for paid subscriptions" - so they are
      // not available to us and are not faked. The log itself is: sixteen
      // matches this season for this player, and each row carries the date, the
      // competition and both clubs, which is enough to draw his recent matches
      // truthfully. What it does NOT carry is his goals, assists or minutes, so
      // those stay absent rather than invented.
      try {
        const log = await fetchPersonMatches(personId, { key: KEY, gate: fdGate, scope: CODES[leagueKey] ? leagueKey : null });
        const rows = Array.isArray(log?.matches) ? log.matches : [];
        if (debug) {
          out.statsRawKeys = Object.keys(log ?? {});
          out.statsRawAggregations = log?.aggregations ?? null;
          out.statsMatchCount = rows.length;
          out.statsFirstMatchKeys = rows[0] ? Object.keys(rows[0]) : null;
        }
        const agg = log?.aggregations && typeof log.aggregations === 'object' ? log.aggregations : null;
        const num = (v) => (typeof v === 'number' ? v : Number.isFinite(Number(v)) ? Number(v) : undefined);
        if (agg) {
          const map = { matchesOnPitch: 'appearances', startingXI: 'starts', minutesPlayed: 'minutes', goals: 'goals', assists: 'assists', yellowCards: 'yellowCards', redCards: 'redCards' };
          for (const [from, to] of Object.entries(map)) {
            const v = num(agg[from]);
            if (v !== undefined) out.stats[to] = v;
          }
        }
        if (rows.length) {
          // The count is what the log holds: matches this player appears in,
          // across the competitions he played. Named as such, not as minutes.
          out.stats.matchesInLog = rows.length;
          out.stats.competitions = [...new Set(rows.map((m) => m?.competition?.name).filter(Boolean))].slice(0, 4).join(', ') || null;
          // Which side he was on. The id is compared without its league prefix
          // when both sides have one, and the club name is the fallback, because
          // the two resources do not always carry the id in the same form.
          // The club as the person resource names it. out.team is not set yet at
          // this point in the branch, and the person's own currentTeam is the
          // same value the team block will use - except when it is his national
          // side, which is not a club and matches nothing here.
          const clubRaw = pick(raw, ['currentTeam']);
          const clubRawName = String(clubRaw?.name ?? '');
          const natName = String(pick(raw, ['nationality']) ?? '');
          const clubIsNational = Boolean(clubRawName && natName && normName(clubRawName).startsWith(normName(natName)));
          let clubId = clubIsNational ? '' : String(clubRaw?.id ?? '').replace(/^[a-z0-9]+-/, '');
          const clubName = clubIsNational ? '' : normName(clubRawName);
          // A national side in currentTeam leaves no club to compare against, so the
          // scorer list answers instead and the recent rows still get their opponent
          // and their home/away side.
          if (!clubId) {
            const fromList = await clubFromScorers(leagueKey, id);
            if (fromList?.id) clubId = String(fromList.id).replace(/^[a-z0-9]+-/, '');
          }
          const sideOf = (m) => {
            const h = m?.homeTeam ?? {};
            const a = m?.awayTeam ?? {};
            if (clubId && String(h.id ?? '') === clubId) return 'home';
            if (clubId && String(a.id ?? '') === clubId) return 'away';
            if (clubName && normName(h.name ?? '') === clubName) return 'home';
            if (clubName && normName(a.name ?? '') === clubName) return 'away';
            return null;
          };
          if (debug) out.statsClub = { id: clubRaw?.id ?? null, clubId, clubName, national: clubIsNational };
          out.recent = rows
            .slice()
            .sort((a, b) => String(b?.utcDate ?? '').localeCompare(String(a?.utcDate ?? '')))
            .slice(0, 10)
            .map((m) => {
              const isHome = sideOf(m);
              const opponent = isHome === null ? null : (isHome === 'home' ? m?.awayTeam : m?.homeTeam);
              return {
                matchId: `${leagueKey}-${m?.id}`,
                date: m?.utcDate ?? null,
                competition: m?.competition?.name ?? null,
                // The app league id beside the English name: four competitions are
                // called "Premier League", so the client must not resolve one by
                // name. Null when the row's code is not one we serve.
                competitionId: leagueKeyOfCode(m?.competition?.code) ?? null,
                matchday: m?.matchday ?? null,
                opponent: opponent ? { name: L(AR_CLUBS[normName(opponent?.name)] ?? opponent?.name, opponent?.name), crest: null } : null,
                homeAway: isHome,
                score: m?.score?.fullTime ? { home: m.score.fullTime.home ?? null, away: m.score.fullTime.away ?? null } : null,
                goals: null,
                minutes: null,
              };
            });
        }
      } catch (e) {
        // 403 is the plan, 429 is the minute: neither empties the card.
        out.statsUnavailable = /\b403\b/.test(String(e?.message ?? e)) ? 'plan' : 'temporarily';
        if (debug) out.statsError = String(e?.message ?? e);
      }

      // The club this player is drawn under, read before the face lookup that uses
      // it: the declarations used to sit below it, so every lookup threw and the
      // card drew initials while the scorer list beside it had the photo.
      const teamRaw = pick(raw, ['currentTeam']);
      const clubEnForPhoto = String(pick(teamRaw ?? {}, ['name']) ?? '');
      const vendorTeamForPhoto = pick(teamRaw ?? {}, ['id']);
      // A face, from the same Commons lookup the scorers list already uses.
      // Every football-data card drew initials while the list two screens back
      // had the face, which reads as the card being broken rather than as a
      // player we could not find. A file we cannot credit is not shown.
      try {
        const photo = await findScorerPhoto({
          name: out.player.name?.en ?? '',
          club: clubEnForPhoto,
          vendorTeamId: vendorTeamForPhoto !== undefined ? String(vendorTeamForPhoto) : null,
          goalKey: GOAL_KEY,
          cache: scorerPhotoCache,
        });
        if (photo) {
          const credits = await fetchCredits([photo]);
          const credit = credits.get(photo.file) ?? null;
          if (creditComplete(credit)) {
            out.player.photo = {
              ...photo,
              photoSource: 'commons',
              credit: {
                ...credit,
                resized: /\/thumb\//.test(String(photo.url ?? '')),
                cropped: false,
              },
            };
          } else {
            out.player.photoMissing = 'credit';
          }
        }
      } catch { /* a card without a face is still a card */ }
      if (teamRaw && typeof teamRaw === 'object') {
        const teamVendorId = pick(teamRaw, ['id']);
        const clubEn = pick(teamRaw, ['name']) ?? '';
        // football-data's currentTeam for a big-five player is sometimes his
        // NATIONAL side, which put Norway's name and flag on Haaland's card
        // where a club belongs. A national team is never the answer here: the
        // card shows a club or nothing, and the app draws no club row rather
        // than a wrong one.
        const teamType = String(pick(teamRaw, ['type']) ?? '').toUpperCase();
        const natName = String(pick(raw, ['nationality']) ?? '');
        const looksNational = teamType === 'NATIONAL'
          || Boolean(clubEn && natName && normName(clubEn).startsWith(normName(natName)));
        if (looksNational) {
          out.team = null;
          out.teamOmitted = 'national';
          // The feed gave his national side where a club belongs. His club is in
          // our own scorers list for the competition - the same list the app draws
          // two screens back - so the card is not left without one.
          const fromList = await clubFromScorers(leagueKey, id);
          if (fromList) {
            out.team = fromList;
            out.teamFrom = 'scorers';
          }
        } else {
          out.team = {
            id: teamVendorId !== undefined ? `${leagueKey}-${teamVendorId}` : null,
            // The club's Arabic wherever we already know it: a card reading
            // "Chelsea FC" beside an Arabic player name looks half-translated.
            name: L(AR_CLUBS[normName(clubEn)] ?? clubEn, clubEn),
            crest: pick(teamRaw, ['crest']) ?? null,
            leagueName: NAMES[leagueKey] ?? null,
          };
        }
      }
    }
  } else {
    // An id space this endpoint cannot answer yet: the caller gets the identity
    // it sent back with partial set, not a 404 that looks like a missing player.
    out.partial = true;
    out.message = L(
      'بيانات اللاعب ده لسه مش متاحة، جرّب تاني بعدين',
      'This player’s details are not available yet',
    );
    out.idSpace = id.split('-')[0];
  }

  if (!out.partial && (!out.player.name || !out.player.name.en)) {
    out.partial = true;
    out.message = L('بيانات اللاعب مش مكتملة دلوقتي', 'The player’s details are incomplete just now');
  }
  out.updatedAt = new Date().toISOString();
  return out;
}

/**
 * The player endpoint's own floor, on top of the shared gate.
 *
 * Tapping through a squad is a burst of opens, and each open is a person fetch.
 * The vendor allows ten calls a minute for the whole account, so the endpoint
 * gets its own small window: past it, a card is answered from what we hold, or
 * with the partial message, and no call is made. Six a minute leaves the day and
 * the league tabs their share.
 */
const PLAYER_CALLS_PER_MIN = 6;
const playerCalls = [];
function playerBudget() {
  const t = Date.now();
  while (playerCalls.length && t - playerCalls[0] > 60_000) playerCalls.shift();
  if (playerCalls.length >= PLAYER_CALLS_PER_MIN) return false;
  playerCalls.push(t);
  return true;
}
/** A partial card is kept this long, so a burst cannot spend a call per tap. */
const PLAYER_PARTIAL_MS = 25_000;
const playerPartial = new Map();
/** The last full card for an id, so a refusal serves it stale instead of nothing. */
const playerLastGood = new Map();

async function playerCard({ playerId, leagueId, debug = false }) {
  const key = `${leagueId}|${playerId}|${debug ? 'd' : ''}`;
  const now = Date.now();
  const held = playerPartial.get(key);
  if (held && now - held.at < PLAYER_PARTIAL_MS) return held.card;
  const cached = playerCache._state?.get(key);
  if (cached && now - cached.at < 6 * 60 * 60_000) return { ...cached.body, cached: true, stale: false };
  if (!playerBudget()) {
    // The endpoint has spent its minute. What we hold answers; otherwise the
    // caller is told to come back rather than the vendor being asked again.
    const lastGood = playerLastGood.get(key);
    if (lastGood) return { ...lastGood, cached: true, stale: true };
    const card = {
      player: { id: String(playerId) }, team: null, stats: {}, recent: [], partial: true,
      message: L('بيانات اللاعب مش جاهزة دلوقتي، جرّب تاني بعد لحظات', 'The player’s details are not ready just now, try again in a moment'),
      updatedAt: new Date().toISOString(), cached: false, stale: false,
    };
    playerPartial.set(key, { at: now, card });
    return card;
  }
  const card = await buildPlayerCard({ playerId, leagueId, debug });
  if (!card) return null;
  if (card.partial) {
    // A refusal serves the last full card for this id, marked stale: a card that
    // was right a minute ago is better than an empty one that says "not ready".
    const lastGood = playerLastGood.get(key);
    if (lastGood) {
      playerPartial.set(key, { at: now, card });
      return { ...lastGood, cached: true, stale: true };
    }
    playerPartial.set(key, { at: now, card });
    return card;
  }
  playerLastGood.set(key, card);
  playerCache._state?.set(key, { at: now, body: card });
  playerPartial.delete(key);
  return card;
}

/* ------------------------------------------------------------------ *
 * The club card.
 *
 * One request answers everything the app draws for a club: who it is, where it
 * sits, what it plays next, its last five and its scorers. Everything is taken
 * from the competition body the other routes already build, so the card and the
 * league tab cannot disagree, and nothing new is fetched from a vendor beyond
 * what that body needs.
 * ------------------------------------------------------------------ */

const teamCache = createStandingsCache({ ttlMs: 60_000 });

/** The competition body a club card is built from, whichever source serves it. */
async function teamLeagueBody(leagueId) {
  const id = String(leagueId ?? '').trim();
  if (!id) return null;
  const cup = cupOf({ id, provider: '', vendorId: id });
  if (cup && (cup.provider === 'espn' || cup.provider === 'koorayoum')) return await cupLeagueBody(cup);
  if (CODES[id]) {
    const def = {
      key: id, id, season: '2026/2027',
      name: NAMES[id] ?? L('', id), country: COUNTRIES[id] ?? L('', ''),
      short: (NAMES[id]?.en ?? id).replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'LG',
      color: '#121722', colorAlt: '#B7FF3C',
    };
    return await withLeagueStandings(await footballLeagueBody(id, def), { id, provider: 'football-data', vendorId: id });
  }
  // A vendor-shaped league id ("pa-l_4WFCIZ") names the same competition as our own
  // key ("pl"), and the club ids in a card asked that way are the vendor's. The
  // PitchAPI body is the one that carries those ids, so it is the one to build -
  // with the competition's real name, not the id as a title.
  const vendorBare = /^pa-(l_[A-Za-z0-9]+)$/.exec(id)?.[1] ?? null;
  if (vendorBare) {
    const appKey = Object.entries(PITCH_SEASON_IDS).find(([, v]) => v === vendorBare)?.[0] ?? null;
    const name = (appKey && NAMES[appKey]) ? NAMES[appKey] : L('', id);
    const def = {
      key: appKey ?? id, id, season: '2026/2027',
      name, country: (appKey && COUNTRIES[appKey]) ? COUNTRIES[appKey] : L('', ''),
      short: (name?.en ?? 'LG').replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'LG',
      color: '#121722', colorAlt: '#B7FF3C',
    };
    const body = await leagueBody('pitchapi', vendorBare, def);
    return await withLeagueStandings(body, { id, provider: 'pitchapi', vendorId: vendorBare });
  }

  const target = FEED_TARGETS[id]
    ?? Object.values(FEED_TARGETS).find((t) => t.vendorId === id || `pa-${t.vendorId}` === id);
  if (target) {
    const def = {
      key: target.key, id: target.vendorId, season: '2026/2027',
      name: target.name, country: target.country,
      short: (target.name?.en ?? target.key).replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'LG',
      color: '#121722', colorAlt: '#B7FF3C',
    };
    const body = await leagueBody(target.provider, target.vendorId, def);
    return await withLeagueStandings(body, { id, provider: target.provider, vendorId: target.vendorId });
  }
  return null;
}

/**
 * A club's last five, for the big five.
 *
 * The day dataset only holds three days back and seven forward, so a Premier
 * League card could show one past match while an Egyptian card showed five.
 * football-data answers a club's finished matches directly, and a card is read
 * rarely enough that one call per club per six hours is affordable - but it must
 * never make the reader wait, so a cold call that has not answered in 2.5s
 * leaves the card partial instead.
 */
const teamRecentCache = createStandingsCache({ ttlMs: 6 * 60 * 60_000 });
const TEAM_RECENT_WAIT_MS = 2500;

const leagueKeyOfCode = (code) => {
  const wanted = String(code ?? '').toUpperCase();
  return Object.entries(CODES).find(([, c]) => c === wanted)?.[0] ?? null;
};

async function teamRecentMatches({ teamId, leagueId }) {
  const prefix = `${leagueId}-`;
  const id = String(teamId);
  const vendorId = id.startsWith(prefix) ? id.slice(prefix.length) : '';
  if (!/^\d+$/.test(vendorId)) return { rows: [], partial: false };
  if (!KEY) return { rows: [], partial: true };
  const key = `${leagueId}|${vendorId}`;
  const run = teamRecentCache.get(key, async () => {
    const raw = await fetchTeamMatches(vendorId, { key: KEY, gate: fdGate, scope: leagueId });
    const rows = raw
      // Only the competitions we label correctly: a cup tie read here would be
      // drawn with its league's name over it, which is worse than not listing it.
      .filter((m) => !m?.competition?.code || leagueKeyOfCode(m.competition.code))
      .map((m) => {
        const league = leagueKeyOfCode(m?.competition?.code) ?? leagueId;
        try {
          return fdMatchRow(m, league);
        } catch {
          return null;
        }
      })
      .filter((r) => r && r.status === 'finished')
      .sort((a, b) => Date.parse(b.kickoff ?? 0) - Date.parse(a.kickoff ?? 0))
      .slice(0, 5);
    return { rows };
  });
  const raced = await Promise.race([run, sleep(TEAM_RECENT_WAIT_MS).then(() => null)]);
  if (!raced) return { rows: [], partial: true };
  return { rows: Array.isArray(raced.rows) ? raced.rows : [], partial: false };
}

const teamOf = (teams, teamId) => teams?.[teamId]
  ?? Object.values(teams ?? {}).find((t) => String(t?.id) === String(teamId))
  ?? null;

/** Just the identity of a club, for the answer a failed card falls back to. */
async function teamIdentity(teamId, leagueId) {
  try {
    const body = await teamLeagueBody(leagueId);
    const team = teamOf(body?.teams, teamId);
    if (!team) return null;
    const league = body?.leagues?.[0] ?? null;
    return {
      id: team.id,
      name: team.name,
      crest: team.crestUrl ?? null,
      leagueId,
      leagueName: league?.name ?? L('', ''),
      country: league?.country ?? L('', ''),
    };
  } catch {
    return null;
  }
}

/** W/D/L from finished matches, for a club whose table has no form string. */
function formFromMatches(matches, ids) {
  return matches.slice(0, 5).reverse().map((m) => {
    const home = ids.has(String(m.homeId));
    const us = home ? m.homeScore : m.awayScore;
    const them = home ? m.awayScore : m.homeScore;
    if (us === null || us === undefined || them === null || them === undefined) return null;
    return us > them ? 'W' : us < them ? 'L' : 'D';
  }).filter(Boolean);
}

/**
 * A club's next fixtures from the season list, when the window has none.
 *
 * The football-data dataset asks for three days back and seven forward, so a
 * competition whose next round is in January shows no upcoming match at all and a
 * club card reads as empty. PitchAPI holds the whole season for these
 * competitions - 380 fixtures for the Premier League - and the app already fetches
 * it by vendor id, so the club's next games are a read of a list we hold, not a
 * call per club. Clubs are matched on their name, the same way the two ids of one
 * club are already matched inside a league body.
 */
const PITCH_SEASON_IDS = { ...PITCH_COMPETITIONS, cl: 'l_0bfbkO' };

/** The PitchAPI competition for a league id, whether it is ours or a vendor id. */
function pitchVendorFor(leagueId) {
  const id = String(leagueId ?? '');
  if (PITCH_SEASON_IDS[id]) return PITCH_SEASON_IDS[id];
  const bare = /^pa-(l_[A-Za-z0-9]+)$/.exec(id);
  return bare ? bare[1] : null;
}

async function pitchSeasonUpcoming({ leagueId, team }) {
  const vendorId = pitchVendorFor(leagueId);
  if (!vendorId || !PITCH_KEY) return [];
  try {
    const body = await leagueBody('pitchapi', vendorId, {
      id: leagueId, name: L('', ''), country: L('', ''),
    });
    // The same club is spelled differently by the two sources - "AFC Bournemouth"
    // here, "Bournemouth" there - so a name matches when every word of the shorter
    // one is in the longer, with at least one word of four letters or more so a
    // single short word cannot match half a league.
    const want = nameTokens(team?.name?.en ?? '');
    if (!want.length) return [];
    const sameClub = (other) => {
      const have = nameTokens(other);
      if (!have.length) return false;
      const [short, long] = want.length <= have.length ? [want, have] : [have, want];
      return short.every((w) => long.includes(w)) && short.some((w) => w.length >= 4);
    };
    const ids = new Set();
    for (const [tid, t] of Object.entries(body?.teams ?? {})) {
      if (sameClub(t?.name?.en ?? '')) ids.add(String(tid));
    }
    if (!ids.size) return [];
    const now = Date.now();
    return (body.matches ?? [])
      .filter((m) => (ids.has(String(m.homeId)) || ids.has(String(m.awayId)))
        && m.status !== 'finished'
        && Date.parse(m.kickoff ?? 0) >= now - 3 * 3600_000)
      .sort((a, b) => Date.parse(a.kickoff ?? 0) - Date.parse(b.kickoff ?? 0));
  } catch {
    return [];
  }
}

/**
 * A club whose id carries a different prefix than the body's.
 *
 * The same club is "pl-1044" in the dataset and "pa-l_4WFCIZ-t_...1044" in a body
 * built for the vendor id, and a card asked for by either shape has to find it. The
 * last segment of the id is what the two shapes share, and a single match is
 * required: two clubs ending the same way is an ambiguity, not a hit.
 */
function teamByIdTail(teams, teamId) {
  const want = String(teamId ?? '');
  const tail = want.includes('-') ? want.slice(want.lastIndexOf('-') + 1) : want;
  if (!tail) return null;
  const hits = Object.entries(teams ?? {}).filter(([k]) => k === want || k.endsWith(`-${tail}`));
  return hits.length === 1 ? hits[0][1] : null;
}

/**
 * A club's own record from football-data: founded, ground, colours, the
 * competitions it is entered in this season, the coach and the squad.
 *
 * Cached for six hours per club - a founded year does not change - and raced
 * against a short wait so a cold card never holds the reader.
 */
const teamProfileCache = createStandingsCache({ ttlMs: 6 * 60 * 60_000 });
const TEAM_PROFILE_WAIT_MS = 2_500;

/** football-data positions -> the app's Arabic labels. */
const POSITION_AR = {
  Goalkeeper: L('حارس مرمى', 'Goalkeeper'),
  Defence: L('مدافع', 'Defence'),
  Midfield: L('وسط', 'Midfield'),
  Offence: L('مهاجم', 'Offence'),
};

/**
 * The club's own facts - founded, ground, capacity, nicknames - for every club,
 * not only the big five: these come from the club's article, not from a feed, so an
 * Egyptian or Saudi card gets them too.
 */
async function clubFacts({ name, nameAr = '', countryAr = '' }) {
  const latin = String(name ?? '').trim();
  if (!latin) return null;
  const run = teamProfileCache.get(`wiki|${normName(latin)}|${countryAr}|${nameAr}`, async () => {
    const en = await clubInfobox({ name: latin, countryAr }).catch(() => null);
    // An English article is not always there - six of Egypt's twenty clubs have none -
    // and the Arabic article is where those clubs' year, ground and capacity live. It
    // is only asked for when the English one left something out, so the common case
    // costs nothing.
    const missing = !en || !en.founded || !en.ground || !en.capacity;
    if (!missing) return en;
    const ar = await clubInfoboxAr({ nameAr }).catch(() => null);
    if (!ar) return en;
    if (!en) return ar;
    return {
      ...en,
      founded: en.founded ?? ar.founded ?? null,
      ground: en.ground ?? ar.ground ?? null,
      capacity: en.capacity ?? ar.capacity ?? null,
      nicknames: en.nicknames?.length ? en.nicknames : (ar.nicknames ?? []),
      sourceAr: ar.source,
    };
  });
  const raced = await Promise.race([run, sleep(TEAM_PROFILE_WAIT_MS).then(() => null)]);
  return raced ?? null;
}

async function teamProfile({ teamId, leagueId, team = null, teams = null }) {
  if (!CODES[leagueId] || !KEY) return null;
  const prefix = `${leagueId}-`;
  const id = String(teamId);
  let vendorId = id.startsWith(prefix) ? id.slice(prefix.length) : '';
  // The same club arrives as a football-data id ("pl-402") or a vendor id
  // ("pa-l_0ErfuF-t_0HBI4G"), and football-data only knows its own numbering. The
  // club's name is the one thing both rows agree on, so a card asked for by the
  // vendor shape finds the football-data row by name.
  if (!/^\d+$/.test(vendorId)) {
    const wanted = normName(team?.name?.en ?? '');
    const match = Object.entries(teams ?? {}).find(([tid, t]) => wanted
      && String(tid).startsWith(prefix) && /^\d+$/.test(String(tid).slice(prefix.length))
      && normName(t?.name?.en ?? '') === wanted);
    vendorId = match ? String(match[0]).slice(prefix.length) : '';
  }
  if (!/^\d+$/.test(vendorId)) return null;
  const run = teamProfileCache.get(`${leagueId}|${vendorId}`, async () => {
    const raw = await fetchTeamProfile(vendorId, { key: KEY, gate: fdGate, scope: leagueId });
    const squad = Array.isArray(raw?.squad)
      ? raw.squad.map((p) => ({
        id: p?.id ?? null,
        name: L(p?.name ?? '', p?.name ?? ''),
        position: POSITION_AR[p?.position] ?? (p?.position ? L(p.position, p.position) : null),
        shirtNumber: p?.shirtNumber ?? null,
        nationality: p?.nationality ?? null,
        dateOfBirth: p?.dateOfBirth ?? null,
      }))
      : [];
    return {
      founded: raw?.founded ?? null,
      // football-data's venue field is stale - Brentford's said "Griffin Park", the
      // ground they left in 2020 - so the ground comes from the club's own article
      // and this field is not published at all.
      address: raw?.address ?? null,
      clubColors: raw?.clubColors ?? null,
      website: raw?.website ?? null,
      coach: raw?.coach?.name ? L(raw.coach.name, raw.coach.name) : null,
      competitions: (raw?.runningCompetitions ?? []).map((c) => ({
        id: c?.id ?? null,
        code: c?.code ?? null,
        // football-data names a competition in English; the app draws it in Arabic.
        name: L(leagueNameAr(c?.name ?? '', raw?.area?.name ?? '') ?? (c?.name ?? ''), c?.name ?? ''),
        type: c?.type ?? null,
      })),
      squad,
    };
  });
  const raced = await Promise.race([run, sleep(TEAM_PROFILE_WAIT_MS).then(() => null)]);
  return raced ?? null;
}

/**
 * Do two club names from different feeds mean the same club?
 *
 * The Egyptian cup is read from an Arabic source, which gives the club as "الزمالك"
 * where the league gives "Zamalek SC" - and either side may carry a leading "نادي"
 * or "Club". Comparing the normalised names after that prefix is dropped is what
 * joins the two rows; nothing else about the club is inferred from the name.
 */
function sameClubName(a, b) {
  const clean = (v) => normName(String(v ?? ''))
    .replace(/^(nady|club|fc)\s+/, '')
    .replace(/^(نادي|نادى)\s+/, '')
    .trim();
  const left = clean(a);
  const right = clean(b);
  return Boolean(left) && left === right;
}

async function buildTeamCard({ teamId, leagueId }) {
  const body = await teamLeagueBody(leagueId);
  const team = teamOf(body?.teams, teamId) ?? teamByIdTail(body?.teams, teamId);
  if (!team) return null;
  const league = body?.leagues?.[0] ?? null;
  // One club can hold two ids in the same body: the Egyptian and Saudi feeds
  // carry a GOAL id for the club and a PitchAPI id for the same club in its
  // fixtures, so a card asked for by either id has to find the other. The name
  // is the only thing the two rows agree on.
  const nameKey = normName(team?.name?.en ?? '');
  // The two ids do not always agree on the English spelling - الاتحاد السكندري is
  // "Al Ittihad" in one feed and something else in the other - so the Arabic name,
  // which both feeds carry for an Egyptian club, is what ties them together. Without
  // it the club's table row stayed invisible and the card showed no position.
  const nameArKey = normName(team?.name?.ar ?? '');
  const ids = new Set([String(teamId)]);
  for (const [tid, t] of Object.entries(body?.teams ?? {})) {
    const sameEn = nameKey && normName(t?.name?.en ?? '') === nameKey;
    const sameAr = nameArKey && normName(t?.name?.ar ?? '') === nameArKey;
    if (sameEn || sameAr) ids.add(String(tid));
  }
  const matches = (body.matches ?? []).filter((m) => ids.has(String(m.homeId)) || ids.has(String(m.awayId)));
  const now = Date.now();
  const byKick = (a, b) => Date.parse(a.kickoff ?? 0) - Date.parse(b.kickoff ?? 0);
  let upcoming = matches
    .filter((m) => m.status !== 'finished' && Date.parse(m.kickoff ?? 0) >= now - 3 * 3600_000)
    .sort(byKick);
  let next = upcoming[0] ?? null;
  // Nothing inside the ten-day window: the season list answers instead. This is
  // the difference between a club card that says "not ready" all through a winter
  // break and one that shows the fixture it actually plays next.
  if (!next) {
    const seasonUpcoming = await pitchSeasonUpcoming({ leagueId, team });
    if (seasonUpcoming.length) {
      upcoming = seasonUpcoming;
      next = seasonUpcoming[0];
    }
  }
  let finished = matches.filter((m) => m.status === 'finished').sort((a, b) => byKick(b, a));
  const [profile, facts] = await Promise.all([
    teamProfile({ teamId: team.id ?? teamId, leagueId, team, teams: body?.teams }),
    clubFacts({ name: team?.name?.en ?? '', nameAr: team?.name?.ar ?? '', countryAr: league?.country?.ar ?? '' }),
  ]);
  // The big five's own dataset is a ten-day window, so a club there can have one
  // past match in hand. The club's own history fills it, six hours at a time.
  let partial = false;
  if (CODES[leagueId] && finished.length < 5) {
    const more = await teamRecentMatches({ teamId, leagueId });
    if (more.rows.length > finished.length) finished = more.rows;
    partial = more.partial && finished.length < 5;
  }

  const tableOf = (key) => {
    const all = body?.standings ?? {};
    const rows = all[key] ?? all[league?.id] ?? [];
    return Array.isArray(rows) ? rows : [];
  };
  const rows = tableOf(leagueId);
  const idx = rows.findIndex((r) => ids.has(String(r?.teamId)));
  const row = idx >= 0 ? rows[idx] : null;
  // The table row carries the whole record; the card used to hand the app only the
  // rank, the games and the points, so a club page that draws won-drawn-lost or the
  // goal difference had nothing to put there. Every number here is the row's own,
  // and a row that does not carry one does not get one invented.
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  const standing = row
    ? {
      rank: row.position ?? idx + 1,
      played: row.played ?? 0,
      ...(n(row.won) !== null ? { won: n(row.won) } : {}),
      ...(n(row.drawn) !== null ? { drawn: n(row.drawn) } : {}),
      ...(n(row.lost) !== null ? { lost: n(row.lost) } : {}),
      ...(n(row.gf) !== null ? { goalsFor: n(row.gf) } : {}),
      ...(n(row.ga) !== null ? { goalsAgainst: n(row.ga) } : {}),
      ...(n(row.gf) !== null && n(row.ga) !== null ? { goalDifference: n(row.gf) - n(row.ga) } : {}),
      points: row.points ?? 0,
      form: (Array.isArray(row.form) && row.form.length ? row.form : formFromMatches(finished, ids)).slice(-5),
    }
    : null;

  // A fixture in the body carries only the two ids, so the card's next match read
  // as "5:00 PM - Brentford -" with no opponent and no ground. The names and crests
  // are in the same body under the ids; the ground is the home club's own stadium,
  // which is where a league fixture is played. A cup tie at a neutral ground keeps
  // the empty venue rather than claiming the wrong one.
  const matchTeam = (tid) => {
    const t = teamOf(body?.teams, tid) ?? teamByIdTail(body?.teams, tid);
    return t
      ? { id: t.id ?? String(tid ?? ''), name: t.name ?? L('', ''), crest: t.crestUrl ?? null }
      : { id: String(tid ?? ''), name: L('', ''), crest: null };
  };
  const filled = (label) => (label && ((label.ar ?? '') !== '' || (label.en ?? '') !== '') ? label : null);
  // A body built for a vendor id can carry an unnamed competition ("Saudi Pro
  // League" arrived with an empty name), and the card then showed a fixture with
  // no competition at all. The feed's own table knows what that id is called.
  // The two sides are filled separately: a competition can arrive named in English
  // and blank in Arabic, and taking the object whole left the Arabic field empty
  // even though the feed's own table has the Arabic name for that id.
  const targetName = filled(Object.values(FEED_TARGETS).find((t) => t.vendorId === String(leagueId ?? '').replace(/^(pa|go)-/, '')
    || t.vendorId === leagueId || t.key === leagueId)?.name);
  const competitionName = L(
    filled(league?.name)?.ar || targetName?.ar || '',
    filled(league?.name)?.en || targetName?.en || '',
  );
  // The same enrichment, against whichever body the fixture came from: a cup tie's
  // clubs live in the cup's own team map, not in the league's.
  const sidesFrom = (teamsMap, m, competition) => {
    if (!m) return m;
    const of = (tid) => {
      const t = teamOf(teamsMap, tid) ?? teamByIdTail(teamsMap, tid);
      return t
        ? { id: t.id ?? String(tid ?? ''), name: t.name ?? L('', ''), crest: t.crestUrl ?? null }
        : { id: String(tid ?? ''), name: L('', ''), crest: null };
    };
    const homeTeam = teamOf(teamsMap, m.homeId) ?? teamByIdTail(teamsMap, m.homeId);
    return {
      ...m,
      home: of(m.homeId),
      away: of(m.awayId),
      venue: filled(m.venue) ?? filled(homeTeam?.stadium) ?? m.venue,
      competition,
    };
  };
  const withSides = (m) => sidesFrom(body?.teams, m, { id: leagueId, name: competitionName });

  const scorersOf = (key) => {
    const all = body?.scorers ?? {};
    const list = all[key] ?? all[league?.id] ?? [];
    return Array.isArray(list) ? list : [];
  };
  const topScorers = scorersOf(leagueId)
    .filter((r) => ids.has(String(r?.teamId)))
    .sort((a, b) => (b.goals ?? 0) - (a.goals ?? 0))
    .slice(0, 5)
    .map((r) => ({ playerId: r.playerId ?? null, name: r.name ?? L('', ''), goals: r.goals ?? 0 }));

  // A club plays in more than its league, and the card only knew the league's own
  // window: Zamalek's Egypt Cup tie was invisible. The cups that share this
  // competition's country are read too, and the club's fixtures there join the same
  // lists, so the cup tie is the next match when it is the next match.
  const crossMatches = [];
  const competitions = [{
    id: leagueId,
    name: competitionName,
    type: body?.cup ? 'cup' : 'league',
    position: standing?.rank ?? null,
  }];
  // The competition's country can arrive empty (Egypt's league body carries none),
  // and gating the cup lookup on it is what dropped the cup from the card: the feed
  // knows what the competition is, so the country is taken from there when the body
  // does not state one.
  const bareLeague = String(leagueId ?? '').replace(/^(pa-|go-)/, '');
  const target = Object.values(FEED_TARGETS).find((t) => t.vendorId === bareLeague
    || t.vendorId === leagueId || t.key === bareLeague || t.key === leagueId);
  const countryAr = String(league?.country?.ar || target?.country?.ar || '');
  const cardErrors = [];
  if (!body?.cup && countryAr) {
    for (const cup of CUPS) {
      if (!cup?.id || cup.id === leagueId || cup.provider === 'none') continue;
      if (String(cup?.country?.ar ?? '') !== countryAr) continue;
      let cupBody = null;
      try { cupBody = await teamLeagueBody(cup.id); } catch (e) {
        cupBody = null;
        // A competition that disappears from the card has to say why: silence here
        // read as a client bug for two rounds.
        cardErrors.push({ id: cup.id, error: String(e?.message ?? e) });
      }
      if (!cupBody) continue;
      const cupIds = new Set();
      for (const [tid, t] of Object.entries(cupBody.teams ?? {})) {
        if (sameClubName(t?.name?.en, team?.name?.en)
          || sameClubName(t?.name?.ar, team?.name?.ar)
          || sameClubName(t?.name?.en, team?.name?.ar)
          || sameClubName(t?.name?.ar, team?.name?.en)) cupIds.add(String(tid));
      }
      if (!cupIds.size) {
        if ((cupBody.matches ?? []).length) cardErrors.push({ id: cup.id, error: 'club not found in this competition' });
        continue;
      }
      const cupRows = (cupBody.matches ?? [])
        .filter((m) => cupIds.has(String(m.homeId)) || cupIds.has(String(m.awayId)))
        .map((m) => sidesFrom(cupBody.teams, m, { id: cup.id, name: cup.name ?? L('', '') }));
      if (!cupRows.length) continue;
      crossMatches.push(...cupRows);
      competitions.push({ id: cup.id, name: cup.name ?? L('', ''), type: 'cup', position: null });
    }
  }
  const openEnough = (m) => m.status !== 'finished' && Date.parse(m.kickoff ?? 0) >= now - 3 * 3600_000;
  const upcomingAll = [...upcoming.map(withSides), ...crossMatches.filter(openEnough)].sort(byKick);
  const finishedAll = [...finished.map(withSides), ...crossMatches.filter((m) => m.status === 'finished')].sort((a, b) => byKick(b, a));

  return {
    team: {
      id: team.id,
      name: team.name,
      crest: team.crestUrl ?? null,
      leagueId,
      leagueName: league?.name ?? L('', ''),
      country: league?.country ?? L('', ''),
    },
    standing,
    // The season record the table already carries. A clean-sheet count is not in
    // any table we read, so it is absent rather than guessed from five matches.
    seasonStats: row
      ? {
        played: row.played ?? null,
        won: row.won ?? null,
        drawn: row.drawn ?? null,
        lost: row.lost ?? null,
        goalsFor: row.gf ?? row.goalsFor ?? null,
        goalsAgainst: row.ga ?? row.goalsAgainst ?? null,
        points: row.points ?? null,
        cleanSheets: null,
      }
      : null,
    ...(profile ? { profile } : {}),
    ...(facts ? {
      club: {
        founded: facts.founded ?? null,
        ground: facts.ground ?? null,
        capacity: facts.capacity ?? null,
        nicknames: facts.nicknames ?? [],
        source: facts.source ?? null,
      },
    } : {}),
    nextMatch: upcomingAll[0] ?? null,
    upcoming: upcomingAll.slice(0, 5),
    lastMatches: finishedAll.slice(0, 5),
    competitions,
    ...(cardErrors.length ? { errors: cardErrors } : {}),
    topScorers,
    // A card whose history could not be read in time says so rather than
    // pretending the club has played once this season.
    ...(partial ? { partial: true } : {}),
    updatedAt: new Date().toISOString(),
  };
}

/**
 * One shared build per club, kept for ten minutes.
 *
 * A card is a table position, a next fixture and a club's own history, none of
 * which changes minute to minute - and building one costs several vendor calls,
 * which is why the first tap after a restart waited four or five seconds. Ten
 * minutes is long enough for the boot pass that builds the clubs a reader is
 * most likely to tap to still be warm when he taps them.
 *
 * The exception is a club whose next fixture is in play: that score moves, so the
 * card is re-read every minute until the match is over. A moving score shown ten
 * minutes old is the one thing worse than a slow card.
 */
const teamCardInPlay = new Map();
const IN_PLAY_STATUS = new Set(['live', 'ht', '1h', '2h', 'et', 'p', 'bt', 'inplay']);
async function teamCard({ teamId, leagueId }) {
  const key = `${leagueId}|${teamId}`;
  // A club we cannot find is not cached: the answer is a 404, and an empty
  // object spread out of a null loader result would read as a club with no name.
  const card = await teamCache.get(key, async () => {
    const built = (await buildTeamCard({ teamId, leagueId })) ?? { missing: true };
    teamCardInPlay.set(key, IN_PLAY_STATUS.has(String(built?.nextMatch?.status ?? '').toLowerCase()));
    return built;
  }, { ttlMs: teamCardInPlay.get(key) ? 60_000 : 10 * 60_000 });
  if (!card || card.missing) return null;
  return card;
}

/**
 * What has knocked on this server, and when.
 *
 * The free instance is supposed to spin down after fifteen minutes without inbound
 * traffic, and twice tonight it was still awake after forty minutes of silence from
 * us - which means either something else is calling it (the app on a phone, another
 * agent) or the platform is not spinning it down. The server logged no per-request
 * line, so there was no way to tell. This keeps a count, the last few paths with
 * their user agents and the last time anything arrived, and /health reports them.
 * Nothing here is per-user: no addresses, no headers beyond the agent string.
 */
const inbound = { total: 0, lastAt: null, recent: [] };
function noteInbound(url, req) {
  inbound.total += 1;
  inbound.lastAt = new Date().toISOString();
  const entry = {
    at: inbound.lastAt,
    path: String(url.pathname ?? '/'),
    agent: String(req?.headers?.['user-agent'] ?? '').slice(0, 80),
  };
  inbound.recent.unshift(entry);
  if (inbound.recent.length > 12) inbound.recent.length = 12;
}

/**
 * A competition's fixtures, from a day this service already built.
 *
 * GOAL API answers 429 for a competition the day feed has already listed, so tapping
 * the competition chip on a Second Division A match opened a "try again shortly" page
 * for fixtures we were serving a minute earlier. This collects what the held days
 * carry for that competition, so the page draws the fixtures we have and says where
 * they came from.
 */
/**
 * A club card from the days already built.
 *
 * The same refusal that hides a competition's fixtures hides the club page behind it: a
 * Second Division A club opened "the club could not be read just now" while its next
 * match was on the day screen. What the held days know - the club's name, its crest, its
 * fixtures and the competition it plays in - is served; the table stays empty because we
 * genuinely do not have it.
 */
function teamCardFromDays(teamId) {
  const id = String(teamId ?? '');
  if (!id) return null;
  let team = null;
  let leagueId = null;
  const matches = [];
  for (const entry of dayCache._state.values()) {
    const body = entry?.body;
    const found = body?.teams?.[id];
    if (found && !team) team = found;
    for (const m of body?.matches ?? []) {
      if (m?.homeId !== id && m?.awayId !== id) continue;
      if (matches.some((x) => x.id === m.id)) continue;
      matches.push(m);
      leagueId = leagueId ?? m.leagueId ?? null;
    }
  }
  if (!team) return null;
  const byKickoff = matches.slice().sort((a, b) => String(a.kickoff ?? '').localeCompare(String(b.kickoff ?? '')));
  const now = Date.now();
  const upcoming = byKickoff.filter((m) => Date.parse(m.kickoff ?? '') >= now);
  const played = byKickoff.filter((m) => m.status === 'finished').reverse();
  const opponentOf = (m) => (m.homeId === id ? m.awayId : m.homeId);
  return {
    team: {
      id: team.id ?? id,
      name: team.name ?? L('', ''),
      crest: team.crestUrl ?? null,
      leagueId,
      leagueName: null,
      country: L('', ''),
    },
    standing: null,
    seasonStats: null,
    club: null,
    nextMatch: upcoming[0] ?? null,
    upcoming: upcoming.slice(0, 5),
    lastMatches: played.slice(0, 5).map((m) => ({
      id: m.id,
      kickoff: m.kickoff,
      home: m.homeId === id,
      opponentId: opponentOf(m),
      homeScore: m.homeScore,
      awayScore: m.awayScore,
      status: m.status,
    })),
    competitions: [],
    topScorers: [],
    updatedAt: new Date().toISOString(),
    source: 'day-cache',
    stale: true,
    notes: [L('الكارت ده من جدول اليوم اللي اتخزن قبل كده، والترتيب مش متاح دلوقتي', 'This card comes from the day already built, and the table is not available just now')],
  };
}

function dayFixturesForLeague(leagueId) {
  const id = String(leagueId ?? '');
  if (!id) return null;
  let best = null;
  for (const entry of dayCache._state.values()) {
    const body = entry?.body;
    const matches = (body?.matches ?? []).filter((m) => m?.leagueId === id);
    if (!matches.length) continue;
    if (!best || matches.length > best.matches.length) {
      best = { matches, teams: body.teams ?? {}, competition: matches[0]?.competition ?? null };
    }
  }
  return best;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  noteInbound(url, req);
  // The web build is served from a different origin, so every answer carries the
  // CORS headers, and a preflight is answered here instead of falling through to
  // a route handler.
  // A live score is never cacheable. A remembered score is a wrong fact that looks
  // current, and with no directive a browser or a WebView is free to reuse a stored
  // response without asking again - which is exactly what a day payload from 20:09 was
  // still doing on a screen at half past midnight while this server answered with the
  // finished results. These headers ride on every response, errors included, and
  // surrogate-control says the same thing to the CDN in front of us.
  const NO_STORE = {
    'cache-control': 'no-store, no-cache, must-revalidate, max-age=0',
    pragma: 'no-cache',
    expires: '0',
    'surrogate-control': 'no-store',
  };
  const CORS = {
    ...NO_STORE,
    'access-control-allow-origin': '*',
    // Comments are posted, so the preflight has to allow POST and the two
    // headers the app sends with it: its session, and the admin's token.
    'access-control-allow-methods': 'GET,POST,OPTIONS',
    // `cache-control` and `pragma` are here because the app sends `cache-control:
    // no-cache` on its reads: that makes the request non-simple, the browser
    // preflights it, and a header missing from this list fails the preflight - so a
    // GET that curl answers 200 with is blocked in the app with net::ERR_FAILED and
    // the screen shows nothing. Any header the client sends on a read belongs here.
    'access-control-allow-headers': 'content-type,accept,authorization,x-admin-token,cache-control,pragma',
    'access-control-max-age': '86400',
  };
  const send = (code, body, extra = {}) => {
    // A refusal a retry can fix says so, and says when: the app has a retry
    // affordance, and a hint lets it show a wait instead of guessing. A client
    // error is not retried, so it carries none.
    const payload = code >= 500 && body && typeof body === 'object' && !Array.isArray(body) && body.retryAfterSeconds == null
      ? { ...body, retryable: true, retryAfterSeconds: 10 }
      : body;
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', ...CORS, ...extra });
    res.end(JSON.stringify(payload));
  };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }

  if (url.pathname === '/admin' || url.pathname === '/admin/') {
    // The console is not a public page. A shell anyone can load still tells a
    // stranger where the console is and what it does, so the HTML is served
    // only to a caller that already holds ADMIN_TOKEN - as ?token=... or as the
    // x-admin-token header the page's own requests use - and everyone else gets
    // a bare 401 that says nothing.
    const adminToken = process.env.ADMIN_TOKEN ?? '';
    const given = String(url.searchParams.get('token') ?? req.headers['x-admin-token'] ?? '');
    if (!adminToken) {
      res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      return res.end('admin console is not configured');
    }
    const digest = (v) => crypto.createHash('sha256').update(String(v)).digest();
    if (!given || !crypto.timingSafeEqual(digest(given), digest(adminToken))) {
      res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'www-authenticate': 'Bearer', 'cache-control': 'no-store' });
      return res.end('401');
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...CORS });
    return res.end(ADMIN_HTML);
  }

  // Comments, accounts and the admin API. Ours end to end: no vendor is called,
  // so a busy match thread never spends the feed's request budget.
  if (/^\/api\/(auth|admin)\//.test(url.pathname) || /^\/api\/(comments|predictions)(\/|$)/.test(url.pathname) || url.pathname === '/api/me') {
    const result = await commentsApi.handle(req, res, url);
    if (!result) return send(404, { error: 'not found' });
    return send(result.code, result.body, result.headers ?? {});
  }

  // A box without the vendor keys forwards the feed to a deployment that has
  // them. Comments are already answered above and never leave this process.
  if (FEED_UPSTREAM && req.method === 'GET') {
    try {
      const upstream = await fetch(`${FEED_UPSTREAM}${url.pathname}${url.search}`, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(90_000),
      });
      const body = await upstream.text();
      const retryAfter = upstream.headers.get('retry-after');
      if (upstream.status >= 400) console.log(`[upstream] ${req.method} ${url.pathname}${url.search} -> ${upstream.status}`);
      res.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') ?? 'application/json; charset=utf-8',
        ...CORS,
        ...(retryAfter ? { 'retry-after': retryAfter } : {}),
      });
      return res.end(body);
    } catch (e) {
      return send(502, { error: `upstream feed failed: ${String(e?.message ?? e)}` });
    }
  }

  if (url.pathname === '/health') {
    return send(200, {
      ok: true,
      feed: KEY ? 'configured' : 'missing FOOTBALL_DATA_KEY',
      pitchapi: PITCH_KEY ? 'configured' : 'missing PITCHAPI_KEY',
      goalapi: GOAL_KEY ? 'configured' : 'missing GOAL_API_KEY',
      // Who has been knocking, so a service that never sleeps can be explained
      // instead of guessed at.
      inbound: { total: inbound.total, lastAt: inbound.lastAt, recent: inbound.recent.slice(0, 6) },
      uptimeSeconds: Math.round(process.uptime()),
    });
  }

  if (url.pathname === '/api/pitchapi/dataset') {
    if (!PITCH_KEY) return send(503, { error: 'server has no PITCHAPI_KEY configured' });
    try {
      const body = await buildPitchDataset(PITCH_KEY, { cache: pitchStore });
      return send(200, body);
    } catch (e) {
      return send(502, { error: String(e && e.message ? e.message : e) });
    }
  }

  if (url.pathname === '/api/league') {
    const rawId = url.searchParams.get('id') ?? '';
    // The id itself names the provider: "pa-" is PitchAPI and "go-" is GOAL. The
    // app sends the id it holds and no provider parameter, and a catalogue id
    // without one used to reach the builder as "unknown provider" - the exact
    // request the app makes for the Premier League was the one that failed.
    const provider = url.searchParams.get('provider')
      ?? (/^pa-/.test(rawId.trim()) ? 'pitchapi' : /^go(?:al)?-/.test(rawId.trim()) ? 'goalapi' : '');
    // The app asks for a competition by the id it holds, which is ours ("pa-egy")
    // or the vendor's ("pa-l_46aZMC"). PitchAPI only answers to the vendor id, so
    // "pa-egy" used to reach them as-is and come back 400 - the Egyptian fixtures
    // tab was dead while the data was there. Map both forms to the vendor id.
    const pitchBare = rawId.trim().replace(/^pa-/, '');
    const pitchKnown = provider === 'pitchapi'
      ? PITCH_LEAGUES.find((l) => l.key === pitchBare || l.id === pitchBare)
      : null;
    const vendorId = provider === 'pitchapi'
      ? (pitchKnown ? pitchKnown.id : pitchBare)
      : provider === 'goalapi'
        ? rawId.trim().replace(/^go(?:al)?-/, '')
        : rawId;
    // The app's own competition key ("egy"), so the ids it gets back are the
    // ones it already holds: pa-egy, pa-egy-m_4eeLsT, pa-egy-t_3alVVc.
    const appKey = provider === 'pitchapi' ? (pitchKnown ? pitchKnown.key : pitchBare) : vendorId;
    // The name the app sends wins; without one, a competition we know keeps its
    // own name instead of answering with its vendor id as the title.
    const knownName = (provider === 'pitchapi' ? PITCH_LEAGUES.find((l) => l.key === rawId.trim().replace(/^pa-/, '') || l.id === rawId.trim().replace(/^pa-/, '')) : null)?.name;
    // The five leagues and the Champions League have names in the app already; a
    // vendor id is not a title, and answering with one put "l_0bfbkO" in a header.
    const appKeyForName = Object.entries(PITCH_SEASON_IDS).find(([, v]) => v === vendorId)?.[0] ?? null;
    const appName = appKeyForName ? NAMES[appKeyForName] : null;
    // A competition the catalogue already names must not answer with its vendor id:
    // the Egypt League Cup's header read "cmr77dwd000itrx06n9gh462c". The catalogue is
    // cached for a day, so this costs nothing on a request.
    const catalogueName = (await catalogueCache.get().catch(() => []))
      .find((e) => e.id === rawId.trim() || e.vendorId === vendorId || e.feedId === rawId.trim())?.name ?? null;
    const en = url.searchParams.get('name') ?? appName?.en ?? knownName?.en ?? catalogueName?.en ?? vendorId;
    const ar = url.searchParams.get('ar') ?? appName?.ar ?? knownName?.ar ?? catalogueName?.ar ?? en;
    const countryEn = url.searchParams.get('country') ?? '';
    if (!vendorId) return send(400, { error: 'missing id' });
    if (provider === 'pitchapi' && !PITCH_KEY) return send(503, { error: 'server has no PITCHAPI_KEY configured' });
    if (provider === 'goalapi' && !GOAL_KEY) return send(503, { error: 'server has no GOAL_API_KEY configured' });
    const def = {
      key: appKey, id: vendorId, season: '2026/2027',
      name: { ar, en }, country: { ar: countryEn, en: countryEn },
      short: (en || 'LG').replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'LG',
      color: '#121722', colorAlt: '#B7FF3C',
    };
    // A cup is asked for by the id the catalogue gave it, whatever source is
    // behind it, and answers with its rounds attached.
    // The competition the owner does not carry has no league screen at all: a
    // bookmarked or hand-built link answers 404 rather than drawing it.
    if (isHiddenCompetition(vendorId) || isHiddenCompetition(rawId)) {
      return send(404, { error: 'unknown competition' });
    }
    const cup = cupOf({ id: rawId, provider, vendorId });
    if (cup && (cup.provider === 'espn' || cup.provider === 'koorayoum' || cup.provider === 'none')) {
      try {
        return send(200, applyDisplayLabels(withMonograms(await cupLeagueBody(cup))));
      } catch (e) {
        const message = String(e && e.message ? e.message : e);
        return send(502, { error: message });
      }
    }
    const isFd = provider === 'football-data' || Boolean(CODES[vendorId]);
    if (!isFd && provider !== 'pitchapi' && provider !== 'goalapi') return send(400, { error: 'unknown provider' });
    if (isFd) {
      if (!CODES[vendorId]) return send(404, { error: `unknown football-data competition: ${vendorId}` });
      if (!KEY) return send(503, { error: 'server has no FOOTBALL_DATA_KEY configured' });
      try {
        const body = await footballLeagueBody(vendorId, def);
        if (cupOf({ id: rawId, provider, vendorId })) return send(200, decorateCup(body));
        return send(200, await withLeagueStandings(body, { id: rawId, provider, vendorId }));
      } catch (e) {
        const message = String(e && e.message ? e.message : e);
        if (/\b429\b/.test(message)) return send(429, { error: 'provider rate limit reached, try again shortly', retryable: true, retryAfterSeconds: 60 });
        return send(502, { error: message });
      }
    }
    const hit = leagueCache.get(`${provider}:${vendorId}`);
    try {
      const body = await leagueBody(provider, vendorId, def, { debug: url.searchParams.get('debug') === '1' });
      // A competition page carries the same list: an in-play match there shows its score
      // and minute too, from the snapshot the service already holds.
      if (provider === 'pitchapi') {
        await fillLiveScores(body.matches).catch(() => body.matches);
        fillKnownRounds(body.matches);
        // A result the snapshot already knows, that the fixture list has not caught up
        // with, still belongs in the table.
        if (body.matches.some((m) => m?.finishedFromSnapshot)) {
          for (const key of Object.keys(body.standings ?? {})) {
            if (Array.isArray(body.standings[key]) && body.standings[key].length) {
              body.standings[key] = tableFromMatches(body.matches);
            }
          }
        }
      }
      // The app reads this payload's standings[leagueId] and scorers[leagueId]
      // as its fallback for the table tab, so they are filled here from the same
      // resolver /api/standings answers with - not left as empty arrays.
      // A club with no crest still has to draw something: the same monogram the
      // cup path gives it, so a small club is a coloured badge with its initials
      // rather than an empty square.
      const finishedBody = cup ? decorateCup(body) : await withLeagueStandings(body, { id: rawId, provider, vendorId });
      await overlayEgyptScorers(finishedBody).catch(() => finishedBody);
      return send(200, applyDisplayLabels(withMonograms(await fillClubArabicNames(finishedBody))));
    } catch (e) {
      const message = String(e && e.message ? e.message : e);
      if (hit) return send(200, { ...hit.body, stale: true });
      // Fixtures we have already served are better than an error page for a
      // competition the day list is showing right now.
      const held = dayFixturesForLeague(rawId);
      if (held) {
        return send(200, applyDisplayLabels(withMonograms({
          leagues: [{
            id: rawId, name: held.competition ?? L('', rawId), country: L('', ''),
            short: '', color: '#121722', colorAlt: '#B7FF3C', freeFeed: true,
          }],
          teams: held.teams,
          matches: held.matches,
          details: {},
          standings: { [rawId]: [] },
          scorers: { [rawId]: [] },
          players: {}, news: [],
          updatedAt: new Date().toISOString(),
          source: 'day-cache',
          stale: true,
          notes: [L('القايمة دي من جدول اليوم اللي اتخزن قبل كده، مش من المزوّد دلوقتي', 'These fixtures come from the day already built, not from the provider just now')],
        })));
      }
      // A rate limit is not an answer about the competition. Telling a reader that
      // the competition does not exist because the vendor's minute ran out is the
      // wrong sentence, and it is the one an Egyptian second-division screen got.
      if (/\b429\b|RATE_LIMIT/.test(message)) {
        return send(429, { error: 'the competition could not be read just now, try again shortly', retryable: true, retryAfterSeconds: 60 });
      }
      if (/^(pitchapi|goal-api) 4\d\d/.test(message)) return send(404, { error: `provider does not know this competition: ${message}` });
      return send(502, { error: message });
    }
  }

  if (url.pathname === '/api/egypt-agg') {
    // How far Egypt's summed scorer table has got: matches read, matches expected, and
    // how many players the totals hold. Read-only, and the only way to watch the crawl
    // without the server's logs.
    const state = await readEgyptAgg().catch(() => null);
    if (!state) return send(200, { started: false });
    // How far the naming has got: the table is only served when every row of the
    // thirty it would serve reads Arabic and names its club, so the count that matters
    // is the top forty, not all five hundred.
    const top = Object.values(state.totals ?? {})
      .filter((p) => (p?.goals ?? 0) > 0)
      .sort((a, b) => b.goals - a.goals || b.assists - a.assists)
      .slice(0, 40);
    const arabic = (v) => /[\u0600-\u06FF]/.test(String(v ?? ''));
    // What the tab actually serves, not the raw totals: the official page's Arabic
    // spelling is merged in at serve time, so a diagnostic that skipped that step
    // would report seven Arabic names while the list served eight.
    const servedRows = markNames(toScorerRows(state.totals, { limit: 10 }));
    const storedOfficial = (await stageStore?.read(EGYPT_KEY).catch(() => null))?.body?.scorers ?? [];
    mergeOfficialNames(servedRows, storedOfficial);
    const served = markUnconfirmedNames(markNames(servedRows));
    const servedArabic = served.filter((r) => r.nameScript === 'ar').length;
    return send(200, {
      started: true,
      matchesDone: state.done?.length ?? 0,
      matchesExpected: state.expected ?? 0,
      complete: (state.done?.length ?? 0) >= (state.expected ?? 0) && (state.expected ?? 0) > 0,
      players: Object.keys(state.totals ?? {}).length,
      details: await (async () => {
        // The number that matters is what the store actually holds, not how many matches
        // the pass has ticked off: a detail read that returned no lineups marks its match
        // done without giving anyone a rating, and a match filled by opening it from the
        // app is never in the pass's progress list at all. So count the match rows.
        const st = await stageStore?.read(egyptDetailKey()).catch(() => null);
        const read = st?.body?.done?.length ?? 0;
        const matches = await readEgyptMatches().catch(() => null);
        const seen = new Map();
        for (const rows of Object.values(matches?.byPlayer ?? {})) {
          if (!Array.isArray(rows)) continue;
          for (const row of rows) {
            const id = String(row?.matchId ?? '');
            if (!id.startsWith('pa-egy-')) continue;
            const cur = seen.get(id) ?? { rating: false, card: false };
            if (Number.isFinite(row?.rating)) cur.rating = true;
            if (Number.isFinite(row?.yellow) || Number.isFinite(row?.red)) cur.card = true;
            seen.set(id, cur);
          }
        }
        const all = [...seen.values()];
        const withRating = all.filter((v) => v.rating).length;
        const withCard = all.filter((v) => v.card).length;
        const both = all.filter((v) => v.rating && v.card).length;
        // The season's finished count comes from the crawl, never from a number typed
        // here: it was 128 while the feed held 130.
        const expected = (state.expected ?? 0) > 0 ? state.expected : seen.size;
        return {
          matchesWithRating: withRating,
          matchesWithCards: withCard,
          matchesWithCardsAndRatings: both,
          matchesWithRows: seen.size,
          matchesRead: read,
          finishedMatches: expected,
          complete: expected > 0 && withRating >= expected,
        };
      })().catch(() => null),
      naming: {
        top: top.length,
        arabicNames: top.filter((p) => arabic(p.nameAr)).length,
        clubs: top.filter((p) => arabic(p.teamNameAr)).length,
        top10Arabic: servedArabic,
        top10ArabicBeforeOfficial: top.slice(0, 10).filter((p) => arabic(p.nameAr)).length,
        served: {
          rows: served.length,
          arabic: servedArabic,
          latin: served.length - servedArabic,
          latinNames: served.filter((r) => r.nameScript === 'latin').map((r) => ({ name: r.name.en, club: r.teamName?.ar ?? null, goals: r.goals, ...(r.nameLatinReason ? { reason: r.nameLatinReason } : {}) })),
        },
        // The rule the list is served under, and whether it passes: every row names its
        // club in Arabic and carries a name in some script, with a Latin name marked as
        // Latin rather than written into the Arabic field.
        gate: {
          rule: 'every row names its club in Arabic and carries a name; a Latin name is marked nameScript=latin',
          open: served.length >= 10 && served.every((r) => arabic(r?.teamName?.ar) && (r?.name?.ar || r?.name?.en)),
          latinInTop10: served.filter((r) => r.nameScript === 'latin').map((r) => r.name.en),
        },
        top10: top.slice(0, 10).map((p, i) => ({
          rank: i + 1, nameAr: p.nameAr ?? null, nameEn: p.name ?? null, goals: p.goals ?? 0, club: p.teamNameAr ?? null,
        })),
      },
      updatedAt: state.updatedAt ?? null,
      ...(state.lastError ? { lastError: state.lastError } : {}),
    });
  }

  if (url.pathname === '/api/day') {
    const date = url.searchParams.get('date') ?? new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return send(400, { error: 'date must be YYYY-MM-DD' });
    const tz = url.searchParams.get('tz') ?? DEFAULT_TZ;
    try {
      const body = await dayCache.get(date, () => buildDayBody({ date, tz }), { force: url.searchParams.get('force') === '1' });
      // The day body is rebuilt every ten minutes; the league's own record is read at most
      // once a minute. Applying it here, to the body about to be sent, keeps an Egyptian
      // row within a minute of the league without a rebuild and without a vendor call. The
      // budget is short - a slow league must not hold the day feed - and the next request
      // tries again.
      await Promise.race([
        overlayEgyptMatches(body.matches, { teams: body.teams, now: Date.now() }),
        sleep(2500),
      ]).catch(() => null);
      // A day answered from the database takes the same overlay as a fresh one. Skipping
      // it to save the cold fetch left every live match saying "لم تبدأ" on the day screen
      // whenever the day was being carried - which is exactly when the stored statuses are
      // oldest. The hub now keeps a match in play refreshed until it is over, so the fetch
      // is warm in the normal case; the first reader after a quiet spell pays it once.
      const patched = await overlayLive(body);
      // The invariant at the edge: a competition with nothing on the day is never sent.
      // A body already stored with an emptied entry - which is what the cup/twin
      // interaction produced - is cleaned here too, so no stored copy can put an empty
      // section on a screen whatever the build did.
      // Two things the app must never have to guess, applied at the edge so they hold
      // whatever a build or a stored body did:
      // 1. A row past its kick-off that still says upcoming has not been read since the
      //    match began. It carries startedWaiting, and when the row came from a stored
      //    read it also says so, with the time of that read, instead of reading as a
      //    fixture that has not kicked off.
      // 2. The Egypt Cup ties on 31 December are the round of 16, which the Egyptian FA
      //    published and the Egyptian press carried; the cup feed names no round.
      const KICKOFF_GRACE = 15 * 60_000;
      const knownCupStage = (comp, m) => {
        const name = String(comp?.name?.ar ?? '');
        const kick = String(m?.kickoff ?? '');
        if (name === 'كأس مصر' && kick.startsWith('2026-12-31')) return { ar: 'دور الـ16', en: 'Round of 16' };
        return null;
      };
      // Results we have verified ourselves, with the record that says so. They are only
      // used where no provider has answered, they name their source in the payload, and a
      // provider that answers later overrides them rather than conflicting with them.
      const VERIFIED_RESULTS = [
        {
          id: 'verified-egy-cup-20261231-a', competitionId: 'egy-cup', competitionEn: 'Egypt Cup',
          date: '2026-12-31', competition: 'كأس مصر',
          home: 'بيراميدز', away: 'البنك الأهلي', homeScore: 1, awayScore: 0,
          kickoff: '2026-12-31T13:00:00.000Z', afterExtraTime: true,
          source: 'egyptian fa and press', verifiedAt: '2026-12-31T18:26:00+02:00',
        },
        {
          id: 'verified-egy-cup-20261231-b', competitionId: 'egy-cup', competitionEn: 'Egypt Cup',
          date: '2026-12-31', competition: 'كأس مصر',
          home: 'الزمالك', away: 'الشرقية إنبي', homeScore: 0, awayScore: 1,
          kickoff: '2026-12-31T13:00:00.000Z', afterExtraTime: true,
          source: 'egyptian fa and press', verifiedAt: '2026-12-31T18:26:00+02:00',
        },
      ];
      const teamName = (teams, id) => String(teams?.[id]?.name?.ar ?? '');
      const verifiedFor = (comp, m, teams) => {
        const kick = String(m?.kickoff ?? '');
        const compName = String(comp?.name?.ar ?? '');
        const home = teamName(teams, m?.homeId);
        const away = teamName(teams, m?.awayId);
        const same = (a, b) => {
          const x = String(a ?? '').trim();
          const y = String(b ?? '').trim();
          if (!x || !y) return false;
          return x === y || x.includes(y) || y.includes(x);
        };
        return VERIFIED_RESULTS.find((v) => kick.startsWith(v.date)
          && compName === v.competition && same(home, v.home) && same(away, v.away)) ?? null;
      };
      // Results the hub saw finish and we kept. Read for the few rows that need it, never
      // for the whole day.
      const storedResultFor = async (rows) => {
        const need = (rows ?? []).filter((m) => {
          const ko = Date.parse(m?.kickoff ?? '');
          return Number.isFinite(ko) && Date.now() - ko > KICKOFF_GRACE
            && m?.homeScore == null && m?.awayScore == null
            && m?.status !== 'live' && m?.status !== 'ht';
        }).slice(0, 16);
        if (!need.length || !stageStore) return new Map();
        const rowsFound = await Promise.all(need.map((m) => stageStore.read(`result:v1:${m.id}`).catch(() => null)));
        const map = new Map();
        need.forEach((m, i) => {
          const body = rowsFound[i]?.body ?? null;
          if (!body || body.homeScore == null || body.awayScore == null) return;
          if (body.status === 'finished' || body.status === 'live' || body.status === 'ht') map.set(m.id, body);
        });
        return map;
      };
      const markRows = (comp, rows, teams, results = new Map()) => (rows ?? []).map((m) => {
        const next = { ...m };
        const ko = Date.parse(next.kickoff ?? '');
        const kept = results.get(next.id);
        if (kept && next.homeScore == null && next.awayScore == null) {
          const atMs = Date.parse(kept.at ?? '') || 0;
          const age = atMs ? Date.now() - atMs : Infinity;
          next.status = kept.status === 'finished' ? 'finished' : 'live';
          next.homeScore = kept.homeScore;
          next.awayScore = kept.awayScore;
          next.resultSource = { source: 'live hub', at: kept.at ?? null };
          if (next.status === 'live') {
            next.liveSource = kept.liveSource ?? null;
            next.asOf = kept.at ?? null;
            // A snapshot that is old is still the last thing we saw, and it is never
            // "not started": the row says when it was read instead of pretending to be
            // live this second.
            if (age > LIVE_SNAPSHOT_FRESH_MS) {
              next.staleLive = true;
              next.readNote = L(
                `آخر تحديث لينا للماتش ده كان الساعة ${new Date(atMs).toLocaleTimeString('ar-EG', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Cairo' })}`,
                `The last update we have for this match was at ${new Date(atMs).toISOString().slice(11, 16)} UTC`,
              );
            }
          }
          delete next.unconfirmed;
          delete next.startedWaiting;
          if (next.status === 'finished') delete next.readNote;
        }
        const verified = verifiedFor(comp, next, teams);
        // A verified result fills a row no provider has answered. A provider answer wins.
        if (verified && next.homeScore == null && next.awayScore == null && next.status !== 'live' && next.status !== 'ht') {
          next.status = 'finished';
          next.homeScore = verified.homeScore;
          next.awayScore = verified.awayScore;
          if (verified.afterExtraTime) next.afterExtraTime = true;
          next.resultSource = { source: verified.source, verifiedAt: verified.verifiedAt };
          delete next.unconfirmed;
          delete next.startedWaiting;
          delete next.readNote;
        }
        // The invariant: a match past its kick-off is never "not started". Either we know
        // it is over, or we say plainly that we cannot confirm it - never that it has not
        // begun, which is a claim about a match that is already being played.
        if (next.status === 'upcoming' && Number.isFinite(ko) && Date.now() - ko > KICKOFF_GRACE) {
          next.startedWaiting = true;
          next.unconfirmed = true;
          next.readNote = L(
            'مش قادرين نأكد حالة الماتش دلوقتي',
            'We cannot confirm the state of this match just now',
          );
          if (next.heldRead && next.readAt) next.readAt = next.readAt;
        }
        const stage = knownCupStage(comp, next);
        if (stage && !next.roundName) {
          next.round = stage;
          next.roundName = stage;
          next.roundSource = 'egyptian fa';
        }
        return next;
      });
      // A verified result that its source has dropped still belongs on the day it was
      // played: a completed round does not vanish because a feed changed its mind. The
      // row is created here, marked with the record it came from, and a provider that
      // later answers the same fixture overrides it through the fill path above.
      const teamIdFor = (teams, name) => {
        const want = String(name ?? '').trim();
        if (!want) return null;
        for (const [id, t] of Object.entries(teams ?? {})) {
          const ar = String(t?.name?.ar ?? '').trim();
          if (!ar) continue;
          if (ar === want || ar.includes(want) || want.includes(ar)) return id;
        }
        return null;
      };
      const addVerifiedRows = (body) => {
        if (!Array.isArray(body?.competitions)) return body;
        const date = String(body?.date ?? '');
        const wanted = VERIFIED_RESULTS.filter((v) => v.date === date);
        if (!wanted.length) return body;
        const comps = body.competitions.map((c) => ({ ...c, matches: [...(c?.matches ?? [])] }));
        for (const v of wanted) {
          let comp = comps.find((c) => String(c?.name?.ar ?? '') === v.competition);
          if (!comp) {
            comp = {
              id: v.competitionId ?? 'egy-cup',
              name: { ar: v.competition, en: v.competitionEn ?? 'Egypt Cup' },
              country: { ar: 'مصر', en: 'Egypt' },
              provider: 'verified',
              matches: [], count: 0, live: 0,
            };
            comps.push(comp);
          }
          const homeId = teamIdFor(body?.teams, v.home);
          const awayId = teamIdFor(body?.teams, v.away);
          const already = comp.matches.some((m) => m?.id && m.id === v.id);
          if (already) continue;
          comp.matches.push({
            id: v.id,
            homeId, awayId,
            kickoff: v.kickoff,
            status: 'finished',
            homeScore: v.homeScore,
            awayScore: v.awayScore,
            ...(v.afterExtraTime ? { afterExtraTime: true } : {}),
            competition: { ar: v.competition, en: v.competitionEn ?? 'Egypt Cup' },
            resultSource: { source: v.source, verifiedAt: v.verifiedAt },
          });
          comp.matches.sort((a, b) => new Date(a.kickoff).getTime() - new Date(b.kickoff).getTime());
          comp.count = comp.matches.length;
          comp.live = comp.matches.filter((m) => m.status === 'live' || m.status === 'ht').length;
        }
        return { ...body, competitions: comps };
      };
      const keptResults = Array.isArray(patched?.matches)
        ? await storedResultFor(patched.matches).catch(() => new Map())
        : new Map();
      const marked = Array.isArray(patched?.competitions)
        ? {
          ...patched,
          competitions: patched.competitions.map((c) => ({ ...c, matches: markRows(c, c?.matches, patched?.teams, keptResults) })),
          matches: Array.isArray(patched?.matches)
            ? patched.matches.map((m) => {
              const comp = patched.competitions.find((c) => (c?.matches ?? []).some((x) => x?.id === m?.id));
              return markRows(comp, [m], patched?.teams, keptResults)[0];
            })
            : patched?.matches,
        }
        : patched;
      const withVerified = addVerifiedRows(marked);
      // The same invariant the build enforces, at the edge as well: one entry per
      // competition, merged on its name. A stored body built before the merge shipped
      // still had two كأس مصر sections, and the completeness guard kept serving it.
      if (Array.isArray(withVerified?.competitions)) {
        const byName = new Map();
        for (const c of withVerified.competitions) {
          const key = String(c?.name?.ar ?? c?.name?.en ?? c?.id ?? '').trim() || String(c?.id ?? '');
          const held = byName.get(key);
          if (!held) { byName.set(key, { ...c, matches: [...(c?.matches ?? [])] }); continue; }
          const seen = new Set((held.matches ?? []).map((m) => m?.id));
          for (const m of c?.matches ?? []) if (m?.id && !seen.has(m.id)) held.matches.push(m);
          held.matches.sort((a, b) => new Date(a.kickoff).getTime() - new Date(b.kickoff).getTime());
          held.count = held.matches.length;
          held.live = held.matches.filter((m) => m.status === 'live' || m.status === 'ht').length;
          // A real provider entry wins the id over a verified placeholder.
          if (String(held?.provider ?? '') === 'verified' && String(c?.provider ?? '') !== 'verified') {
            held.id = c.id;
            held.provider = c.provider;
          }
          if (!held.fallback && c.fallback) { held.fallback = true; held.readAt = c.readAt ?? held.readAt ?? null; }
        }
        // One row per fixture, also at the edge. Today's cup tie arrived from two sources as
        // الأهلي against (السويس) بتروجيت at the same kickoff, and the build's own fixture
        // dedupe ran before the two cup parts were merged into one competition, so both rows
        // survived into a single section. Same kickoff within ten minutes and the same two
        // clubs is one match: the richer row is kept.
        const fold = (v) => String(v ?? '')
          .replace(/[\u064B-\u0652\u0640]/g, '')
          .toLowerCase()
          .replace(/[^a-z\u0621-\u064A0-9]+/g, ' ')
          .trim()
          .replace(/^ال/, '');
        const clubsOf = (id) => {
          const t = withVerified.teams?.[id] ?? {};
          return [t.name?.ar, t.name?.en].map(fold).filter(Boolean);
        };
        // Two feeds spell the same club differently: بتروجيت and بتروجت are one club with a
        // long vowel between them, and a plain substring test misses it. Compare the
        // consonant skeleton as well, which drops the long vowels that transliteration
        // varies on.
        const skel = (n) => n.replace(/[اويىهة\s]/g, '');
        const sameClub = (a, b) => {
          const x = clubsOf(a);
          const y = clubsOf(b);
          if (x.some((n) => y.some((m) => n === m || (n.length >= 4 && m.length >= 4 && (n.includes(m) || m.includes(n)))))) return true;
          return x.some((n) => y.some((m) => {
            const p = skel(n);
            const q = skel(m);
            return p.length >= 4 && q.length >= 4 && (p === q || p.includes(q) || q.includes(p));
          }));
        };
        const richness = (m) => (m?.roundName?.ar ? 2 : 0)
          + (withVerified.teams?.[m?.homeId]?.crestUrl || withVerified.teams?.[m?.awayId]?.crestUrl ? 1 : 0)
          + (m?.homeScore != null || m?.awayScore != null ? 1 : 0);
        for (const comp of byName.values()) {
          const kept = [];
          for (const m of comp.matches ?? []) {
            const ko = Date.parse(m?.kickoff ?? '');
            const twin = kept.find((o) => o !== m
              && Number.isFinite(ko)
              && Math.abs(Date.parse(o?.kickoff ?? '') - ko) <= 10 * 60_000
              && ((o.homeId && o.homeId === m.homeId && o.awayId === m.awayId)
                || (sameClub(o.homeId, m.homeId) && sameClub(o.awayId, m.awayId))));
            if (!twin) { kept.push(m); continue; }
            const winner = richness(m) > richness(twin) ? m : twin;
            const loser = winner === m ? twin : m;
            if (!winner.roundName?.ar && loser.roundName?.ar) winner.roundName = loser.roundName;
            if (winner.homeScore == null && loser.homeScore != null) { winner.homeScore = loser.homeScore; winner.awayScore = loser.awayScore; }
            if (winner.status === 'upcoming' && loser.status && loser.status !== 'upcoming') winner.status = loser.status;
            if (winner === m) kept[kept.indexOf(twin)] = m;
          }
          comp.matches = kept;
          comp.count = kept.length;
          comp.live = kept.filter((m) => m.status === 'live' || m.status === 'ht').length;
        }
        withVerified.competitions = [...byName.values()];
        withVerified.matches = withVerified.competitions.flatMap((c) => c?.matches ?? []);
        if (withVerified.counts) {
          withVerified.counts = {
            ...withVerified.counts,
            competitions: withVerified.competitions.length,
            matches: withVerified.matches.length,
          };
        }
      }
      if (Array.isArray(withVerified?.competitions)) {
        // The count follows what is served. Adding a verified row without counting it is
        // the same mismatch that shipped two cups with counts.deduped: a number the app
        // prints that does not describe the list under it.
        withVerified.matches = withVerified.competitions.flatMap((c) => c?.matches ?? []);
        if (withVerified.counts) {
          withVerified.counts = { ...withVerified.counts, matches: withVerified.matches.length };
        }
      }
      const sent = Array.isArray(withVerified?.competitions)
        ? {
          ...withVerified,
          competitions: withVerified.competitions.filter((c) => (c?.matches?.length ?? 0) > 0),
          counts: withVerified?.counts
            ? {
              ...withVerified.counts,
              competitions: withVerified.competitions.filter((c) => (c?.matches?.length ?? 0) > 0).length,
            }
            : withVerified?.counts,
        }
        : withVerified;
      return send(200, clearDelayed(applyDisplayLabels(withMonograms(sent))));
    } catch (e) {
      return send(502, { error: String(e && e.message ? e.message : e) });
    }
  }

  if (url.pathname === '/api/search') {
    // Search over what this server already holds: the competition catalogue, every club
    // it has seen in a day or a league it keeps, and the players it has counted or whose
    // squad the league registers. No vendor call is made for a query - a search box that
    // waits on five providers is a search box that hangs - so the answer says what it
    // searched and never claims to be the whole world.
    const q = String(url.searchParams.get('q') ?? url.searchParams.get('query') ?? '').trim();
    if (q.length < 2) return send(400, { error: 'q must be at least two characters', query: q });
    const needle = normName(q);
    if (!needle) return send(200, { query: q, results: [], teams: [], competitions: [], players: [] });
    const hits = (name) => {
      const n = normName(String(name ?? ''));
      return Boolean(n) && (n.includes(needle) || n.startsWith(needle));
    };
    const nameHit = (name) => hits(name?.ar) || hits(name?.en);
    try {
      const competitions = (await catalogueCache.get().catch(() => []))
        .filter((l) => nameHit(l?.name))
        .slice(0, 12)
        .map((l) => ({
          id: l?.feedId ?? l?.id,
          name: { ar: l?.name?.ar ?? null, en: l?.name?.en ?? null },
          script: /[\u0600-\u06FF]/.test(String(l?.name?.ar ?? '')) ? 'ar' : 'latin',
          country: l?.country ?? null,
        }));
      // Clubs: from the day bodies and league snapshots already in memory.
      const seen = new Map();
      const addTeam = (t, leagueId, leagueName) => {
        const id = t?.id;
        if (!id || seen.has(id)) return;
        if (!nameHit(t?.name)) return;
        seen.set(id, {
          id,
          name: { ar: t?.name?.ar ?? null, en: t?.name?.en ?? null },
          script: /[\u0600-\u06FF]/.test(String(t?.name?.ar ?? '')) ? 'ar' : 'latin',
          leagueId: t?.leagueId ?? leagueId ?? null,
          leagueName: leagueName ?? null,
        });
      };
      for (const entry of dayCache._state.values()) {
        const body = entry?.body;
        for (const [id, t] of Object.entries(body?.teams ?? {})) addTeam({ ...t, id: t?.id ?? id }, t?.leagueId, null);
      }
      for (const entry of leagueCache.values()) {
        const body = entry?.body;
        for (const [id, t] of Object.entries(body?.teams ?? {})) addTeam({ ...t, id: t?.id ?? id }, t?.leagueId, body?.name ?? null);
      }
      const teams = [...seen.values()].slice(0, 20);
      // Players: the ones the aggregation counted, plus the squads the league registers
      // for Egyptian clubs. A player is only listed with a name we actually hold.
      const players = [];
      const totals = (await readEgyptAgg().catch(() => null))?.totals ?? {};
      for (const p of Object.values(totals)) {
        if (players.length >= 20) break;
        if (!nameHit({ ar: p?.nameAr, en: p?.name })) continue;
        players.push({
          id: p?.playerId,
          name: { ar: p?.nameAr ?? null, en: p?.name ?? null },
          script: /[\u0600-\u06FF]/.test(String(p?.nameAr ?? '')) ? 'ar' : 'latin',
          teamId: p?.teamId ?? null,
          teamName: { ar: p?.teamNameAr ?? null, en: p?.teamName ?? null },
        });
      }
      const results = [
        ...competitions.map((c) => ({ type: 'competition', ...c })),
        ...teams.map((t) => ({ type: 'team', ...t })),
        ...players.map((p) => ({ type: 'player', ...p })),
      ];
      return send(200, {
        query: q,
        results,
        teams,
        competitions,
        players,
        searched: { competitions: true, teams: true, players: players.length > 0 },
        note: L('البحث في المسابقات والفرق واللاعبين اللي عندنا دلوقتي', 'Searches the competitions, clubs and players we hold right now'),
      });
    } catch (e) {
      return send(503, { error: 'the search index could not be read just now', retryable: true, retryAfterSeconds: 10, detail: String(e?.message ?? e) });
    }
  }

  if (url.pathname === '/api/leagues') {
    try {
      const leagues = applyDisplayLabels({ leagues: await catalogueCache.get({ force: url.searchParams.get('force') === '1' }) }).leagues;
      // The vendor calls the Egyptian league "Premier League", the same English name as
      // the English one, so a picker showed two rows with one name. Where this feed has
      // its own name for the competition, that is the name served - the Arabic one is
      // already right, and this only fills the English side.
      for (const l of leagues) {
        // A catalogue row carries the vendor's id in `id` and this feed's id in
        // `feedId`, so both are looked up: the name we already serve for a competition
        // is keyed by the id the app opens it with.
        const own = NAMES[l?.feedId] ?? NAMES[l?.id]
          ?? FEED_TARGETS[l?.feedId]?.name ?? FEED_TARGETS[l?.id]?.name;
        if (!own) continue;
        const ar = (l.name?.ar ?? '') || own.ar;
        const en = (own.en && own.en !== (l.name?.en ?? '')) ? own.en : (l.name?.en ?? own.en);
        l.name = L(ar, en);
      }
      return send(200, { count: leagues.length, leagues });
    } catch (e) {
      return send(502, { error: String(e && e.message ? e.message : e) });
    }
  }

  if (url.pathname === '/api/goalapi/dataset') {
    if (!GOAL_KEY) return send(503, { error: 'server has no GOAL_API_KEY configured' });
    const asked = (url.searchParams.get('leagues') ?? 'ksa').split(',').map((s) => s.trim()).filter(Boolean);
    const keys = asked.filter((k) => ['egy', 'ksa'].includes(k));
    try {
      const body = await buildGoalDataset(GOAL_KEY, { keys: keys.length ? keys : ['ksa'], cache: goalStore });
      return send(200, body);
    } catch (e) {
      return send(502, { error: String(e && e.message ? e.message : e) });
    }
  }

  if (url.pathname === '/api/arab/dataset') {
    if (!PITCH_KEY && !GOAL_KEY) return send(503, { error: 'server has neither PITCHAPI_KEY nor GOAL_API_KEY configured' });
    const errors = [];
    const [egypt, saudi] = await Promise.all([
      PITCH_KEY
        ? buildPitchDataset(PITCH_KEY, { keys: ['egy'], cache: pitchStore }).catch((e) => { errors.push(`pitchapi: ${e.message}`); return null; })
        : (errors.push('pitchapi: missing key'), null),
      GOAL_KEY
        ? buildGoalDataset(GOAL_KEY, { keys: ['ksa'], cache: goalStore }).catch((e) => { errors.push(`goalapi: ${e.message}`); return null; })
        : (errors.push('goalapi: missing key'), null),
    ]);
    const merged = mergeDatasets([egypt, saudi], errors);
    if (!merged) return send(502, { error: errors.join('; ') || 'no data' });
    return send(200, merged);
  }

  if (url.pathname === '/api/standings') {
    const id = (url.searchParams.get('id') ?? '').trim();
    if (!id) return send(400, { error: 'missing id' });
    const provider = url.searchParams.get('provider') ?? '';
    const vendorId = url.searchParams.get('vendorId') ?? '';
    const part = url.searchParams.get('part') ?? 'all';
    const force = url.searchParams.get('force') === '1';
    const season = Number(url.searchParams.get('season')) || new Date().getFullYear();
    // A cup: no table, a rounds list, and an error rather than an empty shell
    // when its source cannot be read.
    const cup = cupOf({ id, provider, vendorId });
    if (cup) {
      try {
        const body = await cupLeagueBody(cup);
        const rounds = body.rounds ?? [];
        // A cup nobody publishes is not a cup that failed. The Egyptian and Saudi Super
        // Cups have no source at all (provider "none"), and answering "try again shortly"
        // sent a reader back to a page that would never change.
        if (cup.provider === 'none') {
          return send(200, applyDisplayLabels({
            id, leagueId: cup.id, provider: cup.provider,
            season: `${season}/${String((season + 1) % 100).padStart(2, '0')}`,
            name: cup.name, country: cup.country,
            logoUrl: cup.logoUrl ?? null,
            table: [], scorers: [], teams: {},
            tableSource: 'none', scorersSource: 'none', rounds: [],
            notes: {
              table: NO_CUP_TABLE,
              rounds: L('مفيش مباريات منشورة للكأس ده دلوقتي', 'No fixtures are published for this cup yet'),
            },
            errors: [], cached: false, stale: false, noSource: true,
            updatedAt: new Date().toISOString(),
          }));
        }
        if (!rounds.length && !(body.matches ?? []).length) {
          return send(503, {
            error: 'the cup could not be read just now, try again shortly',
            retryable: true, retryAfterSeconds: 10, id,
            errors: [`${cup.provider}: no fixtures for this cup`],
          });
        }
        return send(200, applyDisplayLabels({
          id,
          leagueId: cup.id,
          provider: cup.provider,
          season: `${season}/${String((season + 1) % 100).padStart(2, '0')}`,
          name: cup.name,
          country: cup.country,
          logoUrl: body.leagues?.[0]?.logoUrl ?? cup.logoUrl ?? null,
          table: [],
          scorers: [],
          teams: body.teams ?? {},
          tableSource: 'none',
          scorersSource: 'none',
          rounds,
          notes: { table: NO_CUP_TABLE, ...(body.roundStats ? { rounds: body.roundStats } : {}) },
          errors: [],
          cached: Boolean(body.cached),
          stale: Boolean(body.stale),
          updatedAt: new Date().toISOString(),
        }));
      } catch (e) {
        const message = String(e && e.message ? e.message : e);
        if (/\b429\b/.test(message)) {
          return send(429, { error: 'provider rate limit reached, try again shortly', retryable: true, retryAfterSeconds: 60, id });
        }
        return send(503, { error: 'the cup could not be read just now, try again shortly', retryable: true, retryAfterSeconds: 10, id, errors: [`${cup.provider}: ${message}`] });
      }
    }

    // An id nothing knows is not a competition with no table. Answering 200 with an
    // empty table told a reader that the league has no standings, which is a claim about
    // the league rather than about the id. The app sends the catalogue's own ids (pa-,
    // go- prefixes) and the football-data codes unchanged, so those are the ones that
    // resolve; anything else is named back as unknown.
    {
      const raw = String(id ?? '');
      const catalogueId = /^(pa|go)-/.test(raw);
      const fdCode = Object.prototype.hasOwnProperty.call(CODES, raw);
      const egyptAlias = raw === 'egy';
      if (!catalogueId && !fdCode && !egyptAlias) {
        return send(404, {
          error: `unknown competition id: ${raw}`,
          id: raw,
          notes: { table: L(`مفيش بطولة بالمعرف ده: ${raw}`, `No competition has the id ${raw}`) },
        });
      }
    }

    const build = standingsNow({ id, provider, vendorId, part, season, force });
    build.then((r) => rememberStandings({ id, season, part }, r)).catch(() => {});
    // The table is what the reader came for. Give the scorers a short grace, then answer
    // with the table and the list we already had, rather than holding the screen for the
    // whole aggregation.
    let result = part === 'table'
      ? await Promise.race([build, sleep(STANDINGS_WAIT_MS).then(() => null)])
      : await Promise.race([build, sleep(SCORERS_PATIENCE_MS).then(() => null)]);
    let servedFromStore = false;
    if (!result && part !== 'table') {
      const last = await lastStandings({ id, season, part });
      if (last) { result = last; servedFromStore = true; }
    }
    if (!result) result = await Promise.race([build, sleep(STANDINGS_WAIT_MS).then(() => null)]);
    if (!result) {
      // The build carries on in the background; this answer says so instead of
      // holding the reader for the whole cold path.
      return send(503, {
        error: 'the table is being prepared just now, try again in a moment',
        retryable: true,
        retryAfterSeconds: 3,
        id,
        warming: true,
        notes: { table: STANDINGS_WARMING },
      });
    }

    // No table AND a source that failed is not "this competition has no table":
    // it is "try again in a moment". A 200 with an empty table made the app draw
    // "no table for this competition" on a cold start, which is a lie about a
    // league that has one.
    if (!result.table.length && result.failedTable) {
      return send(503, {
        error: 'the table could not be built just now, try again shortly',
        retryable: true,
        retryAfterSeconds: result.retryAfterSeconds || 5,
        id,
        errors: result.errors,
      });
    }

    return send(200, {
      id,
      leagueId: result.leagueId,
      provider: result.provider,
      season: `${season}/${String((season + 1) % 100).padStart(2, '0')}`,
      name: result.name,
      country: result.country,
      logoUrl: result.logoUrl,
      table: result.table,
      scorers: result.scorers,
      teams: result.teams,
      tableSource: result.tableSource,
      scorersSource: result.scorersSource,
      notes: result.notes,
      errors: result.errors,
      cached: result.cached,
      stale: result.stale || servedFromStore,
      ...(servedFromStore ? { scorersRetry: true } : {}),
      // The table answered but its scorer list was refused: the app says come
      // back rather than "this competition has no scorers".
      ...(result.scorersRetry ? { scorersRetry: true } : {}),
      updatedAt: new Date().toISOString(),
    });
  }

  if (url.pathname === '/api/team') {
    const teamId = (url.searchParams.get('id') ?? '').trim();
    const leagueId = (url.searchParams.get('league') ?? '').trim();
    if (!teamId) return send(400, { error: 'missing id' });
    if (!leagueId) return send(400, { error: 'missing league' });
    try {
      const card = await teamCard({ teamId, leagueId });
      if (card) {
        const ar = await arabicClubNameFor(card?.team?.name?.en ?? '');
        if (ar && card?.team?.name) card.team.name.ar = ar;
        persistPlayerArabicNames();
        // The league registers every player of every club with an Arabic name, a shirt
        // number and a position, and that registration is the authority on all three.
        // It is attached when the club is one the league covers, and its absence is not
        // an error: the card is complete without it.
        if (String(card?.team?.id ?? '').startsWith('pa-egy-') && card?.team?.name?.ar) {
          const squad = await leagueSquadForClub(card.team.name.ar).catch(() => null);
          if (squad?.players?.length) {
            card.squad = {
              source: 'egyptianproleague league service',
              club: squad.teamName,
              players: squad.players.map((p) => ({
                name: p.name,
                shirtNumber: p.shirtNumber,
                position: leaguePosition(p.position),
                country: p.country,
              })),
            };
          }
        }
        return send(200, applyDisplayLabels(card));
      }
      // No team found is two different answers: a competition we could not read
      // at all is "try again", and a competition that answered without this club
      // is "no such club". Telling a reader the club does not exist because the
      // vendor refused is the wrong sentence.
      const body = await teamLeagueBody(leagueId).catch(() => null);
      if (!Object.keys(body?.teams ?? {}).length) {
        // The competition could not be read, but the day may already carry this club and
        // its fixtures: that is a card, not an error.
        const fromDays = teamCardFromDays(teamId);
        if (fromDays) return send(200, applyDisplayLabels(fromDays));
        return send(503, { error: 'the club could not be read just now, try again shortly', retryable: true, retryAfterSeconds: 10 });
      }
      return send(404, { error: 'unknown team or competition' });
    } catch (e) {
      // A card is not worth failing whole: answer with the identity we can name
      // and empty sections, so the app can draw the club and say the rest is
      // coming rather than showing nothing.
      const known = await teamIdentity(teamId, leagueId);
      if (!known) {
        const fromDays = teamCardFromDays(teamId);
        if (fromDays) return send(200, applyDisplayLabels(fromDays));
        return send(503, { error: 'the club could not be read just now, try again shortly', retryable: true, retryAfterSeconds: 10 });
      }
      return send(200, {
        team: known,
        standing: null,
        nextMatch: null,
        lastMatches: [],
        topScorers: [],
        partial: true,
        note: L('بيانات النادي مش جاهزة دلوقتي، جرّب تاني بعد لحظات', 'The club’s details are not ready just now, try again in a moment'),
        updatedAt: new Date().toISOString(),
      });
    }
  }

  if (url.pathname === '/api/news') {
    // A dead feed is an empty tab, never an error page - and never an empty one either
    // while we hold the last items that arrived. The answer says which source is missing
    // instead of leaving the reader to guess why the tab is thin.
    const items = await newsItems({ force: url.searchParams.get('force') === '1' }).catch(() => []);
    // The Egyptian half of the tab is ours: today's fixtures and last night's
    // results, read from the same day cache the day screen uses. Each is a
    // section with its own note when it has nothing, so a missing section says
    // why instead of drawing an empty box.
    const todayDate = dayKey(new Date().toISOString(), DEFAULT_TZ);
    const yDate = new Date(Date.parse(`${todayDate}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const dayFor = (date) => dayCache
      .get(date, () => buildDayBody({ date, tz: DEFAULT_TZ }))
      .then((b) => applyDisplayLabels(withMonograms(b)))
      .catch(() => null);
    const [todayBody, yBody] = await Promise.all([dayFor(todayDate), dayFor(yDate)]);
    // The table and the scorers come from the same build the league screen uses, so
    // the tab and the league screen cannot disagree. A build that has not finished
    // says it is being prepared rather than showing an empty table as "no table".
    const standing = await Promise.race([
      standingsNow({ id: 'pa-egy', provider: '', vendorId: '', part: 'all', season: new Date().getFullYear(), force: false }).catch(() => null),
      sleep(8_000).then(() => null),
    ]);
    // The tab must not lose a table it had an hour ago because one build was slow.
    // The last good sections are kept in this process and in Postgres, and a slow
    // build is answered with them under a sentence saying they are being refreshed.
    if (standing?.table?.length) {
      lastStanding = { at: Date.now(), table: tableSection(standing), scorers: scorersSection(standing) };
      Promise.resolve(stageStore?.write('news:sections:v1', { ...lastStanding })).catch(() => {});
    }
    let held = lastStanding;
    if (!held) {
      const saved = await stageStore?.read('news:sections:v1').catch(() => null);
      if (saved?.body?.table?.rows?.length) held = saved.body;
    }
    const refreshing = { ar: 'بيتحدّث دلوقتي، وده آخر واحد وصل', en: 'Being refreshed just now; this is the last one that arrived' };
    const tableS = held?.table
      ? { ...held.table, ...(standing?.table?.length ? {} : { note: { ...(held.table.note ?? {}), ...refreshing } }) }
      : { id: 'egy-table', kind: 'table', title: { ar: 'جدول الدوري', en: 'The table' }, count: 0, rows: [], note: { ar: 'الجدول بيتجهز دلوقتي، جرّب تاني بعد لحظة', en: 'The table is being prepared just now; try again in a moment' } };
    const scorersS = held?.scorers
      ? { ...held.scorers, ...(standing?.table?.length ? {} : { note: { ...(held.scorers.note ?? {}), ...refreshing } }) }
      : { id: 'egy-scorers', kind: 'scorers', title: { ar: 'الهدافين', en: 'Top scorers' }, count: 0, rows: [], note: { ar: 'الهدافين بيتجهزوا دلوقتي، جرّب تاني بعد لحظة', en: 'The scorers are being prepared just now; try again in a moment' } };
    const sections = [
      ...egyptSections({ today: todayBody, todayDate, yesterday: yBody, yesterdayDate: yDate, tz: DEFAULT_TZ }),
      tableS,
      scorersS,
      { id: 'arab-world', kind: 'news', title: { ar: 'العرب والعالم', en: 'Arab and world' }, count: items.length, source: NEWS_SOURCE },
    ];
    if (items.length) {
      stageStore?.write('news:v1', { items, updatedAt: new Date().toISOString() }).catch(() => {});
      return send(200, { count: items.length, items, sources: [NEWS_SOURCE], sections, updatedAt: new Date().toISOString() });
    }
    const stored = await stageStore?.read('news:v1').catch(() => null);
    const kept = stored?.body?.items ?? [];
    return send(200, {
      count: kept.length,
      items: kept,
      sources: [NEWS_SOURCE],
      sections: sections.map((x) => (x.kind === 'news' ? { ...x, count: kept.length } : x)),
      ...(kept.length ? { stale: true, missingSources: [NEWS_SOURCE] } : { missingSources: [NEWS_SOURCE] }),
      note: L('مصدر الأخبار مش بيرد دلوقتي، ودي آخر الأخبار اللي وصلت', 'The news source is not answering just now; these are the last items that arrived'),
      updatedAt: stored?.body?.updatedAt ?? new Date().toISOString(),
    });
  }

  // A probe for one question: does ESPN carry a competition we do not map yet? The
  // server can reach ESPN and the box cannot, so the answer has to come from here. It
  // reads one scoreboard and reports what came back - no event bodies, no secrets.
  if (url.pathname === '/api/espn-probe') {
    // ?index=1 lists what ESPN's soccer index actually carries for a country, so a
    // question about a competition we do not map is answered from the index instead of a
    // guessed code.
    if (url.searchParams.get('index') === '1') {
      const want = String(url.searchParams.get('q') ?? '').trim().toLowerCase();
      try {
        const idx = await fetchSoccerIndex();
        const body = idx?.body ?? {};
        const leagues = (body?.sports ?? []).flatMap((sp) => sp?.leagues ?? []);
        const list = leagues.length ? leagues : (body?.leagues ?? body?.items ?? []);
        const rows = list.map((l) => ({ slug: l?.slug ?? null, name: l?.name ?? l?.displayName ?? null }));
        return send(200, {
          from: idx?.url ?? null,
          total: rows.length,
          matches: want ? rows.filter((r) => String(r.name ?? '').toLowerCase().includes(want)) : rows.slice(0, 40),
        });
      } catch (e) {
        return send(200, { error: String(e?.message ?? e) });
      }
    }
    const code = String(url.searchParams.get('code') ?? '').trim();
    const date = String(url.searchParams.get('date') ?? '').trim();
    if (!/^[a-z0-9.]+$/.test(code) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return send(400, { error: 'code and date (YYYY-MM-DD) required' });
    }
    try {
      const board = await fetchScoreboard({ code, date });
      const events = board?.events ?? [];
      return send(200, {
        code, date,
        leagues: (board?.leagues ?? []).map((l) => l?.name ?? null),
        events: events.length,
        sample: events.slice(0, 5).map((e) => ({
          name: e?.name ?? null,
          status: e?.status?.type?.state ?? null,
          detail: e?.status?.type?.detail ?? null,
        })),
      });
    } catch (e) {
      return send(200, { code, date, error: String(e?.message ?? e) });
    }
  }

  if (url.pathname === '/api/player') {
    const playerId = (url.searchParams.get('id') ?? '').trim();
    const leagueId = (url.searchParams.get('league') ?? '').trim();
    const debug = url.searchParams.get('debug') === '1';
    if (!playerId) return send(400, { error: 'missing id' });
    try {
      const card = await playerCard({ playerId, leagueId, debug });
      if (card) {
        // The league's registration is the authority on a player's position and shirt
        // number - the vendor has called a forward a goalkeeper - so it replaces the
        // vendor's word when the same Arabic name is registered at the same club, and
        // only then: an unmatched name keeps what the card already says.
        // Egypt: the player's own match list, from the lines we already read for the
        // scorer table - competition, date, opponent, goals, assists, cards and the
        // vendor's rating - and the totals we hold. A rating we compute is an average of
        // the matches we hold, said in those words with the count, never the player's
        // official season rating.
        if (String(card?.team?.id ?? '').startsWith('pa-egy-')) {
          const pm = await readEgyptMatches().catch(() => null);
          const rows = pm?.byPlayer?.[playerId];
          if (Array.isArray(rows) && rows.length) {
            const sorted = [...rows].sort((a, b) => String(b.kickoff ?? '').localeCompare(String(a.kickoff ?? '')));
            card.matches = sorted.map((r) => ({
              matchId: r.matchId,
              kickoff: r.kickoff,
              // Every row in this store is an Egyptian Premier League match: the
              // crawl reads one competition. A row stored before the competition was
              // carried says so here rather than showing an empty cell.
              competition: r.competition ?? L('الدوري المصري', 'Egyptian Premier League'),
              opponent: r.opponent ?? null,
              home: r.home === true,
              goals: r.goals ?? 0,
              assists: r.assists ?? 0,
              ...(r.yellow !== undefined ? { yellow: r.yellow } : {}),
              ...(r.red !== undefined ? { red: r.red } : {}),
              ...(r.rating !== undefined ? { rating: r.rating } : {}),
            }));
            card.matchesSource = { source: 'korva aggregation of PitchAPI match player lines', matches: sorted.length };
            const rated = sorted.filter((r) => Number.isFinite(r.rating));
            if (rated.length) {
              const avg = Math.round((rated.reduce((n, r) => n + r.rating, 0) / rated.length) * 10) / 10;
              card.seasonRating = {
                average: avg,
                matches: rated.length,
                label: L('متوسط تقييم المباريات اللي عندنا', 'Average of the matches we hold'),
                note: L('ده متوسط تقييم المباريات اللي عندنا في الدوري، مش تقييم رسمي للموسم', 'An average over the matches we hold, not an official season rating'),
              };
            }
            const totals = (await readEgyptAgg().catch(() => null))?.totals?.[playerId] ?? null;
            if (totals) {
              card.stats = {
                goals: totals.goals ?? 0,
                assists: totals.assists ?? 0,
                matches: totals.matches ?? 0,
                source: 'korva aggregation of PitchAPI match player lines',
              };
            }
            // The scorer list already takes the league's Arabic spelling for a player at
            // his club; the card did not, so the same player was "حسام غانم" on one
            // screen and "Hossam Ghanem" on another. Same merge, same rules: club and
            // goal count must agree, exactly one candidate, or the card keeps what it has.
            const cardName = String(card?.player?.name?.ar ?? '');
            if (!/[\u0600-\u06FF]/.test(cardName)) {
              // The scorer list is the one place that already agrees on a name, so the
              // card asks it rather than re-deriving: the same rows, the same official
              // merge, the same gate. Two screens that run the same pipeline cannot
              // disagree, which is the whole point of doing it this way.
              const aggState = await readEgyptAgg().catch(() => null);
              if (aggState?.totals) {
                // The list's own source, not the raw store: the league's page names
                // every scorer in Arabic, while the store can hold a short four-row
                // fallback that matches nobody. That difference is why the list said
                // حسام غانم and the card did not.
                let official = [];
                try { official = await leagueScorers(); } catch { official = (await stageStore?.read(EGYPT_KEY).catch(() => null))?.body?.scorers ?? []; }
                const all = toScorerRows(aggState.totals, { limit: 400 });
                const mine = all.filter((r) => String(r?.playerId ?? '') === String(playerId));
                if (mine.length) {
                  const rows = markNames(mine);
                  const beforeMerge = rows[0]?.name?.ar ?? null;
                  if (official.length) mergeOfficialNames(rows, official);
                  const afterMerge = rows[0]?.name?.ar ?? null;
                  const served = markUnconfirmedNames(rows);
                  const ar = String(served?.[0]?.name?.ar ?? '');
                  if (debug) {
                    // Why a card keeps a Latin name is not guessable from outside: the
                    // answer depends on which rows the merge saw. This says exactly that.
                    card.nameDebug = {
                      officialRows: official.length,
                      mine: mine.length,
                      goals: mine[0]?.goals ?? null,
                      teamId: mine[0]?.teamId ?? null,
                      teamName: mine[0]?.teamName ?? null,
                      beforeMerge,
                      afterMerge,
                      afterGate: served?.[0]?.name?.ar ?? null,
                      nameArSource: served?.[0]?.nameArSource ?? null,
                      nameScript: served?.[0]?.nameScript ?? null,
                    };
                  }
                  if (/[\u0600-\u06FF]/.test(ar)) {
                    // The script marker travels with the name: a card that says Arabic
                    // while still marked latin draws in the wrong font.
                    card.player.name = { ...(card.player.name ?? {}), ar, script: 'arabic' };
                    card.player.nameSource = 'league';
                  }
                }
              }
            }
          }
        }
        if (String(card?.team?.id ?? '').startsWith('pa-egy-') && card?.team?.name?.ar) {
          const arabicName = String(card?.player?.name?.ar ?? '').trim();
          if (/[\u0600-\u06FF]/.test(arabicName)) {
            const squad = await leagueSquadForClub(card.team.name.ar).catch(() => null);
            const hits = (squad?.players ?? []).filter((p) => p.name === arabicName);
            if (hits.length === 1) {
              const reg = hits[0];
              card.player.positionVendor = card.player.position ?? null;
              card.player.position = leaguePosition(reg.position) ?? card.player.position;
              card.player.positionSource = 'league';
              if (reg.shirtNumber != null) card.player.shirtNumber = reg.shirtNumber;
              card.player.registration = { source: 'egyptianproleague league service', club: squad.teamName, playerId: reg.playerId };
            }
          }
        }
        return send(200, card);
      }
      return send(404, { error: 'unknown player' });
    } catch (e) {
      const message = String(e && e.message ? e.message : e);
      if (/\b429\b/.test(message)) return send(429, { error: 'provider rate limit reached, try again shortly', retryable: true, retryAfterSeconds: 60 });
      return send(503, { error: 'the player could not be read just now, try again shortly', retryable: true, retryAfterSeconds: 10, detail: message });
    }
  }

  if (url.pathname === '/api/live') {
    const ids = (url.searchParams.get('matches') ?? url.searchParams.get('ids') ?? '')
      .split(',').map((x) => x.trim()).filter(Boolean).slice(0, 12);
    if (!ids.length) return send(400, { error: 'missing matches' });
    liveHub.track(ids);
    // A match the hub has never fetched answers "pending" until the next tick, which
    // can be half a minute of empty row on the screen a reader opens first when a
    // match is on. Fetch those inside a short budget; a slow vendor still gets the
    // old answer rather than a request that hangs.
    const cold = ids.filter((id) => liveHub.snapshot(id).pending);
    if (cold.length) {
      await Promise.race([
        Promise.all(cold.map((id) => liveHub.refreshNow(id).catch(() => null))),
        sleep(2500),
      ]);
    }
    const snapshots = ids.map((id) => liveHub.snapshot(id));
    // The league's own record for Egypt, on the same row the hub returns: the vendor can
    // say nothing while the league's clock runs, and the snapshot is what the live screen
    // draws. Forward only, minute only from the league's clock, no score it has not filled.
    const leagueMoves = await overlayEgyptMatches(snapshots, { now: Date.now() }).catch(() => null);
    return send(200, {
      updatedAt: new Date().toISOString(),
      // What the client should poll at. The server refreshes at the same
      // cadence, so polling faster only costs the phone's battery.
      pollAfterSeconds: 20,
      refreshSeconds: liveHub._config.intervalMs / 1000,
      matches: snapshots,
      ...(leagueMoves && (leagueMoves.moved.length || leagueMoves.minuteFilled.length || leagueMoves.behind.length || leagueMoves.error)
        ? { leagueStatus: { source: 'egyptianproleague league service', ...(leagueMoves.error ? { error: leagueMoves.error } : {}), ...(leagueMoves.moved.length ? { moved: leagueMoves.moved } : {}), ...(leagueMoves.minuteFilled.length ? { minuteFilled: leagueMoves.minuteFilled } : {}), ...(leagueMoves.behind.length ? { behind: leagueMoves.behind } : {}) } }
        : {}),
    });
  }

  if (url.pathname === '/api/match') {
    const id = (url.searchParams.get('id') ?? '').trim();
    if (!id) return send(400, { error: 'missing id' });
    // A cup match from ESPN. Its id carries the cup, so the competition does not
    // have to be guessed from a list: es-<cup id>-<event id>.
    const koCup = /^ko-/.test(id) ? CUPS.find((c) => c.provider === 'koorayoum' && id.startsWith(`ko-${c.id}-`)) : null;
    if (koCup) {
      try {
        return send(200, applyDisplayLabels(withMonograms(await koorayoumCupMatch(koCup, id))));
      } catch (e) {
        const message = String(e && e.message ? e.message : e);
        return send(503, { error: 'this cup match could not be read just now, try again shortly', retryable: true, retryAfterSeconds: 20, id, detail: message });
      }
    }
    const espnCup = /^es-/.test(id) ? CUPS.find((c) => c.provider === 'espn' && id.startsWith(`es-${c.id}-`)) : null;
    if (espnCup) {
      try {
        return send(200, applyDisplayLabels(withMonograms(await espnCupMatch(espnCup, id))));
      } catch (e) {
        const message = String(e && e.message ? e.message : e);
        // A cup that cannot be read shows nothing rather than an empty shell.
        return send(503, { error: 'this cup match could not be read just now, try again shortly', retryable: true, retryAfterSeconds: 15, id, detail: message });
      }
    }
    // The match id carries the competition it belongs to (pa-l_4DWyTT-m_...), so a
    // caller that does not name one - the day screen tapping a fixture - still gets
    // the competition's own name instead of a blank header. Nothing is guessed: the
    // prefix is the vendor league id the fixture was served under.
    const leagueIdParam = (url.searchParams.get('league') ?? '').trim();
    const leagueId = leagueIdParam || (() => {
      const at = id.indexOf('-m_');
      return /^pa-/.test(id) && at > 3 ? id.slice(0, at) : '';
    })();
    const force = url.searchParams.get('force') === '1';
    const hit = matchDetailCache.get(id);
    // A finished match never changes again; a live one changes every minute.
    // A finished match with a timeline never changes, so it is cached six hours.
    // A finished match WITHOUT one must not be: ESPN can miss a fixture once and
    // answer the next time, and caching that miss for six hours is what made the
    // timeline vanish on the live server while the same code worked a minute
    // later. Two minutes, then try again.
    // A finished match never changes again: score, scorers, statistics, lineups,
    // form and head to head are settled at the whistle. It is cached for a week,
    // which is why opening one is a memory read and not a vendor round trip.
    // A finished match WITHOUT a timeline is the exception: a provider can miss
    // a fixture once and answer the next time, so that miss is re-tried after two
    // minutes. Live and scheduled matches are not cached beyond a minute because
    // they genuinely change.
    const noTimeline = hit?.body?.timelineSource === 'none';
    const finished = hit?.body?.meta?.status === 'finished';
    const ttl = finished && !noTimeline ? 7 * 24 * 60 * 60_000 : noTimeline ? 2 * 60_000 : 60_000;
    if (hit && !force && Date.now() - hit.at < ttl) return send(200, applyDisplayLabels(withMonograms({ ...hit.body, cached: true })));
    try {
      const body = await fillLineupArabic(await buildMatchDetail({ id, leagueId, key: KEY, pitchKey: PITCH_KEY, gate: fdGate, seasonCache, pitchCache, pitchSeasonCache }));
      // A body built around a vendor refusal is not data. Serving it as one would
      // turn "try again in a minute" into "these clubs never met", and storing it
      // would make that permanent. The last good body wins; with none, the answer
      // is a retryable error so the app tries again.
      if (body.transient) {
        if (hit) return send(200, applyDisplayLabels(withMonograms({ ...hit.body, stale: true, cached: true })));
        // A page we built and stored earlier is better than "try again shortly" for a match
        // the reader may have opened minutes ago: the body is kept in the database for
        // exactly this case, when the vendor's minute has run out.
        const savedBody = await stageStore?.read(`match:v1:${id}`).catch(() => null);
        if (savedBody?.body) {
          return send(200, applyDisplayLabels(withMonograms({ ...savedBody.body, stale: true, cached: true, storedAt: savedBody.updatedAt })));
        }
        return send(429, {
          error: 'the source is busy just now, try again shortly',
          retryable: true,
          retryAfterSeconds: 30,
        });
      }
      matchDetailCache.set(id, { at: Date.now(), body });
      // A warmed match is a match we hold: its cards and ratings go into the player
      // match list exactly as they would if a reader had opened it.
      await recordEgyptMatchDetail(id, body).catch(() => null);
      // Kept in the database, so a rate-limited minute later can still answer with the page
      // we built. Only a body with something in it is stored.
      if (body?.fixture || (body?.detail?.events ?? []).length) {
        stageStore?.write(`match:v1:${id}`, body).catch(() => {});
      }
      // What this match says about its own matchday heads its row in every list.
      rememberMatchday(id, body?.meta?.matchday ?? body?.fixture?.round ?? null);
      // The table tab costs the app no request at all: the match payload carries
      // the competition's table from the same resolver /api/standings uses. The
      // resolver is normally warm from the league or day screen the reader came
      // from, and a cold one gets a short budget here rather than making the tab
      // ask and show "being prepared".
      await fillFormationArabic(body);
      await fillEventsArabic(body);
      // A competition the provider did not name is named from the catalogue, which is
      // where every other screen takes its Arabic league names from. An unknown id
      // stays empty rather than becoming a made-up name.
      if (leagueId && !(body.competition?.ar || body.competition?.en)) {
        try {
          const catalogue = await Promise.race([catalogueCache.get(), sleep(800).then(() => [])]).catch(() => []);
          const bare = String(leagueId).replace(/^pa-/, '');
          const row = (catalogue ?? []).find((e) => e.id === leagueId || e.vendorId === leagueId || e.vendorId === bare || e.feedId === leagueId);
          if (row?.name?.ar || row?.name?.en) body.competition = row.name;
        } catch { /* an unnamed competition stays unnamed */ }
      }
      if (leagueId) {
        try {
          const st = await Promise.race([
            resolveStandings({ id: leagueId, part: 'table', season: new Date().getFullYear() }),
            sleep(1200).then(() => null),
          ]);
          if (st?.table?.length) {
            body.standings = { ...(body.standings ?? {}), [leagueId]: st.table };
            body.standingsSource = { ...(body.standingsSource ?? {}), [leagueId]: { table: st.tableSource ?? 'computed' } };
            if (st.notes && Object.keys(st.notes).length) body.standingsNotes = { ...(body.standingsNotes ?? {}), [leagueId]: st.notes };
            if (typeof st.tableMatches === 'number') body.standingsMatches = { ...(body.standingsMatches ?? {}), [leagueId]: st.tableMatches };
          // Where the two clubs sit before kick-off. The table is already in the
          // payload; a reader should not have to find their rows to know that this
          // is third against eleventh. Absent when the table has no row for a club,
          // so the app hides the field rather than printing a rank it made up.
          const posOf = (id) => {
            const idx = st.table.findIndex((r) => String(r?.teamId) === String(id));
            return idx >= 0 ? (st.table[idx]?.position ?? idx + 1) : null;
          };
          const homePos = posOf(body.fixture?.homeId ?? body.detail?.match?.homeId);
          const awayPos = posOf(body.fixture?.awayId ?? body.detail?.match?.awayId);
          if (homePos !== null || awayPos !== null) {
            body.tablePosition = { [leagueId]: { home: homePos, away: awayPos } };
          }
          } else {
            body.standingsPending = true;
          }
        } catch { body.standingsPending = true; }
      }
      // Egypt's status on the match page comes from the league's own record, on the
      // same forward-only rule the day feed uses: the card, the row and the live screen
      // must not disagree about whether the ball is rolling. The league's minute is
      // taken only while its clock runs, and its score only when it filled both numbers.
      if (String(id).startsWith('pa-egy-')) {
        // Opening a match is what fills its cards and ratings in the player match list.
        await recordEgyptMatchDetail(id, body).catch(() => null);
      }
      if (String(id).startsWith('pa-egy-') && body?.fixture) {
        const row = { ...body.fixture, leagueId: body.fixture.leagueId ?? leagueId };
        const moves = await overlayEgyptMatches([row], { teams: body.teams ?? {}, now: Date.now() }).catch(() => null);
        if (moves && (moves.moved.length || moves.minuteFilled.length)) {
          body.fixture = {
            ...body.fixture,
            status: row.status,
            ...(row.minute != null ? { minute: row.minute, minuteComputed: false, minuteSource: 'league' } : {}),
            ...(row.homeScore != null ? { homeScore: row.homeScore, awayScore: row.awayScore, scoreSource: row.scoreSource } : {}),
            ...(row.leagueStatus ? { leagueStatus: row.leagueStatus } : {}),
          };
          if (row.status === 'live' || row.status === 'ht') delete body.fixture.startedWaiting;
          body.leagueStatus = {
            source: 'egyptianproleague league service',
            ...(moves.moved.length ? { moved: moves.moved } : {}),
            ...(moves.minuteFilled.length ? { minuteFilled: moves.minuteFilled } : {}),
            ...(moves.behind.length ? { behind: moves.behind } : {}),
          };
        }
      }
      return send(200, applyDisplayLabels(withMonograms(body)));
    } catch (e) {
      const message = String(e && e.message ? e.message : e);
      // The provider's own rate limit is not a broken server: it is "come back
      // in a minute", and it answers like one so the app can say so.
      // A rate limit is "come back in a minute", never a stored fact - and if we
      // already hold a good body for this match, the reader gets that instead of
      // an error.
      if (/\b429\b/.test(message)) {
        if (hit) return send(200, applyDisplayLabels(withMonograms({ ...hit.body, stale: true, cached: true })));
        return send(429, {
          error: 'provider rate limit reached, try again shortly',
          retryable: true,
          retryAfterSeconds: 60,
        });
      }
      // A failure after a good read is worth saying out loud, with the last
      // good body attached, rather than an empty match screen.
      if (hit) return send(200, applyDisplayLabels(withMonograms({ ...hit.body, stale: true })));
      return send(502, { error: message });
    }
  }
  if (url.pathname !== '/api/dataset') return send(404, { error: 'not found' });
  if (!KEY) return send(503, { error: 'server has no FOOTBALL_DATA_KEY configured' });

  try {
    const body = await footballData();
    // A build that could not reach some competitions still answers 200 - the
    // competitions that worked are worth showing - but it says so in `errors`
    // instead of returning an empty feed with errors: null.
    return send(200, applyDisplayLabels(withMonograms(body)));
  } catch (e) {
    return send(502, { error: String(e && e.message ? e.message : e) });
  }
});


/**
 * Warm the match cache from the last few days of finished fixtures.
 *
 * A finished match's detail cannot change, so the only cost is the first read.
 * This pass pays it at boot, a few matches at a time, so the first person to open
 * a match from yesterday finds it already built. It never blocks the server: the
 * listen callback returns immediately and the pass runs behind it.
 */
async function warmFinishedDetails({ days = 2, cap = 20, dayGapMs = 70_000, gapMs = 8_000 } = {}) {
  const tz = DEFAULT_TZ;
  const ids = new Map();
  for (let i = 0; i < days; i += 1) {
    // One day at a time, spaced out. A day build is six football-data requests
    // for the big five, so three of them back to back is the burst that used to
    // empty the shared budget before a single reader arrived.
    if (i > 0) await sleep(dayGapMs);
    const date = new Date(Date.now() - i * 24 * 60 * 60_000).toISOString().slice(0, 10);
    try {
      // The same builder the route serves, so a warmed day is the day the reader
      // gets: a second loader here meant the warm copy was missing whatever the
      // route had added, and the first real request rebuilt it anyway.
      const body = await dayCache.get(date, () => buildDayBody({ date, tz }), { force: true });
      for (const m of body.matches ?? []) {
        if (m.status === 'finished' && m.id && !matchDetailCache.has(m.id)) ids.set(m.id, m.leagueId ?? '');
        if (ids.size >= cap) break;
      }
    } catch { /* a day that will not build costs nothing here */ }
    if (ids.size >= cap) break;
  }
  if (!ids.size) return 0;
  let built = 0;
  let stop = false;
  // One at a time, with a gap. Each finished match costs one football-data
  // request plus the two club match lists the form strip is built from, so a
  // pair in flight was three requests landing together; sequential with a gap
  // keeps the pass under the shared window without ever failing on it.
  for (const [id, leagueId] of [...ids.entries()].slice(0, cap)) {
    if (stop || matchDetailCache.has(id)) continue;
    try {
      const body = await fillLineupArabic(await buildMatchDetail({ id, leagueId, key: KEY, pitchKey: PITCH_KEY, gate: warmGate, seasonCache, pitchCache, pitchSeasonCache }));
      // The warm body is the one a reader gets on a cache hit, and a cache hit
      // skips the request path's fills: without this the warm matches would be the
      // only ones drawing Latin names in an Arabic screen.
      await fillFormationArabic(body);
      await fillEventsArabic(body);
      matchDetailCache.set(id, { at: Date.now(), body });
      // Kept in the database, so a rate-limited minute later can still answer with the page
      // we built. Only a body with something in it is stored.
      if (body?.fixture || (body?.detail?.events ?? []).length) {
        stageStore?.write(`match:v1:${id}`, body).catch(() => {});
      }
      // What this match says about its own matchday heads its row in every list.
      rememberMatchday(id, body?.meta?.matchday ?? body?.fixture?.round ?? null);
      built += 1;
    } catch (e) {
      // Warm-up must never eat the shared football-data budget a reader is
      // waiting on: a rate-limit answer ends the pass, and the rest is warmed on
      // the next boot or built on demand.
      if (/\b429\b/.test(String(e?.message ?? e))) stop = true;
    }
    if (!stop) await sleep(gapMs);
  }
  console.log(`[warm] match cache: ${built} finished matches prebuilt of ${ids.size} seen`);
  return built;
}
/**
 * The eight competitions the app opens, filled one at a time after boot.
 *
 * Seven seconds between them keeps the shared football-data budget under its
 * cap while the warm pass runs behind the listener, so a reader arriving in the
 * middle is served from memory or the database rather than refused.
 */
const SCORER_WARM = [
  { id: 'pl', provider: 'football-data', vendorId: 'pl' },
  { id: 'pd', provider: 'football-data', vendorId: 'pd' },
  { id: 'bl1', provider: 'football-data', vendorId: 'bl1' },
  { id: 'fl1', provider: 'football-data', vendorId: 'fl1' },
  { id: 'cl', provider: 'football-data', vendorId: 'cl' },
  { id: 'pa-egy', provider: 'pitchapi', vendorId: 'l_46aZMC' },
  { id: 'pa-ksa', provider: 'pitchapi', vendorId: 'l_0Lpz1f' },
  { id: 'pa-l_0bfbkO', provider: 'pitchapi', vendorId: 'l_0bfbkO' },
];

async function warmScorers() {
  const season = new Date().getFullYear();
  let filled = 0;
  for (const c of SCORER_WARM) {
    try {
      const res = await resolveStandings({ ...c, part: 'scorers', season, teams: {} });
      if (res?.scorers?.length) filled += 1;
    } catch { /* a competition that refuses is tried again on the next boot */ }
    await sleep(7000);
  }
  console.log(`[warm] scorers: ${filled} of ${SCORER_WARM.length} competitions filled`);
  return filled;
}

// Egypt's scorer crawl: a few matches every couple of minutes, off the request path.
// It resumes from Postgres, so a deploy costs it nothing but the pause.
if (PITCH_KEY && stageStore) {
  setTimeout(() => { runEgyptAggregation().catch(() => {}); }, 20_000);
  setInterval(() => { runEgyptAggregation().catch(() => {}); }, 120_000);
  // Cards and ratings for the whole season, in the quiet hours only.
  setTimeout(() => { runEgyptDetailPass().catch(() => {}); }, 90_000);
  setInterval(() => { runEgyptDetailPass().catch(() => {}); }, 120_000);
}

// Today and the two days after it, built before anyone opens them. The first tap on
// اليوم in the morning is the one a cache cannot answer yet; this fills it.
/**
 * The clubs a reader is most likely to tap, built before he taps them.
 *
 * A club card costs several vendor calls the first time, and the free host restarts
 * often, so the first tap after a restart waited four or five seconds. Only today's
 * Egyptian league clubs are warmed: that is the competition this app is for, and
 * warming every club of every competition at boot is the burst that trips a rate
 * limit. The card cache holds ten minutes, so the work is still worth having when
 * somebody taps.
 */
async function warmTeamCards() {
  try {
    const today = dayWarmDates(DEFAULT_TZ, 1)[0];
    const day = await dayCache.get(today, () => buildDayBody({ date: today, tz: DEFAULT_TZ }));
    // Every club playing today, in every competition - not only the Egyptian ones.
    // The launch day is a Premier League day as much as an Egyptian one, and a card
    // that is cold is the same four seconds whichever league the club is in.
    const work = [];
    for (const comp of day.competitions ?? []) {
      for (const m of comp.matches ?? []) {
        for (const teamId of [m.homeId, m.awayId]) {
          // The competition the day drew the club under is the league the club card
          // route wants: a football-data club id carries no league of its own.
          if (teamId) work.push({ teamId, leagueId: String(comp.id) });
        }
      }
    }
    const seen = new Set();
    const targets = work.filter(({ teamId }) => {
      if (seen.has(teamId)) return false;
      seen.add(teamId);
      return true;
    }).slice(0, 60);
    // Three at a time: a club card is several vendor calls, and sixty of them in
    // parallel is the burst that gets an account rate-limited. Spaced this way the
    // whole day is built in about a minute, behind the day warmer.
    await mapLimit(targets, 3, async ({ teamId, leagueId }) => {
      const card = await teamCard({ teamId, leagueId }).catch(() => null);
      // The club's Arabic name is what a live row prints, and the live loop never
      // calls the network for one. Resolving it here, once, makes a live row read
      // Arabic on the first tap instead of a Latin club name.
      if (card?.team?.name?.en) await arabicClubNameFor(card.team.name.en).catch(() => null);
      return null;
    });
    persistPlayerArabicNames();
  } catch { /* a warm pass that fails costs nothing */ }
}

setTimeout(() => { warmDayCache().catch(() => {}); }, 30_000);
// The day warmer builds four dates with twenty seconds between them, so chaining the
// club cards behind it put them more than two minutes after boot - longer than a reader
// takes to tap a crest. They run on their own clock instead, after the first day build
// has had the gate to itself.
setTimeout(() => { warmTeamCards().catch(() => {}); }, 75_000);
setInterval(() => { warmDayCache().catch(() => {}); }, 10 * 60_000);
server.listen(PORT, () => {
  console.log(`vortex feed server on :${PORT} (vendor key ${KEY ? 'set' : 'NOT set'})`);
  // The first reader after a restart must not pay for the whole assembly. The stored day
  // for today goes into memory at once - a database read, milliseconds - and the rebuild
  // runs behind it, so a cold process answers the home screen with a real day instead of
  // holding the request for sixteen seconds.
  // The competition list is the app's first call and the picker's only call: warming it
  // here means the first reader after a restart does not meet a cold vendor fetch.
  catalogueCache.get().catch((e) => console.warn('[seed] catalogue:', e?.message ?? e));
  const todayForSeed = dayKey(new Date().toISOString(), DEFAULT_TZ);
  dayCache.get(todayForSeed, () => buildDayBody({ date: todayForSeed, tz: DEFAULT_TZ }))
    .catch((e) => console.warn('[seed] day cache:', e?.message ?? e));
  // Behind the listen: the server answers immediately, the warm-up follows.
  setTimeout(() => { warmFinishedDetails().catch((e) => console.warn('[warm] failed:', e?.message ?? e)); }, 1500);
  // The round index goes into the database on the first boot after a cold one.
  warmStageIndexes();
  // The Egypt scorer list is read from the store now, so the one build that fills it
  // runs here instead of inside a reader's request.
  warmEgyptScorers();
  // Matchdays learned before this restart, so a list keeps its headings.
  loadMatchdays().catch(() => {});
  // A short scorers list is retried on its own clock, not on a reader's request.
  setTimeout(() => { retryEgyptScorersWhenShort().catch(() => {}); }, 60_000);
  setInterval(() => { retryEgyptScorersWhenShort().catch(() => {}); }, 10 * 60_000).unref?.();
  // Faces first: the first reader of a scorers list must not be the one paying
  // for twenty Wikipedia lookups.
  warmScorerPhotoCache().catch((e) => console.warn('[warm] portraits failed:', e?.message ?? e));
  warmPlayerArabicNames().catch((e) => console.warn('[warm] arabic names failed:', e?.message ?? e));
  // Then the scorers themselves, one competition at a time. Each fill costs a
  // football-data request against an account budget of ten a minute, so a cold
  // start that asked for all eight at once answered with empty lists for most of
  // them. Paced here, they are all in memory and in the database a minute after
  // boot, and a reader never sees the cold state.
  setTimeout(() => { warmScorers().catch((e) => console.warn('[warm] scorers failed:', e?.message ?? e)); }, 5000);
});
