/**
 * The league's own match record as Egypt's status and minute source.
 *
 * The vendor can leave a match it never called started, call one finished with no
 * score, or say nothing for an hour. The league's service knows: it carries the
 * status the league itself is showing, with its own clock. This module turns that
 * record into a patch for a match row and nothing else - it invents no score, no
 * minute and no status, and it never moves a row backwards.
 *
 * Three rules, in the order they matter:
 *   1. Status only moves forward. A league reading that ranks below what the row
 *      already shows is recorded and ignored.
 *   2. A minute exists only while the league's clock is running. When it is not
 *      (a break, a finished match, a status the league does not time), the row gets
 *      the status without a minute rather than arithmetic of ours.
 *   3. A field the league has not filled is not a zero. The score is taken only when
 *      the league is past kick-off and gives both numbers.
 */
import { leagueDay, leagueLastError } from './egypl.mjs';
import { canonicalClub } from './egypt-agg.mjs';

/**
 * The league's status ids we have seen in its own records, with the rank that decides
 * whether a change is forward and the app status each one becomes.
 *
 * 1 لم تبدأ, 2 بعد قليل, 3 الشوط الاول, 4 استراحة, 5 الشوط الثاني, 9 انتهت - read out of
 * the matchStatusHistory of tonight's fixtures and of the season's played matches. An
 * id that is not here is not mapped: the row keeps what it has and the reading is
 * recorded, because a status guessed onto a live match is the worst failure this app
 * can have.
 */
export const LEAGUE_STATUS = {
  1: { rank: 0, status: 'upcoming', label: 'لم تبدأ' },
  2: { rank: 1, status: 'upcoming', label: 'بعد قليل' },
  3: { rank: 2, status: 'live', label: 'الشوط الاول', clock: true, elapsedBefore: 0, half: 45 },
  4: { rank: 3, status: 'ht', label: 'استراحة' },
  5: { rank: 4, status: 'live', label: 'الشوط الثاني', clock: true, elapsedBefore: 45, half: 90 },
  9: { rank: 5, status: 'finished', label: 'انتهت' },
};

/** Where our own status sits on the same scale. */
const OUR_RANK = { upcoming: 0, live: 2, ht: 3, finished: 5 };

export const ourRank = (status) => OUR_RANK[String(status ?? '').toLowerCase()] ?? 0;

/**
 * The league writes its timestamps in UTC with no zone marker: "2026-12-29T18:02:42" is
 * the 20:02 kick-off in Cairo. Read as local time it would be two hours out, so a value
 * with no zone is read as UTC and nothing else.
 */
export const leagueTime = (v) => {
  const s = String(v ?? '').trim();
  if (!s) return NaN;
  return Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s) ? s : `${s}Z`);
};

/** A match is in its window from twenty minutes before kick-off to two and a half hours after. */
const WINDOW_BEFORE_MS = 20 * 60_000;
const WINDOW_AFTER_MS = 150 * 60_000;

export function inWindow(kickoff, now = Date.now()) {
  const t = Date.parse(kickoff ?? '');
  if (!Number.isFinite(t)) return false;
  return now >= t - WINDOW_BEFORE_MS && now <= t + WINDOW_AFTER_MS;
}

/**
 * The minute the league's own clock is at.
 *
 * Only while its counter runs: the elapsed minutes since the status it started, on top
 * of what had been played before that status. A start time far in the past means the
 * league's own record is stale - several of this season's old fixtures still read
 * «الشوط الاول» - so the minute is refused rather than printed.
 */
export function leagueMinute(row, now = Date.now()) {
  const def = LEAGUE_STATUS[row?.statusId];
  if (!def?.clock) return null;
  const started = leagueTime(row?.statusStart);
  if (!Number.isFinite(started)) return null;
  const elapsed = Math.floor((now - started) / 60_000);
  if (elapsed < 0) return null;
  const base = Number.isFinite(row?.elapsedBefore) ? row.elapsedBefore : def.elapsedBefore ?? 0;
  // A status that has been running far past its own half is a status the league has not
  // advanced yet, not a 58th minute of the first half: the minute is refused rather than
  // printed, and the row shows the status without a number.
  if (elapsed > def.half - base + 10) return null;
  const minute = base + Math.max(0, elapsed);
  return minute >= 1 ? minute : null;
}

/**
 * What one league row justifies, or null when it justifies nothing.
 *
 * `unknown` carries the status id and name the league used when it is one we have not
 * seen: the caller records it and changes nothing.
 */
export function leaguePatch(row, now = Date.now()) {
  if (!row || row.statusId == null) return null;
  const def = LEAGUE_STATUS[row.statusId];
  if (!def) return { unknown: { id: row.statusId, name: row.statusName } };
  const minute = leagueMinute(row, now);
  const scored = Number.isFinite(row.homeScore) && Number.isFinite(row.awayScore);
  return {
    rank: def.rank,
    status: def.status,
    label: def.label,
    statusId: row.statusId,
    minute,
    // Only a match past kick-off has a score worth showing, and only when the league
    // filled both numbers.
    score: def.rank >= 2 && scored ? { home: row.homeScore, away: row.awayScore } : null,
    isDelayed: row.isDelayed === true,
  };
}

/**
 * The patch for each of our matches the league's own record covers.
 *
 * A match is recognised by its two clubs, by the Arabic name both sides agree on - the
 * league's ids are its own and ours come from another provider - and by the day it is
 * played on. Two clubs that resolve to the same pair is not a match, and is dropped
 * rather than guessed at.
 */
/** Whether a row is an Egyptian Premier League fixture of ours. */
export const isEgyptMatch = (m) => String(m?.id ?? '').startsWith('pa-egy-')
  || String(m?.leagueId ?? '').includes('egy');

/** A club's Arabic name on a row: inline on a live snapshot, or in the day's team map. */
export const nameOf = (m, side, teams) => m?.[side]?.name?.ar
  ?? teams?.[side === 'home' ? m?.homeId : m?.awayId]?.name?.ar
  ?? null;

/** The Cairo day a kick-off belongs to: the league's days are local, the times are UTC. */
export const cairoDate = (kickoff) => {
  const t = Date.parse(kickoff ?? '');
  if (!Number.isFinite(t)) return null;
  return new Date(t + 2 * 60 * 60_000).toISOString().slice(0, 10);
};

export async function egyptLeagueOverlay({ matches = [], teams = {}, date, now = Date.now(), fetchImpl = fetch } = {}) {
  const ours = (matches ?? []).filter((m) => isEgyptMatch(m));
  if (!ours.length) return { patches: new Map(), source: 'league', skipped: 'no egyptian match' };
  if (!ours.some((m) => inWindow(m.kickoff, now))) {
    return { patches: new Map(), source: 'league', skipped: 'no match in window' };
  }
  const rows = await leagueDay(date, { fetchImpl });
  const byPair = new Map();
  for (const r of rows) {
    const h = canonicalClub(r.homeName);
    const a = canonicalClub(r.awayName);
    if (!h || !a) continue;
    const k = `${h}|${a}`;
    byPair.set(k, byPair.has(k) ? null : r); // two league rows on one pair is no match
  }
  const patches = new Map();
  const unknown = [];
  for (const m of ours) {
    const h = canonicalClub(nameOf(m, 'home', teams));
    const a = canonicalClub(nameOf(m, 'away', teams));
    const row = h && a ? byPair.get(`${h}|${a}`) : null;
    if (!row) continue;
    const patch = leaguePatch(row, now);
    if (!patch) continue;
    if (patch.unknown) { unknown.push({ id: m.id, ...patch.unknown }); continue; }
    patches.set(m.id, patch);
  }
  return { patches, source: 'league', rows: rows.length, unknown };
}

/**
 * Apply a patch to a row, forward only.
 *
 * Returns what happened: 'moved' when the row's status came forward, 'minute' when only
 * the minute was filled in, 'behind' when the league's reading is older than the row
 * (recorded, ignored), 'same' otherwise. The row is mutated in place.
 */
export function applyLeaguePatch(m, patch, now = Date.now()) {
  if (!m || !patch) return 'same';
  const mine = ourRank(m.status);
  if (patch.rank < mine) {
    m.leagueStatusBehind = { statusId: patch.statusId, label: patch.label, rank: patch.rank };
    return 'behind';
  }
  const out = { statusId: patch.statusId, label: patch.label, rank: patch.rank, readAt: new Date(now).toISOString() };
  if (patch.rank > mine) {
    m.status = patch.status;
    m.statusSource = 'league';
    m.leagueStatus = out;
    delete m.startedWaiting;
    delete m.delayed;
    if (patch.score) { m.homeScore = patch.score.home; m.awayScore = patch.score.away; m.scoreSource = 'league'; }
    if (patch.minute != null) { m.minute = patch.minute; m.minuteComputed = false; m.minuteSource = 'league'; }
    else { delete m.minute; delete m.minuteComputed; delete m.minuteSource; }
    return 'moved';
  }
  // Same rank: the league may still fill in what the row is missing, never replace it.
  m.leagueStatus = out;
  if (patch.score && m.homeScore == null) { m.homeScore = patch.score.home; m.awayScore = patch.score.away; m.scoreSource = 'league'; }
  if (patch.minute != null && (m.minute == null || m.minuteComputed)) {
    m.minute = patch.minute;
    m.minuteComputed = false;
    m.minuteSource = 'league';
    return 'minute';
  }
  return 'same';
}

/**
 * Apply the league's record to a set of rows in place, one league day at a time.
 *
 * This is the one call a route needs: it works out which Cairo day each row belongs to,
 * asks the league once per day (its own cache keeps that to a request a minute), and
 * patches every row forward. Returns a summary the payload can print, and never throws -
 * a league that cannot be read leaves every row exactly as the vendor left it.
 */
export async function overlayEgyptMatches(matches = [], { teams = null, now = Date.now(), fetchImpl = fetch } = {}) {
  const summary = { moved: [], minuteFilled: [], behind: [], unknown: [], rows: 0, days: [], staleRead: false };
  const ours = (matches ?? []).filter(isEgyptMatch);
  if (!ours.length) return { ...summary, skipped: 'no egyptian match' };
  if (!ours.some((m) => inWindow(m.kickoff, now))) return { ...summary, skipped: 'no match in window' };
  const byDate = new Map();
  for (const m of ours) {
    const d = cairoDate(m.kickoff);
    if (!d) continue;
    if (!byDate.has(d)) byDate.set(d, []);
    byDate.get(d).push(m);
  }
  for (const [date, rows] of byDate) {
    let res;
    try {
      res = await egyptLeagueOverlay({ matches: rows, teams: teams ?? {}, date, now, fetchImpl });
    } catch (e) {
      summary.error = String(e?.message ?? e);
      continue;
    }
    summary.days.push(date);
    summary.rows += res.rows ?? 0;
    for (const u of res.unknown ?? []) summary.unknown.push(u);
    for (const m of rows) {
      const patch = res.patches?.get(m.id);
      if (!patch) continue;
      const what = applyLeaguePatch(m, patch, now);
      if (what === 'moved') summary.moved.push({ id: m.id, status: patch.status, label: patch.label, minute: patch.minute ?? null });
      else if (what === 'minute') summary.minuteFilled.push({ id: m.id, minute: patch.minute });
      else if (what === 'behind') summary.behind.push({ id: m.id, league: patch.label, ours: m.status });
    }
  }
  // A reading that came from the league's own cache fallback is not this minute's: the
  // payload says so rather than presenting an old status as current.
  const err = leagueLastError();
  if (err) { summary.staleRead = true; summary.error = err; }
  return summary;
}
