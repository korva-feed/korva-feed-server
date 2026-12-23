/**
 * football-data.org: the big five plus the Champions League.
 *
 * The free tier allows 10 requests a minute for the whole account, which makes
 * the shape of this module load-bearing:
 *
 *  - One request per competition, two in flight at a time. Six at once burst
 *    over the cap, every competition threw, and the day quietly lost the big
 *    five for the rest of the minute.
 *  - No standings call. That was a second request per competition and the day
 *    view never used it; standings are being built as their own endpoint.
 *  - Failures are collected and returned in `errors`. Swallowing them produced
 *    a 200 with six leagues, zero matches and `errors: null`, which reads as
 *    "nothing is on today" instead of "the feed is rate limited".
 *  - The result is cached whether it succeeded or failed, so polling the
 *    endpoint cannot rebuild inside the same exhausted minute.
 */

import { mapLimit } from './dayfeed.mjs';
import { AR_CLUBS } from './club-names.mjs';
import { normName } from './norm.mjs';
import { fdGate, fdNoteRateLimit } from './fd-gate.mjs';
import { rememberFdFixture } from './fd-hints.mjs';
import { roundFields } from './rounds.mjs';
import { vendorSignal } from './timeout.mjs';
import { minuteFor } from './live.mjs';

export const FD_BASE = 'https://api.football-data.org/v4';

export const CODES = { pl: 'PL', pd: 'PD', sa: 'SA', bl1: 'BL1', fl1: 'FL1', cl: 'CL' };

export const NAMES = {
  pl: { ar: 'الدوري الإنجليزي الممتاز', en: 'Premier League' },
  pd: { ar: 'الدوري الإسباني', en: 'La Liga' },
  sa: { ar: 'الدوري الإيطالي', en: 'Serie A' },
  bl1: { ar: 'الدوري الألماني', en: 'Bundesliga' },
  fl1: { ar: 'الدوري الفرنسي', en: 'Ligue 1' },
  cl: { ar: 'دوري أبطال أوروبا', en: 'Champions League' },
};

/** Every competition needs its country: the app header shows one. */
export const COUNTRIES = {
  pl: { ar: 'إنجلترا', en: 'England' },
  pd: { ar: 'إسبانيا', en: 'Spain' },
  sa: { ar: 'إيطاليا', en: 'Italy' },
  bl1: { ar: 'ألمانيا', en: 'Germany' },
  fl1: { ar: 'فرنسا', en: 'France' },
  cl: { ar: 'أوروبا', en: 'Europe' },
};

// A name is never null in one language while it exists in the other: the app
// draws the Arabic cell first, and a null there is an empty name on screen.
const L = (ar, en) => ({ ar: ar ?? en ?? '', en: en ?? ar ?? '' });

export const fdStatus = (s) =>
  s === 'IN_PLAY' ? 'live' : s === 'PAUSED' ? 'ht' : s === 'FINISHED' ? 'finished'
  : s === 'POSTPONED' || s === 'SUSPENDED' ? 'postponed' : 'upcoming';

async function get(path, key, fetchImpl, gate, scope) {
  // The same budget the standings endpoint spends from: see server/fd-gate.mjs.
  // The scope is the competition, so a refusal the vendor made about one
  // competition is remembered for that competition and not for the account.
  if (gate) await gate(scope);
  const res = await fetchImpl(`${FD_BASE}${path}`, { headers: { 'X-Auth-Token': key }, signal: vendorSignal() });
  if (res.status === 429) {
    const retryAfter = Number(res.headers?.get?.('retry-after')) || 60;
    fdNoteRateLimit(scope, retryAfter);
    const err = new Error(`football-data 429: retry in ${retryAfter}s`);
    err.status = 429;
    err.retryable = true;
    err.retryAfterSeconds = retryAfter;
    throw err;
  }
  if (!res.ok) throw new Error(`football-data ${res.status}`);
  return res.json();
}

/**
 * The big-five dataset.
 *
 * `concurrency` is 2 by default: six competitions at two in flight keeps a
 * build at six requests, comfortably inside 10/minute even when a second build
 * follows in the same minute.
 */
/**
 * One cache per competition, per window, shared by every caller in the process.
 *
 * A fixture list does not change minute to minute: today's is ten minutes old at
 * worst, and a date in the past or the future can be held far longer, because a
 * finished fixture never changes and a scheduled one rarely does. This is what
 * keeps the app, a league tab and a second device from spending the account's
 * ten calls a minute on the same six competitions.
 */
const competitionCache = new Map();
/** competition id -> when the season-explicit request last came back empty. */
const seasonRetryAt = new Map();
/** competition id -> how many fixtures the last build carried for it. */
const lastCounts = new Map();
/**
 * competition id -> the season the vendor says it is playing, as { start, end, at }.
 *
 * Without this, "the vendor gave us nothing" and "this league is between rounds" are
 * the same answer. One request per competition per day answers it, and the window is
 * compared with the fixtures window: inside the season, an empty answer is a fault;
 * outside it, an empty answer is the truth.
 */
const seasonWindows = new Map();

async function seasonWindow(id, code, key, fetchImpl, gate) {
  const held = seasonWindows.get(id);
  if (held && Date.now() - held.at < 24 * 60 * 60_000) return held;
  try {
    const res = await get(`/competitions/${code}`, key, fetchImpl, gate, id);
    const cs = res?.currentSeason;
    if (!cs?.startDate || !cs?.endDate) return null;
    const row = { start: String(cs.startDate).slice(0, 10), end: String(cs.endDate).slice(0, 10), at: Date.now() };
    seasonWindows.set(id, row);
    return row;
  } catch {
    return null;
  }
}
/** A request already in the air for this competition and window. */
const competitionInflight = new Map();
const competitionKey = (id, from, to) => `${id}|${from}|${to}`;
const competitionTtl = (from, to, nowMs) => {
  const today = new Date(nowMs).toISOString().slice(0, 10);
  return from <= today && today <= to ? 10 * 60_000 : 30 * 60_000;
};

export async function buildDataset({
  key, now = Date.now(), concurrency = 2, fetchImpl = fetch, daysBack = 3, daysForward = 7,
  gate = fdGate, retryBudgetMs = 2_500,
} = {}) {
  const from = new Date(now - daysBack * 864e5).toISOString().slice(0, 10);
  const to = new Date(now + daysForward * 864e5).toISOString().slice(0, 10);

  const out = { leagues: [], teams: {}, matches: [], details: {}, standings: {}, scorers: {}, players: {}, news: [] };
  const errors = [];

  // The competition list is fixed, so it is built first and in order: a
  // competition that fails still appears in `leagues`, with its failure in
  // `errors`, rather than vanishing.
  for (const [id, code] of Object.entries(CODES)) {
    out.leagues.push({
      id, name: NAMES[id], country: COUNTRIES[id], short: code,
      color: '#121722', colorAlt: '#B7FF3C', freeFeed: true,
    });
    out.scorers[id] = [];
  }

  // One competition, one request, and that request is cached on its own. A
  // single 60-second cache for the whole dataset meant every consumer - the day,
  // a league tab, the app, a second device - rebuilt all six competitions the
  // moment the minute turned over, which is how ten calls a minute disappeared.
  const loadOne = async (id, code, gateOptions = null) => {
    const key2 = competitionKey(id, from, to);
    // A second caller for the same competition waits on the first instead of
    // making the same call again.
    const inflight = competitionInflight.get(key2);
    if (inflight) return inflight;
    const held = competitionCache.get(key2);
    if (held && now - held.at < competitionTtl(from, to, now)) {
      applySlice(held.slice);
      return;
    }
    const run = (async () => {
      const useGate = gateOptions ? (scope) => gate(scope, gateOptions) : gate;
      const path = `/competitions/${code}/matches?dateFrom=${from}&dateTo=${to}`;
      let ms = await get(path, key, fetchImpl, useGate, id);
      let inputRows = (ms.matches ?? []).length;
      // An empty window is answered 200 with no error, which is indistinguishable
      // from a competition that does not play - and that is how all six big
      // competitions went quiet at once with nothing in `errors`. The season the
      // window belongs to is named explicitly and asked for once: when the vendor
      // stops resolving "the current season" by itself, this is the request that
      // still answers, and it costs nothing unless the first answer was empty.
      // A competition with nothing in the window - an off-season league, a cup
      // between rounds - must not spend a second request on every build. Once the
      // season-explicit request has also come back empty, it is not repeated for
      // half an hour: the empty answer is the answer.
      const seasonRetriedAt = seasonRetryAt.get(id) ?? 0;
      if (!inputRows && now - seasonRetriedAt > 30 * 60_000) {
        const season = new Date(now).getUTCMonth() >= 6
          ? new Date(now).getUTCFullYear()
          : new Date(now).getUTCFullYear() - 1;
        try {
          const second = await get(`${path}&season=${season}`, key, fetchImpl, useGate, id);
          if ((second.matches ?? []).length) { ms = second; inputRows = second.matches.length; }
          else seasonRetryAt.set(id, now);
        } catch { /* the first answer stands */ }
      }
      const slice = { teams: {}, matches: [], details: {} };
      for (const m of ms.matches ?? []) {
        const homeId = `${id}-${m.homeTeam.id}`;
        const awayId = `${id}-${m.awayTeam.id}`;
        for (const [tid, t] of [[homeId, m.homeTeam], [awayId, m.awayTeam]]) {
          slice.teams[tid] = {
            id: tid, leagueId: id, name: L(AR_CLUBS[normName(t.name)] ?? t.name, t.name),
            short: t.tla ?? t.name.slice(0, 3), city: L('', ''), colors: ['#2A3140', '#121722'],
            stadium: L(m.venue ?? '', m.venue ?? ''), founded: 0, coach: L('', ''),
            // The provider hands every team its crest URL in the same response;
            // dropping it is what made a day row render a letter instead of a
            // badge. The app bundles the ones it knows and uses this for the rest.
            crestUrl: t.crest ?? undefined,
          };
        }
        const match = fdMatchRow(m, id, now);
        slice.matches.push(match);
        slice.details[match.id] = { events: [], stats: null, lineups: null, h2h: [], ratings: [] };
      }
      // A competition that returned fixtures but produced no rows is a bug in
      // this builder, not an empty matchday. It must be loud: silently serving
      // nothing is how the big-five screens went blank for six minutes.
      if (inputRows > 0 && slice.matches.length === 0) {
        throw new Error(`mapped none of ${inputRows} fixtures for ${id}`);
      }
      // An empty answer is not cached. A competition that came back with no
      // fixtures inside the window - because the vendor refused, or timed out, or
      // served an empty page once - used to be stored as "this competition has no
      // fixtures", and every later reader was served that emptiness until the
      // window turned over. That is how Ligue 1 lost its whole fixture list while
      // its table, its clubs and its scorers stayed fine.
      if (slice.matches.length > 0) competitionCache.set(key2, { at: Date.now(), slice });
      return slice;
    })().finally(() => competitionInflight.delete(key2));
    competitionInflight.set(key2, run);
    applySlice(await run);
  };

  /** A competition's rows, merged into the dataset being built. */
  function applySlice(slice) {
    for (const [tid, t] of Object.entries(slice.teams ?? {})) out.teams[tid] = t;
    for (const m of slice.matches ?? []) out.matches.push(m);
    for (const [mid, d] of Object.entries(slice.details ?? {})) out.details[mid] = d;
  }

  const failures = new Map();
  await mapLimit(Object.entries(CODES), concurrency, async ([id, code]) => {
    try {
      await loadOne(id, code);
    } catch (e) {
      failures.set(id, e);
      errors.push(`${id}: ${e && e.message ? e.message : e}`);
    }
  });

  /**
   * A rate limit is the account's window, not this competition's fault, and the
   * day view must not lose a competition because another screen spent a slot.
   * Every competition the window refused is asked for once more, sequentially
   * and inside a small budget, with a gate that waits for a slot instead of
   * refusing. The vendor's own 429 for one competition is remembered by the
   * gate, so that one is given up quickly rather than slept on.
   */
  const retryable = [...failures.entries()]
    .filter(([, e]) => e?.retryable || /\b429\b/.test(String(e?.message ?? e)));
  if (retryable.length && retryBudgetMs > 0) {
    const until = Date.now() + retryBudgetMs;
    for (const [id, first] of retryable) {
      const left = until - Date.now();
      if (left < 500) break;
      try {
        await loadOne(id, CODES[id], { wait: true, maxWaitMs: left });
        const i = errors.findIndex((m) => String(m).startsWith(`${id}:`));
        if (i !== -1) errors.splice(i, 1);
        failures.delete(id);
      } catch {
        // Keep the original reason: it is the one the reader is told about.
        if (!errors.some((m) => String(m).startsWith(`${id}:`))) errors.push(`${id}: ${first?.message ?? first}`);
      }
    }
  }

  /**
   * A competition that had fixtures a minute ago and has none now is not a quiet
   * matchday: it is the vendor answering nothing, and it must not look like an
   * empty league. This is the check that would have caught the Premier League
   * disappearing for an hour - every competition went to zero at once, with no
   * error anywhere, and the day simply drew a shorter list.
   *
   * One alarm per competition, on the build where it happens: the count is then
   * remembered as zero, so a league that is genuinely between rounds does not
   * keep shouting about it.
   */
  const emptyWindow = [];
  const today = new Date(now).toISOString().slice(0, 10);
  for (const id of Object.keys(CODES)) {
    const count = out.matches.filter((m) => m.leagueId === id).length;
    const before = lastCounts.get(id) ?? 0;
    if (count === 0 && before > 0) {
      // Fixtures were here a minute ago and are gone now. The season decides whether
      // that is a fault or the calendar: a league whose season has ended may empty
      // out quietly, one that is mid-season may not.
      const season = await seasonWindow(id, CODES[id], key, fetchImpl, gate).catch(() => null);
      const outOfSeason = season && !(season.start <= today && today <= season.end);
      if (!outOfSeason) {
        errors.push(`${id}: the vendor returned no fixtures for a window that held ${before}`);
        emptyWindow.push({
          id, before, now: 0, reason: 'vendor-returned-nothing',
          ...(season ? { season: `${season.start}..${season.end}` } : {}),
        });
      }
    }
    lastCounts.set(id, count);
  }
  return {
    ...out,
    errors,
    ...(emptyWindow.length ? { emptyWindow } : {}),
    updatedAt: new Date(now).toISOString(),
    source: 'football-data.org',
  };
}

/**
 * A competition the vendor refused still has its fixtures from the build before.
 *
 * The window we serve is three days back and seven forward, so the previous
 * build's fixtures for that competition are a minute old and still true. Losing
 * them because another screen spent a slot is what made Ligue 1 and the
 * Champions League disappear from a day they were playing on. The carried
 * fixtures are marked, so the day can still say which competition was not read
 * this time, and nothing invented is added: only rows that were already served.
 */
function carryForward(prev, next) {
  if (!prev || !next) return next;
  const failed = new Set((next.errors ?? [])
    .map((m) => String(m).split(':')[0].trim())
    .filter((id) => CODES[id]));
  if (!failed.size) return next;
  const out = { ...next, teams: { ...next.teams }, matches: [...next.matches], details: { ...next.details } };
  const carried = [];
  for (const id of failed) {
    const matches = (next.matches ?? []).some((m) => m.leagueId === id)
      ? []
      : (prev.matches ?? []).filter((m) => m.leagueId === id);
    if (!matches.length) continue;
    out.matches.push(...matches);
    for (const m of matches) if (prev.details?.[m.id]) out.details[m.id] = prev.details[m.id];
    for (const [tid, t] of Object.entries(prev.teams ?? {})) if (t?.leagueId === id) out.teams[tid] = t;
    carried.push(id);
  }
  if (!carried.length) return next;
  return { ...out, carried, notes: [`carried forward from the last build: ${carried.join(', ')}`] };
}

/**
 * One build per window, failures included. A failed build is cached like a good
 * one: rebuilding immediately is what turned one rate-limit burst into four
 * minutes of empty days.
 */

/**
 * One football-data fixture as the app's match row.
 *
 * Shared by the day dataset and the club card's recent results, so a match looks
 * the same wherever it is read from - same ids, same round fields, same minute
 * rules.
 */
export function fdMatchRow(m, id, now = Date.now()) {
  const homeId = `${id}-${m.homeTeam.id}`;
  const awayId = `${id}-${m.awayTeam.id}`;
  const st = fdStatus(m.status);
  // Kept so a match football-data refuses later can still be looked up on
  // another provider by competition, kick-off and the two club names.
  rememberFdFixture({
    id: `fd-${m.id}`, leagueId: id, homeId, awayId, kickoff: m.utcDate,
    homeName: m.homeTeam?.name ?? '', awayName: m.awayTeam?.name ?? '',
    homeShort: m.homeTeam?.tla ?? '', awayShort: m.awayTeam?.tla ?? '',
    homeCrest: m.homeTeam?.crest ?? '', awayCrest: m.awayTeam?.crest ?? '',
    venue: m.venue ?? '',
  });
  return {
    id: `fd-${m.id}`, leagueId: id, homeId, awayId, kickoff: m.utcDate, status: st,
    ...((() => {
      const { minute, minuteComputed } = minuteFor({ vendorMinute: m.minute, kickoff: m.utcDate, status: st, now });
      return minute === null ? {} : { minute, minuteComputed };
    })()),
    homeScore: st === 'upcoming' ? null : m.score.fullTime.home,
    awayScore: st === 'upcoming' ? null : m.score.fullTime.away,
    round: L(`الجولة ${m.matchday ?? ''}`, `Matchday ${m.matchday ?? ''}`),
    // The CL sends a stage and no round name at all, which is why its fixtures
    // could not be grouped. roundName is that heading in both languages and
    // roundSort orders the rounds of one competition.
    ...(() => {
      const r = roundFields({ stage: m.stage, matchday: m.matchday, round: null });
      return { roundName: r.roundName, roundSort: r.roundSort };
    })(),
    venue: L(m.venue ?? '', m.venue ?? ''),
  };
}

/** One person (player or coach), straight from football-data. */
export async function fetchPerson(personId, { key, fetchImpl = fetch, gate = null, scope = null } = {}) {
  return get(`/persons/${encodeURIComponent(String(personId))}`, key, fetchImpl, gate, scope);
}

/**
 * A player's matches this season, with the vendor's own totals on top.
 *
 * The response carries an `aggregations` block - matchesOnPitch, startingXI,
 * minutesPlayed, goals, assists and the cards - which is exactly what a player
 * card wants, in one call. The `permission` field on that block says which plan
 * tier is answering; a tier that does not cover it answers 403, which the caller
 * treats as "no stats", never as an error on the card.
 */
export async function fetchPersonMatches(personId, { key, fetchImpl = fetch, gate = null, scope = null } = {}) {
  return get(`/persons/${encodeURIComponent(String(personId))}/matches?limit=100`, key, fetchImpl, gate, scope);
}

/**
 * One club's own record: founded year, ground, colours, the competitions it is
 * entered in this season, its coach and its squad with positions and shirt numbers.
 *
 * This is the only free source we have for a squad list at all: PitchAPI's team
 * record is a name and an image, and its player endpoint is a lookup by id with no
 * way to list a club's players. Free tier covers the big five only.
 */
export async function fetchTeamProfile(teamId, { key, fetchImpl = fetch, gate = null, scope = null } = {}) {
  return get(`/teams/${encodeURIComponent(String(teamId))}`, key, fetchImpl, gate, scope);
}

/** One club's finished matches, newest first, straight from football-data. */
export async function fetchTeamMatches(teamId, { key, fetchImpl = fetch, gate = null, scope = null } = {}) {
  const body = await get(`/teams/${encodeURIComponent(String(teamId))}/matches?status=FINISHED&limit=10`, key, fetchImpl, gate, scope);
  return Array.isArray(body?.matches) ? body.matches : [];
}

export function createFootballCache({ ttlMs = 60_000, now = () => Date.now() } = {}) {
  let state = { at: 0, body: null };
  async function get(loader, { force = false } = {}) {
    if (state.body && !force && now() - state.at < ttlMs) return state.body;
    try {
      const body = carryForward(state.body, await loader());
      state = { at: now(), body };
      return body;
    } catch (e) {
      if (state.body) return { ...state.body, stale: true, error: String(e && e.message ? e.message : e) };
      throw e;
    }
  }
  return { get, _state: () => state };
}
