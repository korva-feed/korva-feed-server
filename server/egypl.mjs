/**
 * egypl-api.azurewebsites.net: the Egyptian Pro League's own data service.
 *
 * The league's site is a thin client over this JSON API, so what it prints for
 * the scorer table is what this returns - the same list, in Arabic, with the
 * club and the goals the league itself counts. That makes it the best source
 * for the Arabic spelling of an Egyptian scorer, which is the one thing our
 * PitchAPI aggregation cannot produce: the vendor names players in Latin only.
 *
 * What it gives here: /Auth/1667/Scorrer, every scorer of the season with
 * `name` (Arabic), `teamName` (Arabic), `goals` and `played`.
 * What it does not give: assists, so the goals stay the league's number while
 * the assist count keeps coming from our own summed match lines.
 *
 * The service publishes no robots.txt (404) and the site publishes no terms
 * page; the footer links only to /about-us. Nothing here asserts permission -
 * that is a decision for the owner - but nothing forbids the read either, and
 * the list is asked for once every six hours rather than per request.
 *
 * The club id space is the league's own (numeric, e.g. 12724), which is not the
 * id our app uses, so rows carry the club by its Arabic name and no id: the
 * merge matches clubs on the name both sides agree on.
 */
import { vendorSignal } from './timeout.mjs';
import { canonicalClub } from './egypt-agg.mjs';

const BASE = 'https://egypl-api.azurewebsites.net';
// The league's competition/season id, as its own site uses it.
const COMPETITION = 1667;
const CACHE_MS = 6 * 60 * 60_000;
// The league's service answers in well under a second from here, but a slow read must
// not quietly fall back to an old status while a match is being played.
const LEAGUE_TIMEOUT_MS = 12_000;

/** The last read that failed, so a fallback to an old copy can say why. */
let lastLeagueError = null;
export const leagueLastError = () => lastLeagueError;

/**
 * The last day read that failed, kept apart from the other reads.
 *
 * A successful scorer or squad read used to clear the general flag, so a day read that
 * was failing every minute reported nothing at all while serving the old copy.
 */
let lastDayError = null;
export const leagueDayError = () => lastDayError;

/**
 * The one switch that stops every read from the league's service.
 *
 * If the league ever objects, or publishes terms that forbid this, one line turns it
 * off and the app goes back to the names and lists it had: `EGYPL_READ=off` in the
 * environment, or LEAGUE_READS = false here. Nothing else has to change - every caller
 * already treats a failed read as "use what we have".
 */
export const LEAGUE_READS = String(process.env.EGYPL_READ ?? '').trim().toLowerCase() !== 'off';

const cache = new Map();

async function getJson(path, { fetchImpl = fetch } = {}) {
  if (!LEAGUE_READS) throw new Error('league reads are off (EGYPL_READ=off)');
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.body;
  try {
    const res = await fetchImpl(`${BASE}${path}`, {
      headers: { accept: 'application/json', 'user-agent': 'KORVA/1.0 (+scorers)' },
      // A longer deadline than the vendors get: the league's service answers in well
      // under a second from here, but a slow read must not silently fall back to an old
      // status while a match is being played.
      signal: vendorSignal(LEAGUE_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`egypl ${res.status} for ${path}`);
    const body = await res.json();
    cache.set(path, { at: Date.now(), body });
    lastLeagueError = null;
    return body;
  } catch (e) {
    // A stale list beats no list - the scorer tab must not empty because the league's
    // service blinked - but the fallback is recorded, so a payload built from an old
    // reading can say so instead of passing it off as this minute's.
    lastLeagueError = `${path}: ${String(e?.message ?? e)}`;
    if (hit) return hit.body;
    throw e;
  }
}

const text = (v) => (v == null ? null : String(v).trim() || null);

/**
 * The league's own scorer list, shaped the way the Egyptian merge reads an
 * official list: `{ name: { ar }, teamName: { ar }, goals, played }`.
 *
 * A row with no Arabic name, or a non-positive goal count, is dropped rather
 * than shipped with a blank: the whole point of this source is the name.
 */
export async function leagueScorers({ fetchImpl = fetch } = {}) {
  const raw = await getJson(`/Auth/${COMPETITION}/Scorrer`, { fetchImpl });
  const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : [];
  const out = [];
  for (const r of rows) {
    const ar = text(r?.name);
    const goals = Number(r?.goals);
    if (!ar || !Number.isFinite(goals) || goals <= 0) continue;
    out.push({
      name: { ar, en: null },
      teamName: { ar: text(r?.teamName) },
      goals,
      played: Number.isFinite(Number(r?.played)) ? Number(r.played) : null,
      // This list is read for its Arabic spellings, not for its numbers: the goal count
      // we serve is the sum of the match lines we read ourselves, and a list of 168 rows
      // matched on club and goal count is not precise enough to overwrite it.
      namesOnly: true,
    });
  }
  if (!out.length) throw new Error('egypl scorers: empty list');
  return out;
}

/**
 * One day of the league's own match record.
 *
 * This is the source for "is this match being played right now": every match of the
 * day with `currentMatchStatus` - the league's status id and Arabic name, whether its
 * clock is running, when the current status started, and how much had been played
 * before it - plus the full status history behind it.
 *
 * The list is read at most once a minute and only while a match of that day is inside
 * its window, because an old match keeps whatever status it was last left in: several
 * finished fixtures of this season still read «الشوط الاول» months later. Nothing
 * outside the window is trusted, and the caller decides the window.
 */
const DAY_CACHE_MS = 60_000;
const dayCache = new Map();
// One read in flight per day, so a request that warms the day and the route that reads
// it a moment later share one call instead of making two.
const dayInflight = new Map();

export async function leagueDay(date, { fetchImpl = fetch, force = false } = {}) {
  const key = String(date ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) throw new Error(`egypl day: bad date ${key}`);
  const hit = dayCache.get(key);
  if (!force && hit && Date.now() - hit.at < DAY_CACHE_MS) return hit.rows;
  if (!force && dayInflight.has(key)) return dayInflight.get(key);
  const run = readDay(key, { fetchImpl, hit });
  dayInflight.set(key, run);
  try {
    return await run;
  } finally {
    dayInflight.delete(key);
  }
}

async function readDay(key, { fetchImpl, hit }) {
  try {
    const raw = await getJson(`/Auth/${COMPETITION}/matches/${key}`, { fetchImpl });
    const rows = (Array.isArray(raw) ? raw : []).map((m) => {
      // The league's own history is the better record of where a match is: tonight its
      // currentMatchStatus still read «الشوط الاول» with a running clock nine minutes
      // after the history showed «استراحة» had begun. The newest entry by its own start
      // time wins, and currentMatchStatus is the fallback when the history is empty.
      const hist = Array.isArray(m?.matchStatusHistory) ? m.matchStatusHistory : [];
      const newest = hist.reduce((best, h) => {
        const t = Date.parse(`${String(h?.startAt ?? '').replace(/Z$/, '')}Z`);
        if (!Number.isFinite(t)) return best;
        if (!best || t > best.at) return { at: t, h };
        return best;
      }, null);
      const current = m?.currentMatchStatus ?? null;
      const currentAt = Date.parse(`${String(current?.startAt ?? '').replace(/Z$/, '')}Z`);
      const st = newest && (!Number.isFinite(currentAt) || newest.at > currentAt) ? newest.h : current;
      return {
        id: m?.id != null ? String(m.id) : null,
        kickoff: m?.date ?? null,
        homeName: text(m?.homeTeamName),
        awayName: text(m?.awayTeamName),
        homeId: m?.homeTeamId != null ? String(m.homeTeamId) : null,
        awayId: m?.awayTeamId != null ? String(m.awayTeamId) : null,
        homeScore: Number.isFinite(Number(m?.homeScore)) ? Number(m.homeScore) : null,
        awayScore: Number.isFinite(Number(m?.awayScore)) ? Number(m.awayScore) : null,
        isDelayed: m?.isDelayed === true,
        statusId: st?.matchStatusId != null ? Number(st.matchStatusId) : null,
        statusName: text(st?.matchStatusName),
        clock: st?.isCounterEnabled === true,
        statusStart: st?.startAt ?? null,
        elapsedBefore: Number.isFinite(Number(st?.timeElapsedBeforeStatus)) ? Number(st.timeElapsedBeforeStatus) : null,
        roundName: text(m?.roundName),
        week: m?.week ?? null,
      };
    });
    dayCache.set(key, { at: Date.now(), rows });
    lastDayError = null;
    return rows;
  } catch (e) {
    // A stale reading beats no reading: the last minute's status is the league's own,
    // and the caller still refuses to move anything backwards on it. The failed read is
    // recorded, and it does not refresh the cache timestamp - the next request tries
    // again instead of serving the old copy for another minute.
    lastDayError = `${key}: ${String(e?.message ?? e)}`;
    if (hit) return hit.rows;
    throw e;
  }
}

/** The league's table: 20 rows with its own club ids and Arabic names. */
export async function leagueStanding({ fetchImpl = fetch } = {}) {
  const raw = await getJson(`/Auth/${COMPETITION}/Standing`, { fetchImpl });
  return (Array.isArray(raw) ? raw : []).map((r) => ({
    teamId: r?.teamId != null ? String(r.teamId) : null,
    teamName: text(r?.teamName),
    rank: Number.isFinite(Number(r?.rank)) ? Number(r.rank) : null,
    played: (Number(r?.playedHome) || 0) + (Number(r?.playedAway) || 0),
    wins: Number(r?.wins) || 0,
    draws: Number(r?.draws) || 0,
    loses: Number(r?.loses) || 0,
    goalsScored: Number(r?.goalsScored) || 0,
    goalsConceded: Number(r?.goalsConceded) || 0,
    points: Number(r?.points) || 0,
  }));
}

/**
 * One club's squad, as the league registers it: Arabic name, shirt number, position
 * in Arabic, nationality.
 *
 * This is the authority on a player's position - the vendor has been known to call a
 * forward a goalkeeper - and it carries the Arabic spelling for every registered
 * player of the league, not only the scorers.
 */
const squadCache = new Map();
const SQUAD_CACHE_MS = 6 * 60 * 60_000;

export async function leagueSquad(teamId, { fetchImpl = fetch } = {}) {
  const key = String(teamId ?? '');
  if (!/^\d+$/.test(key)) throw new Error(`egypl squad: bad team id ${key}`);
  const hit = squadCache.get(key);
  if (hit && Date.now() - hit.at < SQUAD_CACHE_MS) return hit.rows;
  try {
    const raw = await getJson(`/Auth/${COMPETITION}/teamplayers/${key}`, { fetchImpl });
    const rows = (Array.isArray(raw) ? raw : []).map((p) => ({
      playerId: p?.playerId != null ? String(p.playerId) : null,
      name: text(p?.playerName),
      shirtNumber: p?.shirtNumber ?? null,
      position: text(p?.playerPositionName),
      positionId: p?.playerPositionId ?? null,
      country: text(p?.countryName),
      teamName: text(p?.teamName),
    })).filter((p) => p.playerId && p.name);
    if (!rows.length) throw new Error('egypl squad: empty list');
    squadCache.set(key, { at: Date.now(), rows });
    return rows;
  } catch (e) {
    if (hit) return hit.rows;
    throw e;
  }
}

/**
 * The league's own word for a position, in the app's two languages.
 *
 * The league registers four positions in Arabic. English is not a guess here: it is the
 * same four, named the way an English football page names them. Anything the league
 * sends that is not one of the four keeps its Arabic and gets no English, rather than a
 * translation invented for it.
 */
const POSITION_EN = {
  'حارس مرمى': 'Goalkeeper',
  'مدافع': 'Defender',
  'وسط': 'Midfielder',
  'مهاجم': 'Forward',
};

export const leaguePosition = (ar) => {
  const t = text(ar);
  if (!t) return null;
  return { ar: t, en: POSITION_EN[t] ?? null };
};

/**
 * The squad of one of our clubs, found by the Arabic name both sides agree on.
 *
 * The league's club ids are its own, so the club is recognised by its name - through the
 * same alias table the scorer merge uses - and then its squad is read. Null when the
 * league has no club by that name, which is the honest answer for a club it does not
 * cover.
 */
export async function leagueSquadForClub(clubNameAr, { fetchImpl = fetch } = {}) {
  const name = text(clubNameAr);
  if (!name) return null;
  const standing = await leagueStanding({ fetchImpl });
  const want = canonicalClub(name);
  const row = standing.find((r) => canonicalClub(r.teamName) === want);
  if (!row) return null;
  const players = await leagueSquad(row.teamId, { fetchImpl });
  return { teamId: row.teamId, teamName: row.teamName, players };
}
