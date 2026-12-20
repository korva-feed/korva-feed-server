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
 *   GET /api/day?date=&tz=    -> one calendar day across every competition the
 *                                server can serve, grouped by competition in
 *                                display order, assembled once per cache window
 *                                (60s). The app renders a full day in one call.
 */
import http from 'node:http';
import { buildPitchDataset, createCache, fetchPitchLeague } from './pitchapi.mjs';
import { buildGoalDataset, createCache as createGoalCache, fetchFixtures as goalFixtures, fetchLive as goalLive } from './goalapi.mjs';
import { buildCatalogue, createCatalogueCache, fetchPitchLeagues, fetchGoalLeagues } from './catalogue.mjs';
import { buildDay, nextMatchday, createDayCache, mapLimit, partsFromDataset, DEFAULT_TZ } from './dayfeed.mjs';
import { DAY_LEAGUES_DEFAULT, dayLeagues, dayPriority, DAY_LEAGUE_CAP } from './day-leagues.mjs';
import { AR_CLUBS } from './club-names.mjs';
import { normName } from './norm.mjs';
import { fetchLeagueById } from './pitchapi.mjs';
import { mapLeague as mapPitchLeague } from './pitchapi.mjs';
import { mapLeague as mapGoalLeague, mapStandings as mapGoalStandings, fetchFixturesById, fetchStandingsById } from './goalapi.mjs';
import { LEAGUES as GOAL_LEAGUES } from './goalapi.mjs';
import { LEAGUES as PITCH_LEAGUES } from './pitchapi.mjs';
import {
  mapFdStandings, mapFdScorers, mapGoalTable, mapGoalScorers, fetchGoalTopScorers,
  createStandingsCache, createGate,
} from './standings.mjs';

const KEY = process.env.FOOTBALL_DATA_KEY ?? '';
const PITCH_KEY = process.env.PITCHAPI_KEY ?? '';
const GOAL_KEY = process.env.GOAL_API_KEY ?? '';
const PORT = Number(process.env.PORT ?? 8787);
const CACHE_MS = 60_000;
const BASE = 'https://api.football-data.org/v4';

const CODES = { pl: 'PL', pd: 'PD', sa: 'SA', bl1: 'BL1', fl1: 'FL1', cl: 'CL' };
const NAMES = {
  pl: { ar: 'الدوري الإنجليزي', en: 'Premier League' },
  pd: { ar: 'الدوري الإسباني', en: 'La Liga' },
  sa: { ar: 'الدوري الإيطالي', en: 'Serie A' },
  bl1: { ar: 'الدوري الألماني', en: 'Bundesliga' },
  fl1: { ar: 'الدوري الفرنسي', en: 'Ligue 1' },
  cl: { ar: 'دوري أبطال أوروبا', en: 'Champions League' },
};
/** Every competition needs its country: the app header shows one, and a blank
 *  reads as missing data next to the other providers' filled-in labels. */
const COUNTRIES = {
  pl: { ar: 'إنجلترا', en: 'England' },
  pd: { ar: 'إسبانيا', en: 'Spain' },
  sa: { ar: 'إيطاليا', en: 'Italy' },
  bl1: { ar: 'ألمانيا', en: 'Germany' },
  fl1: { ar: 'فرنسا', en: 'France' },
  cl: { ar: 'أوروبا', en: 'Europe' },
};
const L = (ar, en) => ({ ar, en });
const status = (s) =>
  s === 'IN_PLAY' ? 'live' : s === 'PAUSED' ? 'ht' : s === 'FINISHED' ? 'finished'
  : s === 'POSTPONED' || s === 'SUSPENDED' ? 'postponed' : 'upcoming';

let cache = { at: 0, body: null };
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

async function get(path) {
  const res = await fetch(`${BASE}${path}`, { headers: { 'X-Auth-Token': KEY } });
  if (!res.ok) throw new Error(`vendor ${res.status}`);
  return res.json();
}

async function buildDataset() {
  const from = new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 10);
  const to = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
  const leagues = [];
  const teams = {};
  const matches = [];
  const details = {};
  const standings = {};
  const scorers = {};

  await Promise.all(Object.entries(CODES).map(async ([id, code]) => {
    leagues.push({
      id, name: NAMES[id], country: COUNTRIES[id] ?? L('', ''), short: code,
      color: '#121722', colorAlt: '#B7FF3C', freeFeed: true,
    });
    try {
      const [ms, table] = await Promise.all([
        get(`/competitions/${code}/matches?dateFrom=${from}&dateTo=${to}`),
        get(`/competitions/${code}/standings?season=${new Date().getFullYear()}`).catch(() => null),
      ]);
      for (const m of ms.matches ?? []) {
        const homeId = `${id}-${m.homeTeam.id}`;
        const awayId = `${id}-${m.awayTeam.id}`;
        for (const [tid, t] of [[homeId, m.homeTeam], [awayId, m.awayTeam]]) {
          teams[tid] = {
            id: tid, leagueId: id, name: L(AR_CLUBS[normName(t.name)] ?? t.name, t.name), short: t.tla ?? t.name.slice(0, 3),
            city: L('', ''), colors: ['#2A3140', '#121722'],
            stadium: L(m.venue ?? '', m.venue ?? ''), founded: 0, coach: L('', ''),
          };
        }
        const st = status(m.status);
        const match = {
          id: `fd-${m.id}`, leagueId: id, homeId, awayId, kickoff: m.utcDate, status: st,
          minute: m.minute ?? undefined,
          homeScore: st === 'upcoming' ? null : m.score.fullTime.home,
          awayScore: st === 'upcoming' ? null : m.score.fullTime.away,
          round: L(`الجولة ${m.matchday ?? ''}`, `Matchday ${m.matchday ?? ''}`),
          venue: L(m.venue ?? '', m.venue ?? ''),
        };
        matches.push(match);
        details[match.id] = { events: [], stats: null, lineups: null, h2h: [], ratings: [] };
      }
      const rows = table?.standings?.[0]?.table;
      if (rows) {
        standings[id] = rows.map((r) => ({
          teamId: `${id}-${r.team.id}`, played: r.playedGames, won: r.won, drawn: r.draw, lost: r.lost,
          gf: r.goalsFor, ga: r.goalsAgainst, points: r.points,
          form: (r.form ?? '').split(',').filter(Boolean).slice(-5),
        }));
      }
      scorers[id] = [];
    } catch {
      /* one competition failing must not empty the whole feed */
    }
  }));

  return {
    leagues, teams, matches, details, standings, scorers,
    players: {}, news: [],
    updatedAt: new Date().toISOString(),
    source: 'football-data.org',
  };
}

/**
 * One competition by vendor id, cached 5 minutes, used by /api/league and by the
 * day assembler's on-demand list. Both providers are normalised to the same
 * dataset shape so a day can mix them.
 */
async function leagueBody(provider, vendorId, def) {
  const key = `${provider}:${vendorId}`;
  const hit = leagueCache.get(key);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.body;
  let body;
  if (provider === 'pitchapi') {
    const raw = await fetchLeagueById(vendorId, PITCH_KEY);
    const part = mapPitchLeague(vendorId, raw, Date.now(), def);
    body = { leagues: [part.league], teams: part.teams, matches: part.matches, details: part.details, standings: { [part.league.id]: part.standings }, scorers: { [part.league.id]: [] }, players: {}, news: [], updatedAt: new Date().toISOString(), source: 'pitchapi' };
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
  leagueCache.set(key, { at: Date.now(), body });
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

const dayCache = createDayCache({ ttlMs: 60_000 });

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

const standingsCache = createStandingsCache({ ttlMs: 10 * 60_000 });
const fdGate = createGate({ limit: 8, windowMs: 60_000 });

const NO_TABLE = L('مفيش جدول ترتيب متاح للبطولة دي', 'No table is available for this competition');
const NO_SCORERS = L('قايمة الهدافين مش متاحة للبطولة دي', 'No scorers list is available for this competition');
const COMPUTED_TABLE = L('الجدول محسوب من نتايج الماتشات', 'Table computed from the results in the feed');

/** The ids the app already draws a competition with, resolved to its provider. */
const FEED_TARGETS = {
  'pa-egy': { provider: 'pitchapi', vendorId: 'l_46aZMC', key: 'egy', name: L('الدوري المصري', 'Egyptian Premier League'), country: L('مصر', 'Egypt') },
  'go-ksa': { provider: 'goalapi', vendorId: 'cmr77dvw600b9rx06euixf818', key: 'ksa', name: L('دوري روشن السعودي', 'Saudi Pro League'), country: L('السعودية', 'Saudi Arabia') },
  'go-egy': { provider: 'goalapi', vendorId: 'cmr77dwd000irrx06go0ax033', key: 'egy', name: L('الدوري المصري', 'Egyptian Premier League'), country: L('مصر', 'Egypt') },
};

/** Official tables first, then computed ones. */
const PROVIDER_RANK = { 'football-data': 0, goalapi: 1, pitchapi: 2 };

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
    if (out.some((x) => x.provider === c.provider && x.vendorId === c.vendorId)) return;
    out.push(c);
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
  if (feed) push({ ...feed });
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

  return out.sort((a, b) => (PROVIDER_RANK[a.provider] ?? 9) - (PROVIDER_RANK[b.provider] ?? 9));
}

/** One competition's table, cached, from the provider that owns it. */
async function standingsTable(cand, season, force) {
  return standingsCache.get(`table:${cand.provider}:${cand.vendorId}:${season}`, async () => {
    if (cand.provider === 'football-data') {
      const code = cand.code ?? CODES[cand.key];
      await fdGate();
      const body = await get(`/competitions/${code}/standings?season=${season}`);
      return { ...mapFdStandings(cand.key, body, cand.country), tableSource: 'official' };
    }
    if (cand.provider === 'goalapi') {
      const rows = await fetchStandingsById(cand.vendorId, GOAL_KEY);
      return { ...mapGoalTable(cand.key, rows, defOf(cand), cand.country), tableSource: 'official' };
    }
    // PitchAPI: no standings endpoint, so the table is the one its adapter
    // computes from finished fixtures.
    const body = await leagueBody('pitchapi', cand.vendorId, defOf(cand));
    const leagueId = body.leagues?.[0]?.id;
    return { table: body.standings?.[leagueId] ?? [], teams: body.teams ?? {}, tableSource: 'computed' };
  }, { force });
}

/** One competition's top scorers. PitchAPI publishes none, so it is skipped. */
async function standingsScorers(cand, season, teams, force) {
  return standingsCache.get(`scorers:${cand.provider}:${cand.vendorId}:${season}`, async () => {
    const own = { ...teams };
    if (cand.provider === 'football-data') {
      const code = cand.code ?? CODES[cand.key];
      await fdGate();
      const body = await get(`/competitions/${code}/scorers?season=${season}&limit=20`);
      return { scorers: mapFdScorers(cand.key, body, own, cand.country), teams: own, scorersSource: 'official' };
    }
    const raw = await fetchGoalTopScorers(cand.vendorId, GOAL_KEY);
    return { scorers: mapGoalScorers(cand.key, raw, own, cand.country), teams: own, scorersSource: 'official' };
  }, { force });
}

async function footballDataParts() {
  if (!KEY) return [];
  if (!cache.body || Date.now() - cache.at > CACHE_MS) {
    cache = { at: Date.now(), body: await buildDataset() };
  }
  return partsFromDataset(cache.body, 'football-data.org', true);
}

async function arabParts() {
  const out = [];
  if (PITCH_KEY) {
    try {
      out.push(...partsFromDataset(await buildPitchDataset(PITCH_KEY, { keys: ['egy'], cache: pitchStore }), 'pitchapi'));
    } catch (e) {
      out.push({ id: 'egy', name: L('الدوري المصري', 'Egyptian Premier League'), country: L('مصر', 'Egypt'), provider: 'pitchapi', matches: [], teams: {}, error: String(e.message ?? e) });
    }
  }
  if (GOAL_KEY) {
    try {
      out.push(...partsFromDataset(await buildGoalDataset(GOAL_KEY, { keys: ['ksa'], cache: goalStore }), 'goalapi'));
    } catch (e) {
      out.push({ id: 'ksa', name: L('السعودية', 'Saudi Arabia'), country: L('السعودية', 'Saudi Arabia'), provider: 'goalapi', matches: [], teams: {}, error: String(e.message ?? e) });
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

async function extraParts() {
  return mapLimit(DAY_LIST, 3, async (x) => {
    const def = {
      key: x.vendorId, id: x.vendorId, season: '2026/2027',
      name: x.name, country: x.country, logoUrl: x.logoUrl,
      short: String(x.name?.en ?? x.vendorId).replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'LG',
      color: '#121722', colorAlt: '#B7FF3C',
    };
    try {
      const body = await leagueBody(x.provider, x.vendorId, def);
      return partsFromDataset(body, x.provider)[0];
    } catch (e) {
      // Not reachable right now: reported, and absent from the day.
      return { id: x.vendorId, name: def.name, country: def.country, provider: x.provider, matches: [], teams: {}, error: String(e.message ?? e) };
    }
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  // The web build is served from a different origin, so every answer carries the
  // CORS headers, and a preflight is answered here instead of falling through to
  // a route handler.
  const CORS = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET,OPTIONS',
    'access-control-allow-headers': 'content-type,accept',
    'access-control-max-age': '86400',
  };
  const send = (code, body) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', ...CORS });
    res.end(JSON.stringify(body));
  };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }

  if (url.pathname === '/health') {
    return send(200, {
      ok: true,
      feed: KEY ? 'configured' : 'missing FOOTBALL_DATA_KEY',
      pitchapi: PITCH_KEY ? 'configured' : 'missing PITCHAPI_KEY',
      goalapi: GOAL_KEY ? 'configured' : 'missing GOAL_API_KEY',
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
    const provider = url.searchParams.get('provider') ?? '';
    const vendorId = url.searchParams.get('id') ?? '';
    const en = url.searchParams.get('name') ?? vendorId;
    const ar = url.searchParams.get('ar') ?? en;
    const countryEn = url.searchParams.get('country') ?? '';
    if (!vendorId) return send(400, { error: 'missing id' });
    if (provider === 'pitchapi' && !PITCH_KEY) return send(503, { error: 'server has no PITCHAPI_KEY configured' });
    if (provider === 'goalapi' && !GOAL_KEY) return send(503, { error: 'server has no GOAL_API_KEY configured' });
    const def = {
      key: vendorId, id: vendorId, season: '2026/2027',
      name: { ar, en }, country: { ar: countryEn, en: countryEn },
      short: (en || 'LG').replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'LG',
      color: '#121722', colorAlt: '#B7FF3C',
    };
    if (provider !== 'pitchapi' && provider !== 'goalapi') return send(400, { error: 'unknown provider' });
    const hit = leagueCache.get(`${provider}:${vendorId}`);
    try {
      const body = await leagueBody(provider, vendorId, def);
      return send(200, body);
    } catch (e) {
      if (hit) return send(200, { ...hit.body, stale: true });
      return send(502, { error: String(e && e.message ? e.message : e) });
    }
  }

  if (url.pathname === '/api/day') {
    const date = url.searchParams.get('date') ?? new Date().toISOString().slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return send(400, { error: 'date must be YYYY-MM-DD' });
    const tz = url.searchParams.get('tz') ?? DEFAULT_TZ;
    try {
      const body = await dayCache.get(date, async () => {
        const [arab, football, extra] = await Promise.all([
          arabParts(),
          footballDataParts().catch((e) => [{ id: 'football-data', provider: 'football-data.org', name: L('', ''), country: L('', ''), matches: [], teams: {}, error: String(e.message ?? e) }]),
          extraParts(),
        ]);
        const parts = [...arab, ...football, ...extra];
        return {
          ...buildDay({ date, tz, parts, priority: dayPriority(DAY_LIST) }),
          nextMatchday: nextMatchday({ date, tz, parts }),
          cap: DAY_LEAGUE_CAP,
        };
      }, { force: url.searchParams.get('force') === '1' });
      return send(200, body);
    } catch (e) {
      return send(502, { error: String(e && e.message ? e.message : e) });
    }
  }

  if (url.pathname === '/api/leagues') {
    try {
      const leagues = await catalogueCache.get({ force: url.searchParams.get('force') === '1' });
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
    const candidates = await standingsCandidates(id, provider, vendorId);
    const errors = [];
    const teams = {};
    let table = null;
    let tableSource = 'none';
    let served = null;
    let cached = false;
    let stale = false;

    for (const cand of candidates) {
      try {
        const body = await standingsTable(cand, season, force);
        Object.assign(teams, body.teams ?? {});
        if (body.table?.length) {
          table = body.table;
          tableSource = body.tableSource ?? 'official';
          served = cand;
          cached = Boolean(body.cached);
          stale = Boolean(body.stale);
          break;
        }
        errors.push(`${cand.provider}: no table`);
      } catch (e) {
        errors.push(`${cand.provider}: ${String(e?.message ?? e)}`);
      }
    }

    let scorers = null;
    let scorersSource = 'none';
    if (part !== 'table') {
      // Scorers come from the same competition the table came from when one
      // answered, and only from a provider that publishes them.
      for (const cand of (served ? [served] : candidates)) {
        if (cand.provider === 'pitchapi') continue;
        try {
          const body = await standingsScorers(cand, season, teams, force);
          Object.assign(teams, body.teams ?? {});
          if (body.scorers?.length) {
            scorers = body.scorers;
            scorersSource = body.scorersSource ?? 'official';
            if (!served) served = cand;
            break;
          }
          errors.push(`${cand.provider}: no scorers`);
        } catch (e) {
          errors.push(`${cand.provider} scorers: ${String(e?.message ?? e)}`);
        }
      }
    }

    const base = served ?? candidates[0] ?? null;
    const notes = {};
    if (!table?.length) notes.table = NO_TABLE;
    if (tableSource === 'computed') notes.tableComputed = COMPUTED_TABLE;
    if (part !== 'table' && !scorers?.length) notes.scorers = NO_SCORERS;

    return send(200, {
      id,
      leagueId: base ? leagueIdOf(base) : id,
      provider: base?.provider ?? null,
      season: `${season}/${String((season + 1) % 100).padStart(2, '0')}`,
      name: base?.name ?? L('', ''),
      country: base?.country ?? L('', ''),
      logoUrl: base?.logoUrl ?? null,
      table: table ?? [],
      scorers: scorers ?? [],
      teams,
      tableSource,
      scorersSource,
      notes,
      errors,
      cached,
      stale,
      updatedAt: new Date().toISOString(),
    });
  }

  if (url.pathname !== '/api/dataset') return send(404, { error: 'not found' });
  if (!KEY) return send(503, { error: 'server has no FOOTBALL_DATA_KEY configured' });

  try {
    if (!cache.body || Date.now() - cache.at > CACHE_MS) {
      cache = { at: Date.now(), body: await buildDataset() };
    }
    return send(200, cache.body);
  } catch (e) {
    return send(502, { error: String(e && e.message ? e.message : e) });
  }
});

server.listen(PORT, () => {
  console.log(`vortex feed server on :${PORT} (vendor key ${KEY ? 'set' : 'NOT set'})`);
});
