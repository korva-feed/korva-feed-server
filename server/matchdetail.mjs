/**
 * One match, in full: the timeline the feed actually holds, and an honest
 * account of what no provider gives us.
 *
 * Where the data comes from, per competition family:
 *
 *  - football-data.org (PL, PD, SA, BL1, FL1, CL) publishes goals with scorer,
 *    assist and minute, bookings with the card type, and substitutions, on the
 *    single-match resource. That is the whole events timeline. It publishes no
 *    match statistics on the free tier and no lineups at all, so those two
 *    sections report themselves unavailable instead of drawing zeros.
 *  - PitchAPI (Egypt, and any other competition it covers) is the primary
 *    source for match detail: events with minute and added time, the eleven
 *    statistics rows including xG, and confirmed lineups with formation. See
 *    pitchdetail.mjs for the live payload shapes.
 *  - GOAL API (Saudi) publishes fixtures, scores and tables and no in-match
 *    event, so a GOAL match says so in Arabic rather than pretending it was
 *    quiet.
 *
 * Two rules this module keeps:
 *
 *  1. Nothing is invented. A goal with no minute is shown without a minute, a
 *     match with no events says it has none, and a section the provider cannot
 *     fill says why.
 *  2. The 10-requests-a-minute football-data budget is shared with the day feed
 *     and the standings endpoint through fd-gate.mjs. One match costs one
 *     request; the season fixture list that head-to-head and recent form are
 *     derived from is one more, cached for half an hour per competition, so a
 *     second match in the same competition costs nothing extra.
 */
import { CODES, FD_BASE, fdStatus, NAMES } from './footballdata.mjs';
import { fdGate, fdNoteRateLimit } from './fd-gate.mjs';
import { fdFixtureHint, rememberFdFixture } from './fd-hints.mjs';
import { vendorSignal } from './timeout.mjs';
import { buildEspnTimeline, createEspnCache, ESPN_LEAGUES } from './espn.mjs';
import { roundFields } from './rounds.mjs';
import {
  fetchPitchDetail, parsePitchMatchId, createPitchDetailCache, createPitchSeasonCache,
  resolvePitchTwin, PITCH_COMPETITIONS, fetchPitchFixtures, pitchForm, seasonOf, fetchPitchH2H, nameScore, fetchPitchLive,
} from './pitchdetail.mjs';
import { AR_CLUBS } from './club-names.mjs';
import { AR_NAMES as PITCH_AR_NAMES, LEAGUES as PITCH_LEAGUES } from './pitchapi.mjs';
import { venueLabel } from './venues.mjs';
import { attachTifoRatings } from './tifo.mjs';
import { normName } from './norm.mjs';
import { minuteFor, resolveStatus, startedWaitingFor } from './live.mjs';

// A name is never null in one language while it exists in the other: the app
// draws the Arabic cell first, and a null there is an empty name on screen.
const L = (ar, en) => ({ ar: ar ?? en ?? '', en: en ?? ar ?? '' });

/**
 * The Arabic name of a club, from whichever table knows it.
 *
 * club-names.mjs holds the European aliases; the Egyptian and Saudi clubs live in
 * the PitchAPI adapter's own table. Reading only the first left every Egyptian
 * opponent in the form strip in English, which is what the app was showing.
 */
const AR_NAMES_MERGED = { ...AR_CLUBS, ...PITCH_AR_NAMES };

/** A head-to-head row as the card draws it: both clubs named, and who won. */
function h2hRow({ date, homeId, awayId, homeName, awayName, homeScore, awayScore, competition }) {
  const shortOf = (name) => {
    const words = String(name ?? '').replace(/[^A-Za-z ]/g, '').split(/\s+/).filter(Boolean);
    // One-word clubs ("Liverpool") would otherwise give a single letter.
    const short = words.length > 1 ? words.map((w) => w[0]).join('') : (words[0] ?? '').slice(0, 3);
    return short.slice(0, 3).toUpperCase();
  };
  const winner = homeScore === null || awayScore === null
    ? null
    : homeScore === awayScore ? 'draw' : homeScore > awayScore ? 'home' : 'away';
  return {
    date,
    homeId,
    awayId,
    homeName: L(arabicClub(homeName ?? ''), homeName ?? ''),
    awayName: L(arabicClub(awayName ?? ''), awayName ?? ''),
    homeShort: shortOf(homeName),
    awayShort: shortOf(awayName),
    homeScore,
    awayScore,
    winner,
    competition: competition ?? { ar: null, en: null },
  };
}


/** How the details card names each competition in Arabic. */
const COMPETITION_AR = {
  pl: 'الدوري الإنجليزي الممتاز',
  pd: 'الدوري الإسباني',
  sa: 'الدوري الإيطالي',
  bl1: 'الدوري الألماني',
  fl1: 'الدوري الفرنسي',
  cl: 'دوري أبطال أوروبا',
};
const arabicClub = (name) => AR_NAMES_MERGED[normName(name)] ?? name;

/** PitchAPI's Saudi Pro League. Read for match detail only, never for the list. */
const PITCH_SAUDI_LEAGUE = 'l_0Lpz1f';

/** Three letters from a club name, for the tight rows a hint has no short for. */
const shortOfName = (name) => {
  const words = String(name ?? '').replace(/[^A-Za-z ]/g, '').split(/\s+/).filter(Boolean);
  return (words.length > 1 ? words.map((w) => w[0]).join('') : (words[0] ?? '')).slice(0, 3).toUpperCase();
};

export const FD_LEAGUE_BY_CODE = Object.fromEntries(Object.entries(CODES).map(([leagueId, code]) => [code, leagueId]));

/**
 * Our league key for a PitchAPI competition id.
 *
 * The rating source is keyed by our own short keys (pl, pd, sa, bl1, fl1, egy,
 * ksa), while a PitchAPI match carries its vendor league id (l_4WFCIZ for the
 * Premier League). Passing the vendor id through meant the rating pass ran with
 * a key nobody recognises and attached nothing - which is why the Premier
 * League card had line-ups and no numbers while Egypt and Saudi were fine.
 */
const PITCH_KEY_BY_VENDOR = Object.fromEntries(
  Object.entries(PITCH_COMPETITIONS).map(([key, vendorId]) => [vendorId, key]),
);
export function tifoLeagueKey(leagueId, vendorLeagueId) {
  const vendor = String(vendorLeagueId ?? '').trim();
  if (vendor && PITCH_KEY_BY_VENDOR[vendor]) return PITCH_KEY_BY_VENDOR[vendor];
  const bare = String(leagueId ?? '').trim().replace(/^pa-/, '').replace(/-.*$/, '');
  if (PITCH_KEY_BY_VENDOR[bare]) return PITCH_KEY_BY_VENDOR[bare];
  return bare;
}

/** "fd-560693" -> { provider: 'football-data.org', vendorId: '560693' }. */
export function parseMatchId(id) {
  const raw = String(id ?? '').trim();
  if (/^fd-\d+$/.test(raw)) return { provider: 'football-data.org', vendorId: raw.slice(3) };
  // Everything else in the app is a provider fixture id (PitchAPI m_..., GOAL
  // numeric ids behind the pa-/goal- prefixes). Neither serves match events.
  if (/^(pa-|goal-)/.test(raw)) return { provider: 'pitchapi-or-goal', vendorId: raw };
  return { provider: 'unknown', vendorId: raw };
}

const SECTIONS_EMPTY = {
  events: { available: false, reason: 'provider-no-events' },
  stats: { available: false, reason: 'provider-no-stats' },
  lineups: { available: false, reason: 'provider-no-lineups' },
  h2h: { available: false, reason: 'no-season-fixtures' },
};

const emptyDetail = () => ({ events: [], stats: null, lineups: null, h2h: [], form: [] });

// A missing minute is null, never 0: Number(null) is 0, and 0 is a minute
// the feed never gave us.
const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/** football-data card code -> the app's event type. */
const CARD = { YELLOW: 'yellow', RED: 'red', YELLOW_RED: 'red' };

/**
 * The raw single-match resource -> the app's MatchDetail plus a section map
 * saying which parts the provider can actually fill.
 *
 * Pure: no network, so scripts/test-matchdetail.mjs can hold it to the
 * documented payload.
 */
export function mapFdMatch(raw, { leagueId = '' } = {}) {
  const league = leagueId || FD_LEAGUE_BY_CODE[raw?.competition?.code] || '';
  const homeVendor = num(raw?.homeTeam?.id);
  const awayVendor = num(raw?.awayTeam?.id);
  const sideOf = (teamId) => (num(teamId) === homeVendor ? 'home' : num(teamId) === awayVendor ? 'away' : null);
  const name = (p) => L(p?.name ?? '', p?.name ?? '');
  const events = [];

  for (const [i, g] of (raw?.goals ?? []).entries()) {
    const side = sideOf(g?.team?.id);
    if (!side) continue;
    const kind = String(g?.type ?? 'REGULAR').toUpperCase();
    const type = kind === 'PENALTY' ? 'penalty' : kind === 'OWN' || kind === 'OWN_GOAL' ? 'own-goal' : 'goal';
    events.push({
      id: `fd-g-${raw?.id ?? ''}-${i}`,
      minute: num(g?.minute),
      type,
      side,
      player: name(g?.scorer),
      assist: g?.assist?.name ? name(g.assist) : undefined,
    });
  }

  for (const [i, b] of (raw?.bookings ?? []).entries()) {
    const side = sideOf(b?.team?.id);
    const type = CARD[String(b?.card ?? '').toUpperCase()];
    if (!side || !type) continue;
    const second = String(b?.card ?? '').toUpperCase() === 'YELLOW_RED';
    events.push({
      id: `fd-b-${raw?.id ?? ''}-${i}`,
      minute: num(b?.minute),
      type,
      side,
      player: name(b?.player),
      detail: second ? L('إنذارين', 'Second yellow') : undefined,
    });
  }

  for (const [i, s] of (raw?.substitutions ?? []).entries()) {
    const side = sideOf(s?.team?.id);
    if (!side) continue;
    events.push({
      id: `fd-s-${raw?.id ?? ''}-${i}`,
      minute: num(s?.minute),
      type: 'sub',
      side,
      player: name(s?.playerIn),
      detail: s?.playerOut?.name ? L(`خرج: ${s.playerOut.name}`, `Off: ${s.playerOut.name}`) : undefined,
    });
  }

  // Order by minute. An event the feed left without a minute goes last rather
  // than being given a made-up one.
  const order = { goal: 0, penalty: 0, 'own-goal': 0, red: 1, yellow: 2, sub: 3 };
  events.sort((a, b) => (a.minute ?? 999) - (b.minute ?? 999) || (order[a.type] ?? 9) - (order[b.type] ?? 9));

  // The break markers the screen draws as centred lines. Both are facts the
  // payload carries (the half-time score, the FINISHED status), not guesses.
  const out = [];
  const ht = raw?.score?.halfTime;
  const finished = String(raw?.status ?? '').toUpperCase() === 'FINISHED';
  // Number(null) is 0, so a scheduled match whose half-time score is null
  // would otherwise draw a half-time line reading "null-null".
  if (ht && num(ht.home) !== null && num(ht.away) !== null) {
    const before = events.filter((e) => (e.minute ?? 999) <= 45);
    out.push(...before);
    out.push({ id: `fd-ht-${raw?.id ?? ''}`, minute: 45, type: 'ht', side: 'home', player: L(`نهاية الشوط الأول ${ht.home}-${ht.away}`, `Half time ${ht.home}-${ht.away}`) });
    out.push(...events.filter((e) => (e.minute ?? 999) > 45));
  } else {
    out.push(...events);
  }
  if (finished) {
    const ft = raw?.score?.fullTime;
    out.push({
      id: `fd-ft-${raw?.id ?? ''}`, minute: 90, type: 'ft', side: 'home',
      player: L(
        Number.isFinite(Number(ft?.home)) ? `نهاية الماتش ${ft.home}-${ft.away}` : 'نهاية الماتش',
        Number.isFinite(Number(ft?.home)) ? `Full time ${ft.home}-${ft.away}` : 'Full time',
      ),
    });
  }

  // What this plan actually publishes, proven by probing finished matches in
  // four competitions: the score, the half-time score and the status, and no
  // goals, cards or substitutions at all. So "available" is only true when the
  // list holds something a reader would call an event, never for two markers
  // that only restate the score.
  const real = out.filter((e) => e.type !== 'ht' && e.type !== 'ft');
  const eventsSection = real.length
    ? { available: true }
    : finished
      ? { available: false, reason: 'provider-no-goals' }
      : { available: true };

  return {
    detail: { ...emptyDetail(), events: out },
    sections: {
      events: eventsSection,
      stats: { available: false, reason: 'provider-no-stats' },
      lineups: { available: false, reason: 'provider-no-lineups' },
      h2h: { available: false, reason: 'no-season-fixtures' },
    },
    meta: {
      leagueId: league,
      status: fdStatus(raw?.status),
      minute: num(raw?.minute),
      kickoff: raw?.utcDate ?? null,
      venue: raw?.venue ?? '',
      attendance: num(raw?.attendance),
      referee: raw?.referees?.[0]?.name ?? '',
      matchday: num(raw?.matchday),
    },
    seasonStart: seasonStartYear(raw?.season?.startDate),
  };
}

/** "2026-08-15" -> 2026: the year a season is requested by. */
export function seasonStartYear(iso) {
  const y = Number(String(iso ?? '').slice(0, 4));
  return Number.isFinite(y) && y > 1900 ? y : null;
}

const appTeamId = (leagueId, vendorId) => `${leagueId}-${vendorId}`;
const fullTime = (m) => (m?.score?.fullTime ?? {});

/**
 * Past meetings between two clubs, from the competition's season fixture list
 * the server already has to fetch for recent form. Only finished matches count,
 * and the match being looked at is excluded.
 */
export function deriveH2H(matches, { leagueId, homeId, awayId, excludeId = null, limit = 6 } = {}) {
  const pair = new Set([num(homeId), num(awayId)]);
  return (matches ?? [])
    .filter((m) => String(m?.status ?? '').toUpperCase() === 'FINISHED')
    .filter((m) => String(m?.id) !== String(excludeId))
    .filter((m) => pair.has(num(m?.homeTeam?.id)) && pair.has(num(m?.awayTeam?.id)))
    .sort((a, b) => String(b?.utcDate ?? '').localeCompare(String(a?.utcDate ?? '')))
    .slice(0, limit)
    .map((m) => ({
      date: m.utcDate,
      homeId: appTeamId(leagueId, m.homeTeam.id),
      awayId: appTeamId(leagueId, m.awayTeam.id),
      homeScore: num(fullTime(m).home) ?? 0,
      awayScore: num(fullTime(m).away) ?? 0,
      competition: L('الدوري', 'League'),
    }));
}

/** The last `limit` finished matches for one club, newest first, with the result. */
export function deriveForm(matches, { teamId, limit = 5 } = {}) {
  const want = num(teamId);
  return (matches ?? [])
    .filter((m) => String(m?.status ?? '').toUpperCase() === 'FINISHED')
    .filter((m) => num(m?.homeTeam?.id) === want || num(m?.awayTeam?.id) === want)
    .sort((a, b) => String(b?.utcDate ?? '').localeCompare(String(a?.utcDate ?? '')))
    .slice(0, limit)
    .map((m) => {
      const home = num(m?.homeTeam?.id) === want;
      const mine = num(home ? fullTime(m).home : fullTime(m).away) ?? 0;
      const theirs = num(home ? fullTime(m).away : fullTime(m).home) ?? 0;
      const opponent = home ? m.awayTeam : m.homeTeam;
      return {
        date: m.utcDate,
        result: mine > theirs ? 'W' : mine < theirs ? 'L' : 'D',
        score: `${mine}-${theirs}`,
        // The Arabic club table covers the European clubs too; without it the
        // form strip read "Manchester City FC" inside an Arabic card.
        opponent: L(arabicClub(opponent?.name ?? ''), opponent?.name ?? ''),
        // The competition the result came from: the app shows it under each row.
        competition: L('الدوري', 'League'),
        home,
      };
    });
}

/**
 * The season fixture list, cached half an hour per competition.
 *
 * One request fills head-to-head and recent form for every match in that
 * competition for the next half hour, which is what keeps a match screen from
 * eating the shared football-data budget.
 */
export function createSeasonCache({ ttlMs = 30 * 60_000, now = () => Date.now() } = {}) {
  const store = new Map();
  return {
    async get(code, season, loader, { force = false } = {}) {
      const key = `${code}:${season}`;
      const hit = store.get(key);
      if (hit && !force && now() - hit.at < ttlMs) return hit.matches;
      const matches = await loader();
      store.set(key, { at: now(), matches });
      return matches;
    },
    clear() { store.clear(); },
  };
}

const headers = (key) => ({ 'X-Auth-Token': key });

/**
 * The two clubs' meetings across every competition, from each club's own match
 * list. One request per club, cached half an hour, and the pair is found by
 * opponent - which is what makes a cup meeting appear next to a league one.
 *
 * The aggregate counts only the matches the source returned, and the window it
 * covers travels with it so nobody reads it as all-time.
 */
async function crossCompetitionH2H({ homeId, awayId, excludeId, fetchImpl, gate, cache, key }) {
  if (!homeId || !awayId) return null;
  // createSeasonCache keys on (code, season), so a club's list rides in as
  // code "team" and the club id as the season: one entry per club, half an hour.
  const load = async (teamId) => cache.get('team', teamId, async () => {
    if (gate) await gate();
    const res = await fetchImpl(`${FD_BASE}/teams/${teamId}/matches?limit=100`, {
      headers: { 'X-Auth-Token': key },
      signal: vendorSignal(),
    });
    if (!res.ok) throw new Error(`football-data ${res.status}`);
    return res.json();
  });
  const [homeBody, awayBody] = await Promise.all([load(homeId), load(awayId)]);
  const all = [...(homeBody?.matches ?? []), ...(awayBody?.matches ?? [])];
  const seen = new Set();
  const meetings = [];
  for (const m of all) {
    const h = num(m?.homeTeam?.id);
    const a = num(m?.awayTeam?.id);
    if (!h || !a) continue;
    const isPair = (h === num(homeId) && a === num(awayId)) || (h === num(awayId) && a === num(homeId));
    if (!isPair) continue;
    // Only played matches: a scheduled return fixture is not a past meeting, and
    // showing it with a 0-0 would be a fabricated result.
    if (String(m?.status ?? '').toUpperCase() !== 'FINISHED') continue;
    if (String(m?.utcDate ?? '') > new Date().toISOString()) continue;
    if (excludeId && String(m.id) === String(excludeId)) continue;
    if (seen.has(String(m.id))) continue;
    seen.add(String(m.id));
    meetings.push(m);
  }
  const homeMatches = (homeBody?.matches ?? []).filter((m) => String(m?.status ?? '').toUpperCase() === 'FINISHED');
  const awayMatches = (awayBody?.matches ?? []).filter((m) => String(m?.status ?? '').toUpperCase() === 'FINISHED');
  if (!meetings.length) {
    return { matches: [], aggregate: { played: 0, homeWins: 0, awayWins: 0, draws: 0 }, window: null, homeMatches, awayMatches };
  }
  meetings.sort((a, b) => String(b.utcDate ?? '').localeCompare(String(a.utcDate ?? '')));
  // The aggregate is counted over the rows we send, never over a larger set, so
  // the headline total always equals the list under it.
  const shown = meetings.slice(0, 10);
  const aggregate = { played: 0, homeWins: 0, awayWins: 0, draws: 0 };
  for (const m of shown) {
    const hs = num(m.score?.fullTime?.home);
    const as = num(m.score?.fullTime?.away);
    if (hs === null || as === null) continue;
    aggregate.played += 1;
    const homeIsOurs = num(m.homeTeam?.id) === num(homeId);
    if (hs === as) aggregate.draws += 1;
    else if ((hs > as) === homeIsOurs) aggregate.homeWins += 1;
    else aggregate.awayWins += 1;
  }
  const dates = meetings.map((m) => String(m.utcDate ?? '').slice(0, 10)).filter(Boolean).sort();
  return {
    matches: shown,
    aggregate,
    window: dates.length ? { from: dates[0], to: dates[dates.length - 1] } : null,
    homeMatches,
    awayMatches,
  };
}


async function fdGet(path, { key, fetchImpl, gate, scope }) {
  if (gate) await gate(scope);
  const res = await fetchImpl(`${FD_BASE}${path}`, { headers: headers(key), signal: vendorSignal() });
  if (res.status === 429) {
    const retryAfter = Number(res.headers?.get?.('retry-after')) || 60;
    // Remember the refusal against this competition, not the whole account.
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
 * A big-five match built from PitchAPI, because football-data refused this one.
 *
 * The reason this exists: the app's big-five ids are football-data's, and a
 * rate limit used to turn a match the reader had already opened into "come back
 * shortly". The id does not change - the request was for `fd-<id>` and the answer
 * is for `fd-<id>` - so nothing above this function has to know which provider
 * filled it.
 *
 * It needs a hint (server/fd-hints.mjs): the id alone cannot be turned back into
 * a fixture without football-data, so the competition, kick-off and both club
 * names are recorded whenever a big-five fixture passes through the day feed or
 * a successful read. With no hint, or no clear PitchAPI twin, it returns null and
 * the caller answers exactly as it did before.
 *
 * Nothing here is invented: every field comes from the PitchAPI match resource,
 * its events, statistics, lineups and head-to-head. Scorers are not on this
 * payload for the league table, so the scorer tab keeps coming from
 * football-data as before.
 */
/**
 * A Saudi match, with its detail from PitchAPI and its score from GOAL.
 *
 * Saudi is split on purpose. GOAL owns the fixtures, the score and the table,
 * because PitchAPI's Saudi FIXTURE LIST is duplicated - 504 rows for 306
 * distinct pairings, 54 of them postponed - so a list read from it is not
 * trustworthy. A single match resource is a different thing: /matches/{id}/
 * lineups, /events and /stats answer for Saudi exactly as they do for Egypt.
 *
 * So this resolves the one PitchAPI match behind a GOAL fixture, by the UTC day
 * and both club names, and only when the answer is unambiguous. If the same
 * pairing appears twice on that day, or the row is postponed, or nothing matches
 * clearly, it returns null and the caller answers with the typed "this source
 * publishes no line-ups" state. A pitch with the wrong eleven on it is worse
 * than a plain list.
 */
async function buildFromPitchSaudi({ id, leagueId, pitchKey, fetchImpl, pitchCache, pitchSeasonCache }) {
  if (String(leagueId) !== 'ksa' || !pitchKey) return null;
  const hint = fdFixtureHint(id);
  if (!hint || !hint.homeName || !hint.awayName || !hint.kickoff) return null;
  const season = seasonOf(hint.kickoff);
  if (!season) return null;
  let fixtures = [];
  try {
    fixtures = await fetchPitchFixtures({
      leagueId: PITCH_SAUDI_LEAGUE, season, key: pitchKey, cache: pitchSeasonCache, fetchImpl,
    });
  } catch { return null; }
  const day = String(hint.kickoff).slice(0, 10);
  const sameDay = (f) => {
    const d = String(f?.time_utc ?? f?.date ?? '');
    if (!d) return false;
    // The same UTC day, or a kick-off within twelve hours of the one GOAL gave.
    if (d.slice(0, 10) === day) return true;
    const t = Date.parse(d);
    const k = Date.parse(hint.kickoff);
    return Number.isFinite(t) && Number.isFinite(k) && Math.abs(t - k) <= 12 * 60 * 60_000;
  };
  const candidates = fixtures
    .filter((f) => f && String(f.status ?? '') !== 'postponed')
    .filter((f) => sameDay(f))
    .filter((f) => nameScore(f?.home_team?.name, hint.homeName) >= 0.8 && nameScore(f?.away_team?.name, hint.awayName) >= 0.8)
    .filter((f) => f?.id);
  // Distinct ids only: the same fixture listed twice is still one fixture, but two
  // different ids for the same pairing and day is a question we do not answer.
  const unique = new Map(candidates.map((f) => [f.id, f]));
  if (unique.size !== 1) return null;
  const twin = [...unique.values()][0];

  let pd;
  try {
    pd = await fetchPitchDetail({
      matchId: twin.id, key: pitchKey, cache: pitchCache, fetchImpl,
      finished: String(twin.status ?? '') === 'finished',
    });
  } catch { return null; }
  if (!pd?.match?.homeTeam?.id) return null;

  const compLabel = L('دوري روشن السعودي', 'Saudi Pro League');
  const homeId = hint.homeId || `go-ksa-${twin.home_team?.id ?? ''}`;
  const awayId = hint.awayId || `go-ksa-${twin.away_team?.id ?? ''}`;
  const team = (tid, name, short, crest) => ({
    id: tid, leagueId: 'ksa',
    name: L(arabicClub(name), name),
    short: String(short ?? '').trim().slice(0, 3).toUpperCase() || shortOfName(name),
    city: L('السعودية', 'Saudi Arabia'),
    colors: ['#2A3140', '#121722'],
    stadium: venueLabel(pd.match.venue || hint.venue),
    founded: 0, coach: L('', ''),
    crestUrl: crest || undefined,
  });

  let h2h = [];
  let h2hAggregate = null;
  try {
    const body = await fetchPitchH2H({
      matchId: twin.id, key: pitchKey, cache: pitchCache, fetchImpl, finished: String(twin.status ?? '') === 'finished',
    });
    if (body) {
      h2hAggregate = body.aggregate ?? null;
      const sideOf = (name) => (nameScore(name, hint.homeName) >= nameScore(name, hint.awayName) ? homeId : awayId);
      h2h = (body.recent ?? []).map((mm) => h2hRow({
        date: mm.date, homeName: mm.homeName, awayName: mm.awayName,
        homeId: sideOf(mm.homeName), awayId: sideOf(mm.awayName),
        homeScore: mm.homeScore, awayScore: mm.awayScore,
        competition: { ar: null, en: null },
      }));
    }
  } catch { /* head to head is a bonus here, not the point */ }

  let form = [];
  try {
    form = [
      { side: 'home', items: pitchForm(fixtures, { teamId: twin.home_team?.id, arabicName: arabicClub, competition: compLabel }) },
      { side: 'away', items: pitchForm(fixtures, { teamId: twin.away_team?.id, arabicName: arabicClub, competition: compLabel }) },
    ].filter((f) => f.items.length);
  } catch { /* the strip is optional */ }

  // The score and the status are GOAL's, from the hint the dataset recorded.
  // PitchAPI's Saudi fixture rows are the duplicated ones, so they are not used
  // for either.
  const status = hint.status ?? 'upcoming';
  const upcoming = status === 'upcoming';
  const events = pd.events ?? [];
  const fixture = {
    id, leagueId: 'ksa', homeId, awayId,
    kickoff: hint.kickoff,
    status,
    minute: hint.minute ?? undefined,
    homeScore: upcoming ? null : (hint.homeScore ?? null),
    awayScore: upcoming ? null : (hint.awayScore ?? null),
    round: L('', ''),
    venue: venueLabel(pd.match.venue || hint.venue),
  };
  return {
    id,
    provider: 'goalapi',
    leagueId: 'ksa',
    competition: compLabel,
    fixture,
    teams: {
      [homeId]: team(homeId, hint.homeName, hint.homeShort, hint.homeCrest),
      [awayId]: team(awayId, hint.awayName, hint.awayShort, hint.awayCrest),
    },
    detail: {
      ...emptyDetail(), events, stats: pd.stats ?? null, lineups: pd.lineups ?? null,
      h2h, h2hAggregate, h2hWindow: null, form,
      ...(twinRatingReport?.suspicious?.length ? { ratingFlags: twinRatingReport.suspicious } : {}),
    },
    timelineSource: events.length ? 'pitchapi' : 'none',
    timelineReconciled: pd.reconciled ?? null,
    sections: {
      ...SECTIONS_EMPTY,
      ...(pd.sections ?? {}),
      events: events.length ? { available: true, source: 'pitchapi' } : { available: false, reason: 'source-has-no-events' },
      stats: pd.stats ? { available: true, source: 'pitchapi' } : { available: false, reason: 'source-has-no-stats' },
      lineups: pd.lineups ? { available: true, source: 'pitchapi' } : { available: false, reason: 'source-has-no-lineups' },
      h2h: h2h.length ? { available: true } : { available: false, reason: 'source-unavailable' },
    },
    meta: {
      leagueId: 'ksa', status, kickoff: hint.kickoff,
      venue: pd.match.venue || hint.venue || '', referee: pd.match.referee ?? '', matchday: null,
    },
    season: `${season.slice(0, 4)}/${String((Number(season.slice(0, 4)) + 1) % 100).padStart(2, '0')}`,
    detailSource: 'pitchapi',
    notes: ['line-ups, events and statistics from PitchAPI; score and table from GOAL'],
    cached: false,
    updatedAt: new Date().toISOString(),
  };
}

async function buildFromPitchFallback({ id, leagueId, pitchKey, fetchImpl, pitchCache, pitchSeasonCache }) {
  const hint = fdFixtureHint(id);
  if (!hint || !pitchKey) return null;
  const league = hint.leagueId || leagueId;
  const code = CODES[league];
  if (!code) return null;
  const season = seasonOf(hint.kickoff);
  const twin = await resolvePitchTwin({
    code, kickoff: hint.kickoff, homeName: hint.homeName, awayName: hint.awayName,
    season, key: pitchKey, cache: pitchSeasonCache, fetchImpl,
  });
  if (!twin) return null;
  const pd = await fetchPitchDetail({ matchId: twin.id, key: pitchKey, cache: pitchCache, fetchImpl, finished: false });
  const m = pd.match ?? {};
  // fetchPitchDetail returns the match in its own mapped shape (homeTeam), not
  // the raw vendor snake_case.
  if (!m.homeTeam?.id || !m.awayTeam?.id) return null;
  const status = m.status === 'finished' ? 'finished'
    : m.status === 'live' || m.status === 'in_play' ? 'live' : 'upcoming';
  const homeId = hint.homeId || `${league}-${m.homeTeam.id}`;
  const awayId = hint.awayId || `${league}-${m.awayTeam.id}`;
  const compLabel = L(COMPETITION_AR[league] ?? NAMES[league]?.ar ?? '', NAMES[league]?.en ?? '');
  const shortOf = (name, given) => {
    const known = String(given ?? '').trim();
    if (known) return known.slice(0, 3).toUpperCase();
    const words = String(name ?? '').replace(/[^A-Za-z ]/g, '').split(/\s+/).filter(Boolean);
    return (words.length > 1 ? words.map((w) => w[0]).join('') : (words[0] ?? '')).slice(0, 3).toUpperCase();
  };
  const team = (tid, name, short, crest) => ({
    id: tid, leagueId: league,
    name: L(AR_CLUBS[normName(name)] ?? name, name),
    short: shortOf(name, short), city: L('', ''), colors: ['#2A3140', '#121722'],
    stadium: venueLabel(m.venue || hint.venue), founded: 0, coach: L('', ''),
    crestUrl: crest || undefined,
  });
  const notes = ['football-data was rate limited; this match was built from PitchAPI'];

  let h2h = [];
  let h2hAggregate = null;
  try {
    const body = await fetchPitchH2H({
      matchId: twin.id, key: pitchKey, cache: pitchCache, fetchImpl, finished: status === 'finished',
    });
    if (body) {
      h2hAggregate = body.aggregate ?? null;
      const sideOf = (name) => (nameScore(name, hint.homeName) >= nameScore(name, hint.awayName) ? homeId : awayId);
      h2h = (body.recent ?? []).map((mm) => h2hRow({
        date: mm.date,
        homeName: mm.homeName, awayName: mm.awayName,
        homeId: sideOf(mm.homeName), awayId: sideOf(mm.awayName),
        homeScore: mm.homeScore, awayScore: mm.awayScore,
        competition: { ar: null, en: null },
      }));
    }
  } catch (e) {
    notes.push(`pitchapi h2h unavailable: ${String(e?.message ?? e)}`);
  }

  let form = [];
  try {
    const fixtures = await fetchPitchFixtures({
      leagueId: m.leagueId, season: seasonOf(m.kickoff) ?? season, key: pitchKey,
      cache: pitchSeasonCache, fetchImpl,
    });
    form = [
      { side: 'home', items: pitchForm(fixtures, { teamId: m.homeTeam.id, arabicName: arabicClub, competition: compLabel }) },
      { side: 'away', items: pitchForm(fixtures, { teamId: m.awayTeam.id, arabicName: arabicClub, competition: compLabel }) },
    ].filter((f) => f.items.length);
  } catch (e) {
    notes.push(`pitchapi form unavailable: ${String(e?.message ?? e)}`);
  }

  const upcoming = status === 'upcoming';
  let events = pd.events ?? [];
  let eventsSource = events.length ? 'pitchapi' : 'none';
  const fixture = {
    id, leagueId: league, homeId, awayId,
    kickoff: hint.kickoff ?? m.kickoff ?? null,
    status,
    minute: num(m.minute) ?? undefined,
    homeScore: upcoming ? null : num(m.scoreHome),
    awayScore: upcoming ? null : num(m.scoreAway),
    round: L(m.round ? `الجولة ${m.round}` : '', m.round ? `Matchday ${m.round}` : ''),
    venue: venueLabel(m.venue || hint.venue),
  };
  // A twin with no events is not the same as a match with no events: the same
  // fixture is on ESPN, which is where /api/live gets its timeline for the big
  // five. Asking here is what stops the detail screen from saying "this source
  // has no events" while the live screen beside it shows them.
  if (!events.length && ESPN_LEAGUES[league]) {
    try {
      const espn = await buildEspnTimeline({
        leagueId: league,
        kickoff: hint.kickoff ?? m.kickoff,
        homeName: hint.homeName || m.homeTeam?.name,
        awayName: hint.awayName || m.awayTeam?.name,
        fetchImpl,
        finished: status === 'finished',
      });
      if ((espn?.events ?? []).length) {
        events = espn.events;
        eventsSource = 'espn';
        notes.push(`events from espn: ${events.length}`);
      }
      // ESPN is also the freshest thing we have for where the match is: the
      // fixture list behind this path is a carried snapshot, so a live match
      // was being drawn with no score and the word "upcoming".
      if (espn?.status && (espn.status.state === 'in' || espn.status.state === 'post')) {
        const st = espn.status.state === 'post' ? 'finished' : 'live';
        if (fixture.status !== st) {
          notes.push(`status from espn: ${st}`);
          fixture.status = st;
        }
        if (espn.status.minute && st === 'live') fixture.minute = espn.status.minute;
        if (espn.score) {
          const espnHomeIsHome = nameScore(espn.score.homeName, hint.homeName) >= nameScore(espn.score.awayName, hint.homeName);
          const h = espnHomeIsHome ? espn.score.home : espn.score.away;
          const a = espnHomeIsHome ? espn.score.away : espn.score.home;
          if (Number.isFinite(h) && Number.isFinite(a)) {
            notes.push(`score from espn (${h}-${a})`);
            fixture.homeScore = h;
            fixture.awayScore = a;
          }
        }
      }
      if (!h2h.length && (espn?.headToHead ?? []).length) {
        const sideOf = (name) => (nameScore(name, hint.homeName) >= nameScore(name, hint.awayName) ? homeId : awayId);
        h2h = espn.headToHead.map((r) => h2hRow({
          date: r.date, homeName: r.homeName, awayName: r.awayName,
          homeId: sideOf(r.homeName), awayId: sideOf(r.awayName),
          homeScore: r.homeScore, awayScore: r.awayScore, competition: { ar: null, en: null },
        }));
        notes.push(`head to head from espn: ${h2h.length}`);
      }
    } catch { /* the honest empty stands */ }
  }
  const startYear = season ? Number(String(season).slice(0, 4)) : null;
  // Ratings and Arabic names, on the path that actually serves a rate-limited
  // football-data match from the PitchAPI twin. This return used to skip them
  // entirely, which is why a Premier League card came back with lineups and no
  // numbers while the same payload replayed by hand had eleven per side.
  let twinRatingReport = null;
  if (pd.lineups) {
    try {
      twinRatingReport = await attachTifoRatings({
        leagueKey: league,
        kickoff: hint.kickoff ?? m.kickoff,
        homeName: hint.homeName || m.homeTeam.name,
        awayName: hint.awayName || m.awayTeam.name,
        lineups: pd.lineups,
        events,
        fetchImpl,
      });
    } catch { twinRatingReport = null; }
    if (twinRatingReport) {
      notes.push(`tifo ratings: ${twinRatingReport.reason ?? `attached ${twinRatingReport.attached ?? 0}`}`);
    }
  }
  return {
    id,
    provider: 'football-data.org',
    leagueId: league,
    competition: compLabel,
    fixture,
    teams: {
      [homeId]: team(homeId, hint.homeName || m.homeTeam.name, hint.homeShort, hint.homeCrest),
      [awayId]: team(awayId, hint.awayName || m.awayTeam.name, hint.awayShort, hint.awayCrest),
    },
    detail: {
      ...emptyDetail(), events, stats: pd.stats ?? null, lineups: pd.lineups ?? null,
      h2h, h2hAggregate, h2hWindow: null, form,
      ...(twinRatingReport?.suspicious?.length ? { ratingFlags: twinRatingReport.suspicious } : {}),
    },
    timelineSource: eventsSource,
    timelineReconciled: pd.reconciled ?? null,
    sections: {
      ...SECTIONS_EMPTY,
      ...(pd.sections ?? {}),
      events: events.length ? { available: true, source: eventsSource } : SECTIONS_EMPTY.events,
      stats: pd.stats ? { available: true, source: 'pitchapi' } : SECTIONS_EMPTY.stats,
      lineups: pd.lineups ? { available: true, source: 'pitchapi' } : SECTIONS_EMPTY.lineups,
      h2h: h2h.length ? { available: true } : { available: false, reason: 'source-unavailable' },
    },
    meta: {
      leagueId: league, status, kickoff: fixture.kickoff,
      venue: m.venue || hint.venue || '', referee: m.referee ?? '', matchday: m.round ? num(m.round) : null,
    },
    season: startYear ? `${startYear}/${String((startYear + 1) % 100).padStart(2, '0')}` : null,
    fallback: { source: 'pitchapi', reason: 'football-data rate limit' },
    notes,
    cached: false,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * The same fixture, from ESPN, when football-data refuses and PitchAPI has no
 * twin for it.
 *
 * This is the last route before an error page. A finished match that answers
 * "the source is busy" is an empty screen for the reader, and ESPN holds the
 * goals, the score and the previous meetings for every big-five fixture. What it
 * does not hold is line-ups, so there are no ratings on this path - the sections
 * say that rather than pretending.
 */
async function buildFromEspnFallback({ id, leagueId, fetchImpl, espnCache }) {
  const hint = fdFixtureHint(id);
  if (!hint?.homeName || !hint?.awayName) return null;
  const league = hint.leagueId || leagueId;
  if (!ESPN_LEAGUES[league]) return null;
  const ko = hint.kickoff ? Date.parse(hint.kickoff) : NaN;
  const finished = hint.status === 'finished' || (Number.isFinite(ko) && Date.now() - ko > 3 * 3600_000);
  let espn = null;
  try {
    espn = await buildEspnTimeline({
      leagueId: league,
      kickoff: hint.kickoff,
      homeName: hint.homeName,
      awayName: hint.awayName,
      fetchImpl,
      cache: espnCache,
      finished,
    });
  } catch { return null; }
  const events = espn?.events ?? [];
  const h2hRows = espn?.headToHead ?? [];
  if (!events.length && !h2hRows.length && !espn?.score) return null;

  const state = espn?.status?.state ?? null;
  const status = state === 'in' ? 'live' : state === 'post' ? 'finished' : 'upcoming';
  const homeId = hint.homeId || `${league}-${normName(hint.homeName)}`;
  const awayId = hint.awayId || `${league}-${normName(hint.awayName)}`;
  const sideOf = (name) => (nameScore(name, hint.homeName) >= nameScore(name, hint.awayName) ? homeId : awayId);
  const h2h = h2hRows.map((r) => h2hRow({
    date: r.date, homeName: r.homeName, awayName: r.awayName,
    homeId: sideOf(r.homeName), awayId: sideOf(r.awayName),
    homeScore: r.homeScore, awayScore: r.awayScore, competition: { ar: null, en: null },
  }));
  let homeScore = null;
  let awayScore = null;
  if (espn?.score && status !== 'upcoming') {
    const espnHomeIsHome = nameScore(espn.score.homeName, hint.homeName) >= nameScore(espn.score.awayName, hint.homeName);
    homeScore = espnHomeIsHome ? espn.score.home : espn.score.away;
    awayScore = espnHomeIsHome ? espn.score.away : espn.score.home;
  }
  const startYear = hint.kickoff ? Number(String(hint.kickoff).slice(0, 4)) : null;
  const compLabel = L(COMPETITION_AR[league] ?? NAMES[league]?.ar ?? '', NAMES[league]?.en ?? '');
  const teamOf = (tid, name, short, crest) => ({
    id: tid, leagueId: league,
    name: L(AR_CLUBS[normName(name)] ?? name, name),
    short: String(short || '').slice(0, 3).toUpperCase(), city: L('', ''), colors: ['#2A3140', '#121722'],
    stadium: venueLabel(hint.venue), founded: 0, coach: L('', ''),
    crestUrl: crest || undefined,
  });
  const fixture = {
    id, leagueId: league, homeId, awayId,
    kickoff: hint.kickoff ?? null,
    status,
    minute: status === 'live' ? (espn?.status?.minute ?? undefined) : undefined,
    homeScore,
    awayScore,
    round: L('', ''),
    venue: venueLabel(hint.venue),
  };
  return {
    id,
    provider: 'football-data.org',
    leagueId: league,
    competition: compLabel,
    fixture,
    teams: {
      [homeId]: teamOf(homeId, hint.homeName, hint.homeShort, hint.homeCrest),
      [awayId]: teamOf(awayId, hint.awayName, hint.awayShort, hint.awayCrest),
    },
    detail: {
      ...emptyDetail(), events, stats: espn?.stats ?? null, lineups: null,
      h2h, h2hAggregate: null, h2hWindow: null, form: [],
    },
    timelineSource: events.length ? 'espn' : 'none',
    timelineReconciled: null,
    sections: {
      ...SECTIONS_EMPTY,
      events: events.length ? { available: true, source: 'espn' } : { available: false, reason: 'source-has-no-events' },
      stats: espn?.stats ? { available: true, source: 'espn' } : { available: false, reason: 'source-has-no-stats' },
      lineups: {
        available: false,
        reason: 'provider-no-lineups',
        note: {
          ar: 'المصدر الذي خدم هذه المباراة لا ينشر التشكيلات، فلا يوجد تشكيل ولا تقييمات.',
          en: 'The source that served this match publishes no line-ups, so there is no formation and no ratings.',
        },
      },
      h2h: h2h.length ? { available: true } : { available: false, reason: 'source-unavailable' },
    },
    meta: {
      leagueId: league, status, kickoff: fixture.kickoff,
      venue: hint.venue ?? '', referee: '', matchday: null,
    },
    season: startYear ? `${startYear}/${String((startYear + 1) % 100).padStart(2, '0')}` : null,
    fallback: { source: 'espn', reason: 'football-data refused this match' },
    notes: [
      'football-data refused this match; served from ESPN',
      events.length ? `events from espn: ${events.length}` : 'espn has no events for this fixture',
      ...(h2h.length ? [`head to head from espn: ${h2h.length}`] : []),
    ],
    cached: false,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * One match's detail, from whichever provider can answer.
 *
 * `fetchImpl` and `gate` are injected so the mapping can be tested without a
 * key, and so production keeps sharing the one rate budget.
 */
/**
 * The live snapshot's events, in the shape the rest of the app reads.
 *
 * The stored match resource can be hours behind - it called a 5-2 match "upcoming" -
 * while the live snapshot carries the goals, the cards and the substitutions with
 * their minute. The types are the vendor's own words: goal, penalty, own_goal,
 * yellow_card, red_card, second_yellow, substitution.
 */
export function mapLiveEvents(events, match = {}) {
  if (!Array.isArray(events) || !events.length) return [];
  const homeId = match?.homeTeam?.id ?? null;
  const typeOf = (t) => {
    const v = String(t ?? '').toLowerCase();
    if (v === 'goal') return 'goal';
    if (v === 'penalty') return 'penalty';
    if (v === 'own_goal') return 'own-goal';
    if (v === 'yellow_card' || v === 'yellowcard') return 'yellow';
    if (v === 'red_card' || v === 'redcard') return 'red';
    if (v === 'second_yellow') return 'red';
    if (v === 'substitution') return 'sub';
    return null;
  };
  const out = [];
  for (const e of events) {
    const type = typeOf(e?.type);
    if (!type) continue;
    const minute = Number.isFinite(Number(e?.minute)) ? Number(e.minute) : null;
    const added = Number.isFinite(Number(e?.added)) ? Number(e.added) : null;
    const person = (ref) => (ref?.name ? L(String(ref.name), String(ref.name)) : L('', ''));
    // A substitution names its two players, not `player`, so the row takes the one
    // coming on; the detail keeps both. Without this the row drew an empty name.
    const who = type === 'sub' ? (person(e?.player_in) ?? L('', '')) : (person(e?.player) ?? L('', ''));
    const detail = type === 'sub'
      ? L(`دخل: ${e?.player_in?.name ?? ''} — خرج: ${e?.player_out?.name ?? ''}`, `In: ${e?.player_in?.name ?? ''} — out: ${e?.player_out?.name ?? ''}`)
      : (e?.detail ? L(String(e.detail), String(e.detail)) : null);
    out.push({
      id: `pa-live-${match?.id ?? ''}-${out.length}`,
      minute,
      ...(added ? { added } : {}),
      sortKey: (minute ?? 999) + (added ? added / 100 : 0),
      type,
      side: homeId && e?.team_id ? (String(e.team_id) === String(homeId) ? 'home' : 'away') : null,
      player: who,
      ...(detail ? { detail } : {}),
      source: 'pitchapi-live',
    });
  }
  return out.sort((a, b) => a.sortKey - b.sortKey);
}

/**
 * The live statistics' names in Arabic.
 *
 * The vendor sends English titles ("Ball possession", "Expected goals (xG)"). Passing
 * those through as the Arabic label put English in an Arabic screen. These are the keys
 * the live snapshot actually uses; anything not listed keeps the vendor's own title
 * rather than being invented.
 */
export const LIVE_STAT_AR = {
  // The stored resource's own keys, so a finished match's statistics get Arabic labels
  // from the same table as a live one's.
  shotsOnTarget: 'تسديدات على المرمى',
  shotsOffTarget: 'تسديدات خارج المرمى',
  blockedShots: 'تسديدات مصدودة',
  yellow: 'بطاقات صفراء',
  red: 'بطاقات حمراء',
  xg: 'الأهداف المتوقعة (xG)',
  passAccuracy: 'دقة التمرير',
  possession: 'الاستحواذ',
  shots: 'التسديدات',
  ballpossesion: 'الاستحواذ',
  ball_possession: 'الاستحواذ',
  possession: 'الاستحواذ',
  expected_goals: 'الأهداف المتوقعة (xG)',
  total_shots: 'التسديدات',
  shotsontarget: 'تسديدات على المرمى',
  shots_on_target: 'تسديدات على المرمى',
  shots_off_target: 'تسديدات خارج المرمى',
  blocked_shots: 'تسديدات مصدودة',
  corners: 'الركنيات',
  fouls: 'الأخطاء',
  offsides: 'التسلل',
  yellow_cards: 'بطاقات صفراء',
  red_cards: 'بطاقات حمراء',
  accurate_passes: 'تمريرات صحيحة',
  total_passes: 'التمريرات',
  passes: 'التمريرات',
  pass_accuracy: 'دقة التمرير',
  big_chance: 'فرص كبيرة',
  big_chance_missed_title: 'فرص كبيرة مهدرة',
  saves: 'تصديات',
  tackles: 'التحامات',
  interceptions: 'اعتراضات',
  clearances: 'إبعاد',
  aerials_won: 'كرات هوائية مكسوبة',
  duels_won: 'ثنائيات مكسوبة',
  duel_won: 'ثنائيات مكسوبة',
  ground_duels_won: 'ثنائيات أرضية مكسوبة',
  shotsofftarget: 'تسديدات خارج المرمى',
  shots_inside_box: 'تسديدات داخل المنطقة',
  shots_outside_box: 'تسديدات خارج المنطقة',
  own_half_passes: 'تمريرات في الملعب الدفاعي',
  opposition_half_passes: 'تمريرات في ملعب الخصم',
  accurate_crosses: 'عرضيات صحيحة',
  long_balls_accurate: 'كرات طويلة صحيحة',
  player_throws: 'رميات تماس',
  touches_opp_box: 'لمسات داخل منطقة الخصم',
  tackles: 'التحامات',
  shot_blocks: 'تسديدات مصدودة',
  keeper_saves: 'تصديات الحارس',
  saves: 'تصديات',
  dribbles_succeeded: 'مراوغات ناجحة',
};

/** The Arabic name of a statistics key, however the vendor spelled it. */
export function arabicStatLabel(key) {
  const raw = String(key ?? '');
  const bare = raw.replace(/^matchstats\.headers\./i, '');
  const norm = (v) => String(v).toLowerCase().replace(/[^a-z0-9]/g, '');
  return LIVE_STAT_AR[raw]
    ?? LIVE_STAT_AR[bare]
    ?? LIVE_STAT_AR[raw.toLowerCase()]
    ?? LIVE_STAT_AR[bare.toLowerCase()]
    ?? LIVE_STAT_AR[norm(raw)]
    ?? LIVE_STAT_AR[norm(bare)]
    ?? null;
}

/**
 * A stored match's statistics, labelled.
 *
 * The installed app reads `stats` as { key: [home, away] } and knows nothing else. The
 * better screen needs names, so the same numbers are offered a second time as
 * `statsFull` - nothing is removed and nothing changes shape for the client that is
 * already on his phone.
 */
export function statsFullFromStored(stats) {
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return null;
  const out = {};
  for (const [key, pair] of Object.entries(stats)) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const label = arabicStatLabel(key);
    out[key] = {
      ar: label ?? String(key),
      en: humanStatLabel(key),
      home: pair[0],
      away: pair[1],
    };
  }
  return Object.keys(out).length ? out : null;
}

/** "shotsOnTarget" -> "Shots on target", for the English side of a label. */
function humanStatLabel(key) {
  const spaced = String(key).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ').trim();
  return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : String(key);
}

/**
 * The live snapshot's statistics in both shapes: `stats` exactly as the installed app
 * reads them, and `statsFull` with names. The live keys are the vendor's, so they are
 * mapped onto the app's own keys where the two mean the same thing.
 */
const LIVE_KEY_TO_APP = {
  ballpossesion: 'possession', ball_possession: 'possession', possession: 'possession',
  expected_goals: 'xg', xg: 'xg',
  total_shots: 'shots', shots: 'shots',
  shotsontarget: 'shotsOnTarget', shots_on_target: 'shotsOnTarget',
  corners: 'corners', fouls: 'fouls', offsides: 'offsides',
  yellow_cards: 'yellow', red_cards: 'red',
  total_passes: 'passes', passes: 'passes', accurate_passes: 'passes',
  pass_accuracy: 'passAccuracy',
};

export function mapLiveStats(stats) {
  if (!Array.isArray(stats) || !stats.length) return null;
  const pairs = {};
  const full = {};
  for (const s of stats) {
    const rawKey = String(s?.key ?? '').trim();
    if (!rawKey) continue;
    const key = LIVE_KEY_TO_APP[rawKey.toLowerCase()] ?? rawKey;
    const home = s?.home ?? null;
    const away = s?.away ?? null;
    const toNum = (v) => {
      const n = Number(String(v ?? '').replace(/[^0-9.\-]/g, ''));
      return Number.isFinite(n) && String(v ?? '').trim() !== '' ? n : null;
    };
    const h = toNum(home);
    const a = toNum(away);
    // Only the app's own keys go into `stats`, in its shape. A vendor key we have no
    // equivalent for still appears in statsFull, where the name explains it.
    if (LIVE_KEY_TO_APP[rawKey.toLowerCase()] && h !== null && a !== null) pairs[key] = [h, a];
    const label = arabicStatLabel(rawKey) ?? arabicStatLabel(key);
    full[key] = { ar: label ?? (s?.title ?? rawKey), en: s?.title ?? humanStatLabel(key), home, away };
  }
  return {
    stats: Object.keys(pairs).length ? pairs : null,
    statsFull: Object.keys(full).length ? full : null,
  };
}

/**
 * The timeline, attributed to the eleven on the pitch.
 *
 * The formation screen draws a ball on the scorer and a card on the booked player, and
 * the data to do it is in the timeline already - it was simply never joined to the
 * line-ups, so every player carried goals 0. The join matches the event to a player by
 * id where the event has one and by name, on the right side, where it does not: the
 * timeline carries Arabic and Latin names, so either spelling matches.
 *
 * The score is the number the header shows, so the goals counted here are checked
 * against it. A timeline that does not add up says so instead of drawing a number that
 * contradicts the score above it.
 */
export function applyContributions(lineups, events, { homeScore = null, awayScore = null } = {}) {
  if (!Array.isArray(lineups) || !lineups.length || !Array.isArray(events)) return { lineups, report: null };
  const norm = (v) => String(v ?? '').trim().toLowerCase();
  const sides = new Map(lineups.map((l) => [l.side, [...(l.starters ?? []), ...(l.bench ?? [])]]));
  const found = new Map(); // player object -> tally
  const bump = (player, field) => {
    if (!player) return;
    const t = found.get(player) ?? { goals: 0, assists: 0, yellow: 0, red: 0, ownGoals: 0 };
    t[field] = (t[field] ?? 0) + 1;
    found.set(player, t);
  };
  const find = (side, name) => {
    const n = norm(name);
    if (!n) return null;
    for (const p of sides.get(side) ?? []) {
      if (norm(p?.name?.ar) === n || norm(p?.name?.en) === n) return p;
    }
    return null;
  };
  const tally = { home: { goals: 0, yellow: 0, red: 0 }, away: { goals: 0, yellow: 0, red: 0 } };
  for (const e of events) {
    const side = e?.side === 'away' ? 'away' : e?.side === 'home' ? 'home' : null;
    if (!side) continue;
    const type = String(e?.type ?? '');
    const player = find(side, e?.player?.ar || e?.player?.en);
    if (type === 'goal' || type === 'penalty') {
      tally[side].goals += 1;
      bump(player, 'goals');
      const assistName = e?.assist?.ar || e?.assist?.en;
      if (assistName) bump(find(side, assistName), 'assists');
    } else if (type === 'own-goal') {
      // An own goal counts for the other side on the scoreboard, and on this player's
      // own line as an own goal.
      tally[side === 'home' ? 'away' : 'home'].goals += 1;
      bump(player, 'ownGoals');
    } else if (type === 'yellow') {
      tally[side].yellow += 1;
      bump(player, 'yellow');
    } else if (type === 'red') {
      tally[side].red += 1;
      bump(player, 'red');
    }
  }
  // The timeline decides the numbers, so a player who carried goals from an earlier
  // partial join is set from it rather than added to it.
  const withTally = (p) => {
    const t = found.get(p);
    const prev = p?.contributions ?? {};
    return {
      ...p,
      contributions: {
        goals: t?.goals ?? prev.goals ?? 0,
        assists: Math.max(t?.assists ?? 0, prev.assists ?? 0),
        yellow: t?.yellow ?? prev.yellow ?? 0,
        red: t?.red ?? prev.red ?? 0,
        ...(t?.ownGoals ? { ownGoals: t.ownGoals } : {}),
      },
    };
  };
  const out = lineups.map((l) => ({
    ...l,
    starters: (l.starters ?? []).map(withTally),
    bench: (l.bench ?? []).map(withTally),
  }));
  const consistentHome = homeScore === null || Number(homeScore) === tally.home.goals;
  const consistentAway = awayScore === null || Number(awayScore) === tally.away.goals;
  return {
    lineups: out,
    report: {
      homeGoals: tally.home.goals,
      awayGoals: tally.away.goals,
      homeYellow: tally.home.yellow,
      awayYellow: tally.away.yellow,
      homeRed: tally.home.red,
      awayRed: tally.away.red,
      consistent: consistentHome && consistentAway,
      ...(consistentHome && consistentAway ? {} : { note: L('أحداث الشاشة مش متطابقة مع النتيجة', 'The timeline does not add up to the scoreline') }),
    },
  };
}

export async function buildMatchDetail({
  id, leagueId = '', key = '', pitchKey = '', fetchImpl = fetch, gate = fdGate,
  seasonCache = createSeasonCache(), espnCache = createEspnCache(), pitchCache = null,
  pitchSeasonCache = createPitchSeasonCache(),
} = {}) {
  const parsed = parseMatchId(id);
  const base = {
    id,
    provider: parsed.provider,
    leagueId,
    detail: emptyDetail(),
    sections: { ...SECTIONS_EMPTY },
    meta: {},
    notes: [],
    cached: false,
    updatedAt: new Date().toISOString(),
  };

  if (parsed.provider !== 'football-data.org') {
    const vendorMatch = parsePitchMatchId(id);
    if (vendorMatch) {
      // PitchAPI is the primary source for match detail on every competition it
      // covers: Egypt today, and any other PitchAPI league the app serves. Its
      // free key carries events, statistics and lineups; until this, an
      // Egyptian match said the source had nothing while the source had three
      // goals with scorer and minute.
      try {
        const pitch = await fetchPitchDetail({
          matchId: vendorMatch, key: pitchKey, cache: pitchCache, fetchImpl, finished: false,
        });
        const m = pitch.match ?? {};
        // The vendor's word first, the clock when the word is one we do not know:
        // see resolveStatus for why a match in play must never read as upcoming.
        const resolved = resolveStatus({ vendorStatus: m.status, kickoff: m.kickoff ?? m.time_utc ?? null });
        let status = resolved.status;
        let statusSource = resolved.statusSource;
        // A match in play is read from the vendor's live snapshot, not from the stored
        // match resource: the stored one is what said "not started" during a match.
        let liveSnap = null;
        // Ask the live endpoint from just before kick-off, not only once our own state
        // says "live": the vendor's stored resource lags the whistle, and the snapshot
        // knows the match started the moment it does. Outside that window the snapshot
        // says live:false and the state stands.
        const kickoffMs = Date.parse(m.kickoff ?? m.time_utc ?? '');
        const nearWindow = Number.isFinite(kickoffMs)
          && Date.now() >= kickoffMs - 5 * 60_000 && Date.now() <= kickoffMs + 3 * 60 * 60_000;
        if (status === 'live' || (status === 'upcoming' && nearWindow)) {
          liveSnap = await fetchPitchLive({ matchId: vendorMatch, key: pitchKey, fetchImpl }).catch(() => null);
          // The snapshot is the authority on the state of the match: it says
          // `not_started`, `started` or `finished`, and it is what turned a 5-2 match
          // that the fixtures resource still called "upcoming" into a finished one.
          if (liveSnap?.status === 'finished') { status = 'finished'; statusSource = 'vendor-live'; }
          else if (liveSnap?.status === 'started') { status = 'live'; statusSource = 'vendor-live'; }
          // The snapshot overrules a clock guess the other way too.
          else if (status === 'live' && statusSource === 'clock' && liveSnap
            && /not[_-]?started|schedul|pre[_-]?match|timed/i.test(String(liveSnap.status ?? ''))) { status = 'upcoming'; statusSource = 'vendor-live'; }
        }
        // The fixture and its two clubs, in the app's own shape, so a deep link
        // to a match the loaded day feed does not carry still has a match to
        // open. The ids match the dataset's: <leagueId>-<vendorTeamId>.
        const paAppId = (vendorTeamId) => `${leagueId || `pa-${m.leagueId ?? ''}`}-${vendorTeamId}`;
        const paTeam = (t) => ({
          id: paAppId(t?.id),
          leagueId,
          name: L(arabicClub(t?.name ?? ''), t?.name ?? ''),
          short: String(t?.name ?? '').replace(/[^A-Za-z ]/g, '').split(/\s+/).filter(Boolean).map((w) => w[0]).join('').slice(0, 3).toUpperCase(),
          city: L('', ''),
          colors: ['#2A3140', '#121722'],
          stadium: venueLabel(m.venue),
          founded: 0,
          coach: L('', ''),
          crestUrl: t?.image_url ?? undefined,
        });
        // Each team's own last five, from the competition's fixture list the twin
        // lookup already caches. Head-to-head answers a different question: what
        // these two did to each other, not how each is playing.
        let paForm = [];
        let paFixtures = [];
        if (m.homeTeam?.id && m.awayTeam?.id) {
          try {
            const fixtures = await fetchPitchFixtures({
              leagueId: m.leagueId,
              season: seasonOf(m.kickoff),
              key: pitchKey,
              cache: pitchSeasonCache,
              fetchImpl,
            });
            paFixtures = fixtures;
            const arabic = arabicClub;
            const comp = { ar: 'الدوري المصري', en: 'Egyptian Premier League' };
            paForm = [
              { side: 'home', items: pitchForm(fixtures, { teamId: m.homeTeam.id, arabicName: arabic, competition: comp }) },
              { side: 'away', items: pitchForm(fixtures, { teamId: m.awayTeam.id, arabicName: arabic, competition: comp }) },
            ].filter((f) => f.items.length);
          } catch (e) {
            base.notes.push(`pitchapi form unavailable: ${String(e?.message ?? e)}`);
          }
        }

        // Head to head from PitchAPI's own resource: it already spans every
        // competition the two clubs have met in, and carries the aggregate.
        let paH2H = [];
        let paH2HAggregate = null;
        try {
          const h2hBody = await fetchPitchH2H({
            matchId: vendorMatch, key: pitchKey, cache: pitchCache, fetchImpl,
            finished: status === 'finished',
          });
          if (h2hBody) {
            paH2HAggregate = h2hBody.aggregate;
            // A meeting is labelled with its competition only when the same
            // fixture - same day, same two clubs - is in a competition list we
            // already hold. Everything else stays null rather than guessed, and
            // the card shows those rows without a competition chip.
            // Two seasons of this competition, not one: PitchAPI keeps the
            // current season and the one before, and a meeting from last season
            // is exactly the kind a reader wants labelled.
            const seasons = new Set([seasonOf(m.kickoff)]);
            const prev = seasonOf(m.kickoff);
            if (prev) {
              const startYear = Number(prev.slice(0, 4)) - 1;
              seasons.add(`${startYear}/${startYear + 1}`);
            }
            const byFixture = new Map();
            for (const season of [...seasons].filter(Boolean)) {
              try {
                const list = season === seasonOf(m.kickoff)
                  ? paFixtures
                  : await fetchPitchFixtures({ leagueId: m.leagueId, season, key: pitchKey, cache: pitchSeasonCache, fetchImpl });
                for (const f of list) {
                  const day = String(f?.time_utc ?? f?.date ?? '').slice(0, 10);
                  if (!day) continue;
                  byFixture.set(`${day}|${f?.home_team?.id}|${f?.away_team?.id}`, f);
                }
              } catch { /* an older season we cannot read is one fewer label */ }
            }
            const compLabel = {
              ar: PITCH_LEAGUES.find((l) => l.id === m.leagueId)?.name?.ar ?? null,
              en: PITCH_LEAGUES.find((l) => l.id === m.leagueId)?.name?.en ?? null,
            };
            paH2H = h2hBody.recent.map((mm) => h2hRow({
              date: mm.date,
              homeName: mm.homeName,
              awayName: mm.awayName,
              homeId: `${leagueId || `pa-${m.leagueId ?? ''}`}-${mm.homeId}`,
              awayId: `${leagueId || `pa-${m.leagueId ?? ''}`}-${mm.awayId}`,
              homeScore: mm.homeScore,
              awayScore: mm.awayScore,
              competition: byFixture.has(`${String(mm.date ?? '').slice(0, 10)}|${mm.homeId}|${mm.awayId}`)
                ? compLabel
                : { ar: null, en: null },
            }));
          }
        } catch (e) {
          base.notes.push(`pitchapi h2h unavailable: ${String(e?.message ?? e)}`);
        }

        // Per-player ratings from tifo, when this fixture resolves to exactly one
        // of theirs. A miss leaves every starter without a rating, and the badge
        // simply does not draw.
        let ratingReport = null;
        if (pitch.lineups) {
          try {
            ratingReport = await attachTifoRatings({
              leagueKey: tifoLeagueKey(leagueId, m.leagueId),
              kickoff: m.kickoff,
              homeName: m.homeTeam?.name,
              awayName: m.awayTeam?.name,
              lineups: pitch.lineups,
              events: pitch.events,
              fetchImpl,
            });
          } catch { ratingReport = null; }
        }
        // Why the badges are or are not on the card, on the path that serves
        // every PitchAPI competition. The payload carries `notes`, so the reason
        // a rating pass came back empty is visible instead of a silent zero.
        if (ratingReport) {
          base.notes.push(`tifo ratings: ${ratingReport.reason ?? `attached ${ratingReport.attached ?? 0}`}`);
        }
        if (ratingReport?.suspicious?.length) ratingReport = { ...ratingReport };
        // What the timeline and the statistics are built from: the stored resource
        // when it has them, the live snapshot when it does not.
        const mergedEvents = (pitch.events ?? []).length ? pitch.events : mapLiveEvents(liveSnap?.events, m);
        // Two shapes for the statistics, deliberately. `stats` stays exactly what the
        // installed app reads - { key: [home, away] } - and `statsFull` carries the same
        // numbers with names, for the build that will show them. Nothing is removed, so
        // the phone he is holding keeps working.
        const liveStats = mapLiveStats(liveSnap?.stats);
        const mergedStats = pitch.stats ?? liveStats?.stats ?? null;
        const mergedStatsFull = pitch.stats ? statsFullFromStored(pitch.stats) : (liveStats?.statsFull ?? null);
        // The timeline joined onto the formation: the ball on the scorer, the card on
        // the booked player, checked against the scoreline.
        const contributionResult = applyContributions(pitch.lineups, mergedEvents, {
          homeScore: liveSnap?.score_home ?? m.scoreHome ?? null,
          awayScore: liveSnap?.score_away ?? m.scoreAway ?? null,
        });
        if (contributionResult?.report && !contributionResult.report.consistent) {
          base.notes.push('contributions do not add up to the scoreline');
        }
        const paFixture = m.homeTeam && m.awayTeam
          ? {
            id,
            leagueId,
            homeId: paAppId(m.homeTeam.id),
            awayId: paAppId(m.awayTeam.id),
            kickoff: m.kickoff ?? null,
            status,
            homeScore: status === 'upcoming' ? null : (liveSnap?.score_home ?? m.scoreHome),
            awayScore: status === 'upcoming' ? null : (liveSnap?.score_away ?? m.scoreAway),
            round: L(m.round ? `الجولة ${m.round}` : '', m.round ? `Matchday ${m.round}` : ''),
            venue: venueLabel(m.venue),
          }
          : null;
        return {
          ...base,
          provider: 'pitchapi',
          competition: L(
            PITCH_LEAGUES.find((l) => l.id === m.leagueId)?.name?.ar ?? '',
            PITCH_LEAGUES.find((l) => l.id === m.leagueId)?.name?.en ?? '',
          ),
          ...(paFixture ? {
            fixture: paFixture,
            teams: { [paFixture.homeId]: paTeam(m.homeTeam), [paFixture.awayId]: paTeam(m.awayTeam) },
          } : {}),
          detail: {
            ...emptyDetail(),
            events: mergedEvents,
            stats: mergedStats,
            ...(mergedStatsFull ? { statsFull: mergedStatsFull } : {}),
            lineups: contributionResult?.lineups ?? pitch.lineups,
            form: paForm, h2h: paH2H, h2hAggregate: paH2HAggregate,
            ...(ratingReport?.suspicious?.length ? { ratingFlags: ratingReport.suspicious } : {}),
          },
          timelineSource: (pitch.events ?? []).length ? 'pitchapi' : ((liveSnap?.events ?? []).length ? 'pitchapi-live' : 'none'),
          timelineReconciled: pitch.reconciled,
          // What the live endpoint said, and how old it is. A snapshot that the vendor
          // is serving while it fetches a fresher one says so, so a screen never reads a
          // repeated score as a live one.
          ...(liveSnap ? {
            live: {
              source: 'pitchapi',
              live: Boolean(liveSnap.live),
              status: liveSnap.status ?? null,
              minute: liveSnap.clock?.minute ?? null,
              added: liveSnap.clock?.added ?? null,
              period: liveSnap.clock?.period ?? null,
              display: liveSnap.clock?.display ?? null,
              fetchedAt: liveSnap.fetched_at ?? null,
              ageSeconds: liveSnap.age_seconds ?? null,
              stale: Boolean(liveSnap.stale),
              events: (liveSnap.events ?? []).length,
              stats: (liveSnap.stats ?? []).length,
              lineups: Boolean(liveSnap.lineups),
            },
          } : {}),
          sections: {
            ...SECTIONS_EMPTY,
            ...pitch.sections,
            // The stored resource and the live snapshot are two sources for the same
            // two sections; the answer names the one that actually filled them.
            events: mergedEvents.length
              ? { available: true, source: (pitch.events ?? []).length ? 'pitchapi' : 'pitchapi-live' }
              : { available: false, reason: 'provider-no-events' },
            stats: mergedStats
              ? { available: true, source: pitch.stats ? 'pitchapi' : 'pitchapi-live' }
              : { available: false, reason: 'provider-no-stats' },
            contributions: contributionResult?.lineups
              ? { available: true, source: mergedEvents.length ? (pitch.events ?? []).length ? 'pitchapi' : 'pitchapi-live' : 'none', ...(contributionResult.report ?? {}) }
              : { available: false, reason: 'no-lineups' },
            // The head-to-head is the vendor's own resource, not this season's fixture
            // list, so its section follows what it actually answered: the empty default
            // said "no-season-fixtures" while the detail carried a meeting from last
            // November, which is a section the app would have hidden with the data
            // already in the payload.
            h2h: paH2H.length
              ? { available: true, source: 'pitchapi-h2h', meetings: paH2H.length }
              : { available: false, reason: 'no-previous-meetings' },
          },
          meta: {
            leagueId,
            status,
            // The minute a live match is in. The vendor sends one while a match is in
            // play and the elapsed time covers it when it does not, marked the same way
            // the live row marks it - a screen showing "63" beside a score needs to
            // know whether that 63 came from the referee's clock or from arithmetic.
            ...(() => {
              const liveMinute = liveSnap?.clock?.minute ?? null;
              const { minute, minuteComputed } = minuteFor({ vendorMinute: liveMinute ?? m.minute, kickoff: m.kickoff ?? null, status });
              return { minute, minuteComputed, statusSource };
            })(),
            kickoff: m.kickoff ?? null,
            venue: m.venue ?? '',
            referee: m.referee ?? '',
            matchday: m.round ? num(m.round) : null,
            // The match page draws the same state the day row does: begun, numbers late.
            // A flag, not a status word - the status stays `upcoming` because what is
            // missing is our numbers, not the match.
            ...(startedWaitingFor({ status, kickoff: m.kickoff ?? null }) ? { startedWaiting: true } : {}),
          },
          // base.notes carries anything this branch recorded, such as a form
          // fetch that failed; dropping it hid the reason a form strip was empty.
          notes: [...base.notes, ...pitch.notes],
        };
      } catch (e) {
        return {
          ...base,
          provider: 'pitchapi',
          notes: [`pitchapi match detail unavailable: ${String(e?.message ?? e)}`],
        };
      }
    }
    // GOAL API ids: fixtures, scores and tables, and nothing in-match on the
    // free plan we hold. Say it once, in one place, so the app can print it.
    //
    // The lineup state is typed, not an empty list: "the source publishes no
    // sheet" is a different thing from "the sheet is not out yet" and from "we
    // could not reach it", and the app has to draw them differently. A Saudi
    // match is the case that matters - the pitch view cannot be drawn from
    // nothing, so the card shows the plain list and one line saying why, instead
    // of eleven players in invented positions.
    // Saudi first: GOAL has no sheet, PitchAPI has one, and the resolution is
    // only taken when it is unambiguous. A miss falls through to the typed state.
    if (String(leagueId) === 'ksa') {
      try {
        const saudi = await buildFromPitchSaudi({ id, leagueId, pitchKey, fetchImpl, pitchCache, pitchSeasonCache });
        if (saudi) return saudi;
        base.notes.push('no unambiguous pitchapi match for this saudi fixture');
      } catch (e) {
        base.notes.push(`pitchapi saudi twin unavailable: ${String(e?.message ?? e)}`);
      }
    }
    return {
      ...base,
      // base.notes carries why the Saudi twin was not used; dropping it here is
      // what hides a resolution that failed from the next person debugging it.
      notes: [...base.notes, 'this provider carries no match events, statistics or lineups'],
      lineupState: 'source-has-no-lineups',
      sections: {
        ...SECTIONS_EMPTY,
        events: { available: false, reason: 'source-has-no-events' },
        stats: { available: false, reason: 'source-has-no-stats' },
        lineups: {
          available: false,
          reason: 'source-has-no-lineups',
          note: {
            ar: 'مصدر بيانات هذا الدوري لا ينشر التشكيلات، فلا يوجد تشكيل ولا مراكز لاعبين.',
            en: 'This competition’s data source publishes no line-ups, so there is no formation or player placement.',
          },
        },
      },
    };
  }
  if (!key) throw new Error('server has no FOOTBALL_DATA_KEY configured');

  let raw;
  try {
    raw = await fdGet(`/matches/${parsed.vendorId}`, { key, fetchImpl, gate, scope: leagueId });
  } catch (e) {
    // A rate limit is not "this match does not exist". PitchAPI can answer the
    // same fixture under the same app id, so the reader gets the match.
    // A refusal is a rate limit, a timeout or a dropped connection - not "this
    // match does not exist". A 404 is the vendor answering about the fixture
    // itself, and that is the one case that is still an error.
    const message = String(e?.message ?? e);
    const refused = e?.status === 429
      || e?.status === 503
      || e?.status >= 500
      || e?.name === 'AbortError'
      || /\b429\b|\b5\d\d\b|timed out|timeout|fetch failed|ECONNRESET|socket hang up/i.test(message);
    if (!refused) throw e;
    const fromPitch = await buildFromPitchFallback({ id, leagueId, pitchKey, fetchImpl, pitchCache, pitchSeasonCache });
    if (fromPitch) return fromPitch;
    // PitchAPI has no twin for this fixture. ESPN does, for every big-five
    // competition, and it is not the vendor that just refused us: a finished
    // match should never answer "the source is busy".
    const fromEspn = await buildFromEspnFallback({ id, leagueId, fetchImpl, espnCache });
    if (fromEspn) return fromEspn;
    throw e;
  }
  const mapped = mapFdMatch(raw, { leagueId });
  const league = mapped.meta.leagueId || leagueId;
  // Record the fixture, so a later refusal for this id can be answered from
  // PitchAPI instead of failing.
  rememberFdFixture({
    id, leagueId: league,
    homeId: `${league}-${raw?.homeTeam?.id}`, awayId: `${league}-${raw?.awayTeam?.id}`,
    kickoff: raw?.utcDate,
    homeName: raw?.homeTeam?.name ?? '', awayName: raw?.awayTeam?.name ?? '',
    homeShort: raw?.homeTeam?.tla ?? '', awayShort: raw?.awayTeam?.tla ?? '',
    homeCrest: raw?.homeTeam?.crest ?? '', awayCrest: raw?.awayTeam?.crest ?? '',
    venue: raw?.venue ?? '',
  });
  const homeId = raw?.homeTeam?.id;
  const awayId = raw?.awayTeam?.id;
  const code = raw?.competition?.code ?? CODES[league];
  const season = mapped.seasonStart;

  // The timeline: football-data publishes the score but not the goals on this
  // plan, so the events come from ESPN when it has the match. Everything else -
  // score, status, form - stays football-data. A failure here is not an error
  // the reader sees: it means the screen says the source publishes the score
  // only, which is true.
  // PitchAPI first, for the big five as well as Egypt: it carries the events,
  // the eleven statistics rows including xG, and confirmed lineups, which ESPN
  // does not. A football-data fixture is matched to its PitchAPI twin by the
  // UTC day and both club names; when there is no clear twin, or PitchAPI has
  // nothing for that match, ESPN answers as before. Nothing is invented either
  // way: a miss just falls through to the next source.
  let pitchEvents = [];
  let pitchStats = null;
  let pitchLineups = null;
  let pitchTwinId = null;
  if (pitchKey && code && PITCH_COMPETITIONS[String(code).toLowerCase()]) {
    try {
      const twin = await resolvePitchTwin({
        code,
        kickoff: raw?.utcDate,
        homeName: raw?.homeTeam?.name,
        awayName: raw?.awayTeam?.name,
        season: season ? `${season}/${season + 1}` : null,
        key: pitchKey,
        cache: pitchSeasonCache,
        fetchImpl,
      });
      if (twin) {
        pitchTwinId = twin.id;
        const pd = await fetchPitchDetail({
          matchId: twin.id, key: pitchKey, cache: pitchCache, fetchImpl,
          finished: mapped.meta.status === 'finished',
        });
        pitchEvents = pd.events ?? [];
        pitchStats = pd.stats ?? null;
        pitchLineups = pd.lineups ?? null;
        base.notes.push(...(pd.notes ?? []));
      } else {
        base.notes.push('no pitchapi twin for this fixture');
      }
    } catch (e) {
      base.notes.push(`pitchapi twin unavailable: ${String(e?.message ?? e)}`);
    }
  }

  let espnEvents = [];
  let espnStats = null;
  let espnHeadToHead = [];
  let espnScore = null;
  let espnStatus = null;
  let espnSource = 'none';
  if (!pitchEvents.length && ESPN_LEAGUES[league]) {
    try {
      const espn = await buildEspnTimeline({
        leagueId: league,
        kickoff: raw?.utcDate,
        homeName: raw?.homeTeam?.name,
        awayName: raw?.awayTeam?.name,
        fetchImpl,
        cache: espnCache,
        finished: mapped.meta.status === 'finished',
      });
      espnEvents = espn.events ?? [];
      espnStats = espn.stats ?? null;
      espnHeadToHead = espn.headToHead ?? [];
      espnScore = espn.score ?? null;
      espnStatus = espn.status ?? null;
      espnSource = espn.source ?? 'none';
    } catch (e) {
      base.notes.push(`espn timeline unavailable: ${String(e?.message ?? e)}`);
    }
  }

  /**
   * The guard: the header score comes from football-data and is the number we
   * trust. If the goals we are about to draw do not add up to it, the timeline
   * is wrong somewhere - a penalty the feed marked as scored that was not, a
   * disallowed goal, a missing event - and a screen that contradicts its own
   * header is worse than a shorter timeline. So the side that does not add up
   * loses its goal events, and the reason is recorded.
   */
  const ftScore = raw?.score?.fullTime ?? {};
  const finalHome = fdStatus(raw?.status) === 'upcoming' ? null : num(ftScore.home);
  const finalAway = fdStatus(raw?.status) === 'upcoming' ? null : num(ftScore.away);
  // Whichever provider supplied the timeline, it answers to football-data's
  // final score. The events used are PitchAPI's when it had them, ESPN's
  // otherwise.
  let events = pitchEvents.length ? pitchEvents : espnEvents;
  const eventsSource = pitchEvents.length ? 'pitchapi' : espnEvents.length ? 'espn' : 'none';
  let reconciled = null;
  const live = mapped.meta.status === 'live';
  if (events.length && finalHome !== null && finalAway !== null && !live) {
    // ESPN credits an own goal to the team it counts for, the same way
    // football-data does, so every goal type counts for its own side.
    const counted = (side) => events
      .filter((e) => (e.type === 'goal' || e.type === 'penalty' || e.type === 'own-goal') && e.side === side).length;
    const home = counted('home');
    const away = counted('away');
    if (home !== finalHome || away !== finalAway) {
      const bad = new Set();
      if (home !== finalHome) bad.add('home');
      if (away !== finalAway) bad.add('away');
      const before = events.length;
      events = events.filter((e) => {
        if ((e.type === 'goal' || e.type === 'penalty' || e.type === 'own-goal') && bad.has(e.side)) return false;
        return true;
      });
      reconciled = { finalHome, finalAway, counted: { home, away }, dropped: before - events.length };
      base.notes.push(`timeline did not add up (${home}-${away} against ${finalHome}-${finalAway}); dropped ${before - events.length} goal events`);
    }
  } else if (events.length && live) {
    // Nothing is final during a match, so nothing is dropped: the day feed
    // trails the timeline by minutes and a live screen with goals missing is
    // worse than one that says where its score came from.
    const counted = (side) => events
      .filter((e) => (e.type === 'goal' || e.type === 'penalty' || e.type === 'own-goal') && e.side === side).length;
    const h = counted('home');
    const a = counted('away');
    if (h !== finalHome || a !== finalAway) {
      base.notes.push(`live timeline tally ${h}-${a} against the day feed ${finalHome}-${finalAway}; kept every goal event`);
    }
  }

  let h2h = [];
  let form = [];
  let h2hAggregate = null;
  let h2hWindow = null;
  let h2hAvailable = false;
  if (homeId && awayId) {
    // Order matters here, and it is the order a reader would choose.
    //
    // 1. PitchAPI's own h2h, through this fixture's twin: it spans competitions
    //    and seasons and carries the aggregate.
    // 2. Each club's own match list, found by club rather than by competition.
    //    This also feeds the last-five strip, so one throttled endpoint cannot
    //    empty two features.
    // 3. This competition's season fixtures, only if both of the above failed.
    let pair = null;
    if (pitchTwinId) {
      try {
        const body = await fetchPitchH2H({ matchId: pitchTwinId, key: pitchKey, cache: pitchCache, fetchImpl, finished: mapped.meta.status === 'finished' });
        if (body?.recent?.length || body?.aggregate?.played) {
          const fdHomeName = String(raw?.homeTeam?.name ?? '').toLowerCase();
          const sideId = (name) => {
            const n = String(name ?? '').toLowerCase();
            const first = fdHomeName.split(' ')[0];
            return n.includes(first) || fdHomeName.includes(n.split(' ')[0])
              ? appTeamId(league, raw?.homeTeam?.id)
              : appTeamId(league, raw?.awayTeam?.id);
          };
          pair = {
            rows: body.recent.map((mm) => ({
              date: mm.date,
              homeId: sideId(mm.homeName),
              awayId: sideId(mm.awayName),
              homeName: mm.homeName,
              awayName: mm.awayName,
              homeScore: mm.homeScore,
              awayScore: mm.awayScore,
              competition: { ar: null, en: null },
            })),
            aggregate: body.aggregate,
            window: null,
          };
        }
      } catch (e) {
        base.notes.push(`pitchapi h2h unavailable: ${String(e?.message ?? e)}`);
      }
    }
    if (!pair) {
      try {
        const lists = await crossCompetitionH2H({ homeId, awayId, excludeId: raw?.id, fetchImpl, gate, cache: seasonCache, key });
        if (lists) {
          pair = {
            rows: lists.matches.map((m) => ({
              date: m.utcDate,
              homeId: appTeamId(league, m.homeTeam.id),
              awayId: appTeamId(league, m.awayTeam.id),
              homeName: m.homeTeam?.name ?? '',
              awayName: m.awayTeam?.name ?? '',
              homeScore: num(m.score?.fullTime?.home),
              awayScore: num(m.score?.fullTime?.away),
              competition: L(
                COMPETITION_AR[String(m.competition?.code ?? '').toLowerCase()] ?? m.competition?.name ?? '',
                m.competition?.name ?? '',
              ),
            })),
            aggregate: lists.aggregate,
            window: lists.window,
          };
          form = [
            { side: 'home', items: deriveForm(lists.homeMatches ?? [], { teamId: homeId }) },
            { side: 'away', items: deriveForm(lists.awayMatches ?? [], { teamId: awayId }) },
          ].filter((f) => f.items.length);
        }
      } catch (e) {
        base.notes.push(`club match lists unavailable: ${String(e?.message ?? e)}`);
      }
    }
    if (pair) {
      h2h = pair.rows.map((r) => h2hRow(r));
      h2hAggregate = pair.aggregate;
      h2hWindow = pair.window;
      h2hAvailable = true;
    }
    // ESPN carries the two clubs' previous meetings in the same payload as the
    // timeline. A big-five fixture whose own providers publish no head-to-head
    // used to say "no old meetings" while ESPN held five of them, so this is the
    // last route before that message, and it costs no extra call.
    if (!h2h.length && espnHeadToHead.length) {
      const sideIdOf = (name) => {
        const n = String(name ?? '').toLowerCase();
        const home = String(raw?.homeTeam?.name ?? '').toLowerCase();
        const away = String(raw?.awayTeam?.name ?? '').toLowerCase();
        if (!n) return appTeamId(league, raw?.awayTeam?.id);
        return n === home || home.includes(n) || n.includes(home.split(' ')[0])
          ? appTeamId(league, raw?.homeTeam?.id)
          : appTeamId(league, raw?.awayTeam?.id);
      };
      h2h = espnHeadToHead.map((r) => h2hRow({
        date: r.date,
        homeName: r.homeName,
        awayName: r.awayName,
        homeId: sideIdOf(r.homeName),
        awayId: sideIdOf(r.awayName),
        homeScore: r.homeScore,
        awayScore: r.awayScore,
        competition: { ar: null, en: null },
      }));
      h2hAvailable = h2h.length > 0;
      if (h2hAvailable) base.notes.push(`head to head from espn: ${h2h.length}`);
    }
    // The last-five strip is its own feature: when the twin answered the h2h, the
    // club lists were never fetched, so fetch them for the form alone. Two cached
    // requests per club, half an hour.
    if (!form.length) {
      try {
        const lists = await crossCompetitionH2H({ homeId, awayId, excludeId: raw?.id, fetchImpl, gate, cache: seasonCache, key });
        if (lists) {
          form = [
            { side: 'home', items: deriveForm(lists.homeMatches ?? [], { teamId: homeId }) },
            { side: 'away', items: deriveForm(lists.awayMatches ?? [], { teamId: awayId }) },
          ].filter((f) => f.items.length);
        }
      } catch (e) {
        base.notes.push(`club match lists unavailable: ${String(e?.message ?? e)}`);
      }
    }
    // Only when neither club-list route answered: the competition's season
    // fixtures. This is the call that gets rate limited, so it never gates the
    // rest of the card any more.
    if (!h2hAvailable && code && season) {
      try {
        const seasonMatches = await seasonCache.get(code, season, () => fdGet(`/competitions/${code}/matches?season=${season}`, { key, fetchImpl, gate }));
        h2h = deriveH2H(seasonMatches?.matches ?? [], { leagueId: league, homeId, awayId, excludeId: raw?.id })
          .map((r) => h2hRow({
            date: r.date,
            homeId: r.homeId,
            awayId: r.awayId,
            homeName: '',
            awayName: '',
            homeScore: r.homeScore,
            awayScore: r.awayScore,
            competition: r.competition,
          }));
        h2hAvailable = h2h.length > 0;
        if (!form.length) {
          form = [
            { side: 'home', items: deriveForm(seasonMatches?.matches ?? [], { teamId: homeId }) },
            { side: 'away', items: deriveForm(seasonMatches?.matches ?? [], { teamId: awayId }) },
          ].filter((f) => f.items.length);
        }
      } catch (e) {
        base.notes.push(`season fixtures unavailable: ${String(e?.message ?? e)}`);
      }
    }
  }

  // Interleave ESPN's events with the half-time and full-time markers so the
  // list reads in order and the break lines stay where they belong.
  const markers = (eventsSource === 'pitchapi' ? [] : mapped.detail.events)
    .filter((e) => e.type === 'ht' || e.type === 'ft')
    // The half-time line belongs after every first-half event, including one in
    // 45+4, and the full-time line after everything.
    .map((e) => ({ ...e, sortKey: e.type === 'ht' ? 45.95 : 90.95 }));
  // ESPN's events when it has them; otherwise whatever the score provider gave
  // us, which on this plan is the break markers and nothing else.
  const timeline = events.length
    // Every event sorts by its own minute; the markers carry a fractional
    // sortKey so the half-time line lands after a 45th-minute event and the
    // full-time line after everything. Without the minute fallback every event
    // scored 999 and the two markers came out first.
    ? [...events, ...markers].sort((a, b) => (a.sortKey ?? a.minute ?? 999) - (b.sortKey ?? b.minute ?? 999))
    : mapped.detail.events;

  let ratingReport = null;
  if (pitchLineups) {
    try {
      ratingReport = await attachTifoRatings({
        leagueKey: league,
        kickoff: raw?.utcDate,
        homeName: raw?.homeTeam?.name,
        awayName: raw?.awayTeam?.name,
        lineups: pitchLineups,
        events,
        fetchImpl,
      });
    } catch { ratingReport = null; }
  }

  // The fixture itself, in the app's own shape, so a deep link to a match the
  // day feed no longer carries still has a match to open.
  const appId = (vendorId) => `${league}-${vendorId}`;
  const appTeam = (t) => ({
    id: appId(t?.id),
    leagueId: league,
    name: L(AR_CLUBS[normName(t?.name)] ?? t?.name ?? '', t?.name ?? ''),
    short: t?.tla ?? String(t?.name ?? '').slice(0, 3).toUpperCase(),
    city: L('', ''),
    colors: ['#2A3140', '#121722'],
    stadium: venueLabel(raw?.venue),
    founded: 0,
    coach: L('', ''),
    crestUrl: t?.crest ?? undefined,
  });
  const ft = raw?.score?.fullTime ?? {};
  const upcoming = fdStatus(raw?.status) === 'upcoming';
  const fixture = {
    id: `fd-${raw?.id ?? ''}`,
    leagueId: league,
    homeId: appId(raw?.homeTeam?.id),
    awayId: appId(raw?.awayTeam?.id),
    kickoff: raw?.utcDate ?? null,
    status: fdStatus(raw?.status),
    minute: num(raw?.minute) ?? undefined,
    homeScore: upcoming ? null : num(ft.home),
    awayScore: upcoming ? null : num(ft.away),
    round: L(raw?.matchday ? `الجولة ${raw.matchday}` : '', raw?.matchday ? `Matchday ${raw.matchday}` : ''),
    // The stage the source reports, so a CL fixture knows its round here too.
    ...(() => {
      const r = roundFields({ stage: raw?.stage, matchday: raw?.matchday });
      return { roundName: r.roundName, roundSort: r.roundSort };
    })(),
    venue: venueLabel(raw?.venue),
  };
  // A live header should carry the score the timeline under it is drawing.
  // ESPN's scoreboard is the source the live screen already shows for these
  // competitions, and it updates in seconds where the day feed takes minutes.
  if (live && eventsSource === 'espn' && espnScore) {
    const espnHomeIsHome = nameScore(espnScore.homeName, raw?.homeTeam?.name) >= nameScore(espnScore.awayName, raw?.homeTeam?.name);
    const h = espnHomeIsHome ? espnScore.home : espnScore.away;
    const a = espnHomeIsHome ? espnScore.away : espnScore.home;
    if (Number.isFinite(h) && Number.isFinite(a) && (fixture.homeScore !== h || fixture.awayScore !== a)) {
      base.notes.push(`score from espn (${h}-${a}); the day feed had ${fixture.homeScore}-${fixture.awayScore}`);
      fixture.homeScore = h;
      fixture.awayScore = a;
    }
  }
  if (live && eventsSource === 'espn' && espnStatus?.minute && fixture.minute !== espnStatus.minute) {
    base.notes.push(`minute from espn: ${espnStatus.minute}`);
    fixture.minute = espnStatus.minute;
  }

  // A refusal that left nothing to draw is transient, and it must never be stored: a
  // cached failure turns "try again in a minute" into "these clubs never met". A body
  // that carries its fixture, its timeline, its statistics or its line-ups is not
  // transient, even when one optional section said "unavailable" - turning a good match
  // page into "try again shortly" because the head-to-head failed is the wrong sentence,
  // and it is one a reader saw on a Premier League fixture.
  const hasCore = Boolean(base?.fixture)
    || (base?.detail?.events ?? []).length > 0
    || Boolean(base?.detail?.stats)
    || Boolean(base?.detail?.lineups);
  const transient = !hasCore;

  return {
    ...base,
    transient,
    provider: 'football-data.org',
    leagueId: league,
    // The competition the match belongs to, in both languages: the details card
    // reads it and football-data fixtures were the ones missing it.
    competition: L(COMPETITION_AR[league] ?? NAMES[league]?.ar ?? '', NAMES[league]?.en ?? ''),
    fixture,
    teams: {
      [fixture.homeId]: appTeam(raw?.homeTeam),
      [fixture.awayId]: appTeam(raw?.awayTeam),
    },
    detail: { ...mapped.detail, events: timeline, stats: pitchStats ?? espnStats, lineups: pitchLineups, h2h, h2hAggregate, h2hWindow, form, ...(ratingReport?.suspicious?.length ? { ratingFlags: ratingReport.suspicious } : {}) },
    timelineSource: eventsSource,
    pitchTwinId,
    timelineReconciled: reconciled,
    // Head to head is only available when there is at least one past meeting to
    // show: an empty list that claims to be available is a lie the screen would
    // repeat back to the reader.
    sections: {
      ...mapped.sections,
      events: events.length ? { available: true, source: eventsSource } : mapped.sections.events,
      stats: pitchStats
        ? { available: true, source: 'pitchapi' }
        : espnStats
          ? { available: true, source: 'espn' }
          : mapped.sections.stats,
      lineups: pitchLineups
        ? { available: true, source: 'pitchapi' }
        : { available: false, reason: 'provider-no-lineups' },
      h2h: h2h.length
        ? { available: true }
        : { available: false, reason: h2hAvailable ? 'no-meetings' : 'source-unavailable' },
    },
    meta: mapped.meta,
    season: season ? `${season}/${String((season + 1) % 100).padStart(2, '0')}` : null,
  };
}
