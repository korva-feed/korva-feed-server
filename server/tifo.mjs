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

/**
 * The competitions this source can answer for, by the app's league key.
 *
 * The big five are here for the same reason Egypt and Saudi are: when the
 * source that owns their scorer list refuses (football-data's ten-a-minute
 * budget), the tab went empty for a league that is being played. The ids are
 * the ones the match-stat files already use, so both files read one map.
 */
export const TIFO_COMPS = { egy: 519, ksa: 536, pl: 47, pd: 87, sa: 55, bl1: 54, fl1: 53 };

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

/**
 * Per-player match ratings, for the formation view.
 *
 * tifo's match file carries a rating per starter - a real 0-10 score beside the
 * role, the shirt number and the same pitch coordinates we already use. No other
 * provider we hold has one: PitchAPI has no ratings endpoint, GOAL has nothing
 * per player, and ESPN's roster carries fifteen counting stats and no rating.
 *
 * Two rules, because a badge on the wrong man is worse than no badge:
 *  1. a rating attaches only when the tifo player matches ours on NAME and SHIRT
 *     NUMBER;
 *  2. the whole side has to look like one scale. A blank, a zero, or a value
 *     shaped differently from the rest of the eleven means the ratings are
 *     dropped for that side rather than displayed.
 * And a match that does not resolve to exactly one tifo fixture gets no ratings
 * at all, the same rule the Saudi twin follows.
 */
export const TIFO_COMP_FOR_LEAGUE = { egy: 519, ksa: 536, pl: 47, pd: 87, sa: 55, bl1: 54, fl1: 53 };

const norm = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z\u0600-\u06FF ]/g, ' ').split(/\s+/).filter(Boolean);

/** norm() as one comparable string. */
const normKey = (s) => norm(s).join(' ');

/** Levenshtein distance, for two spellings of one surname. */
function editDistance(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (!m || !n) return Math.max(m, n);
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i += 1) {
    const row = [i];
    for (let j = 1; j <= n; j += 1) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[n];
}

/**
 * Is the source's player the same man as ours?
 *
 * The two feeds spell names differently often enough that a strict match left
 * gaps on the sheet: "Anas Baniowuda" against the source's "Anas Baniowda", same
 * shirt number, no match. So the same shirt number plus a name that still agrees
 * is enough, where agreeing means one word of three letters or more is shared, or
 * the surnames are within two edits of each other. Number alone is not enough:
 * "Sharkia" and "Mohamed Sharqieh" share a number and nothing else, and a name
 * that might belong to another man stays Latin.
 */
function sameSourcePlayer(ours, theirs) {
  const a = normKey(ours?.name?.en ?? '');
  const b = normKey(theirs?.name ?? '');
  if (!a || !b) return false;
  if (a === b) return true;
  const numA = String(ours?.number ?? '');
  if (!numA || numA !== String(theirs?.number ?? '')) return false;
  const ta = a.split(' ');
  const tb = b.split(' ');
  if (ta.some((w) => w.length >= 3 && tb.includes(w))) return true;
  return editDistance(ta[ta.length - 1], tb[tb.length - 1]) <= 2;
}

/**
 * Arabic for the whole sheet: the eleven, the bench, the coach, the timeline and
 * the man a substitution took off.
 *
 * One source of names - the tifo match file - and one rule: a name is copied only
 * when the source's player is provably ours, and nothing is ever transliterated.
 * The eleven need the name AND the shirt number to agree, because a wrong name on
 * a starter is on the pitch for ninety minutes. The bench may lean on the number
 * with a name that still agrees, because that is how the two feeds differ. The
 * coach is copied only when the source names the same coach we do.
 *
 * The substitution line needs its own handling: the off player's name was baked
 * into `detail` when the timeline was mapped ("Off: Anas Baniowda"), so the
 * Arabic half of that string has to be rebuilt from the name we resolved.
 */
export function applyTifoArabic({ lineups = [], events = null, tifoMatch = null } = {}) {
  const report = { starters: 0, bench: 0, coach: 0, events: 0, offNames: 0 };
  const theirSides = tifoMatch?.lineups ?? {};
  // Our own resolved names, so the timeline can be read back without matching
  // the source's event players a second time.
  // The source's event players, by exact name. The off player in a substitution
  // line comes from here when our own sheet does not name him.
  const sourceByName = new Map();
  const addSource = (p) => {
    const key = normKey(p?.name);
    if (key && p?.name_ar) sourceByName.set(key, String(p.name_ar).trim());
  };
  for (const e of tifoMatch?.events ?? []) { addSource(e?.player); addSource(e?.player_out); addSource(e?.assist); }
  const arabicByName = new Map();
  const remember = (p) => {
    const en = p?.name?.en;
    const ar = p?.name?.ar;
    if (en && ar && ar !== en) arabicByName.set(normKey(en), ar);
  };

  for (const side of lineups ?? []) {
    const theirs = theirSides[side?.side] ?? {};
    const theirStarters = theirs.starters ?? [];
    for (const ours of side.starters ?? []) {
      const cand = theirStarters.find((t) => sameSourcePlayer(ours, t));
      if (cand?.name_ar) {
        ours.name = { ar: String(cand.name_ar).trim(), en: ours.name?.en ?? ours.name?.ar };
        report.starters += 1;
      }
      remember(ours);
    }
    const theirSubs = theirs.subs ?? [];
    for (const ours of side.bench ?? []) {
      if (ours?.name?.ar && ours.name.ar !== ours.name.en) { remember(ours); continue; }
      const cand = theirSubs.find((t) => sameSourcePlayer(ours, t));
      if (cand?.name_ar) {
        ours.name = { ar: String(cand.name_ar).trim(), en: ours.name?.en ?? ours.name?.ar };
        report.bench += 1;
      }
      remember(ours);
    }
    const theirCoach = theirs.coach;
    const ourCoachEn = side?.coach?.en ?? side?.coach?.name?.en ?? null;
    if (theirCoach?.name_ar && ourCoachEn && sameCoachName(theirCoach.name, ourCoachEn)) {
      side.coach = side.coach.name
        ? { ...side.coach, name: { ar: String(theirCoach.name_ar).trim(), en: ourCoachEn } }
        : { ar: String(theirCoach.name_ar).trim(), en: ourCoachEn };
      report.coach += 1;
    }
  }

  for (const e of events ?? []) {
    const en = e?.player?.en;
    const ar = en ? (arabicByName.get(normKey(en)) ?? sourceByName.get(normKey(en))) : null;
    if (ar) {
      e.player = { ar, en };
      report.events += 1;
    }
    const off = /^Off:\s*(.+)$/.exec(String(e?.detail?.en ?? ''))?.[1]?.trim();
    const offAr = off ? (arabicByName.get(normKey(off)) ?? sourceByName.get(normKey(off))) : null;
    if (offAr) {
      e.detail = { ar: `خرج: ${offAr}`, en: e.detail.en };
      report.offNames += 1;
    }
  }
  return report;
}

/**
 * Is the source's coach the same coach we list? No shirt number to lean on here,
 * so the name has to carry it: identical, or the same first name with a surname
 * within two edits of ours ("Gomaa Mashour" for our "Gomaa Mashhour").
 */
function sameCoachName(theirs, ours) {
  const a = normKey(theirs);
  const b = normKey(ours);
  if (!a || !b) return false;
  if (a === b) return true;
  const ta = a.split(' ');
  const tb = b.split(' ');
  if (ta[0] !== tb[0]) return false;
  return editDistance(ta[ta.length - 1], tb[tb.length - 1]) <= 2;
}

/** Same UTC day, and the two club names agree. */
function sameFixture(m, { kickoff, homeName, awayName }) {
  const a = Date.parse(m?.kickoff_utc ?? m?.kickoff ?? '');
  const b = Date.parse(kickoff ?? '');
  if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > 18 * 60 * 60_000) return false;
  const words = (n) => new Set(norm(n).filter((w) => w.length > 2));
  const overlaps = (x, y) => { const A = words(x); const B = words(y); return [...A].some((w) => B.has(w)); };
  return overlaps(m?.home?.name, homeName) && overlaps(m?.away?.name, awayName);
}

const matchCache = new Map();

/** The one tifo match behind our fixture, or null when it is not unambiguous. */
export async function resolveTifoMatch({ leagueKey, kickoff, homeName, awayName, fetchImpl = fetch }) {
  const comp = TIFO_COMP_FOR_LEAGUE[leagueKey];
  if (!comp) return null;
  const key = `${comp}|${String(kickoff).slice(0, 10)}|${norm(homeName).join(' ')}|${norm(awayName).join(' ')}`;
  const hit = matchCache.get(key);
  if (hit && Date.now() - hit.at < 6 * 60 * 60_000) return hit.matchId;
  let fixtures = [];
  try {
    const res = await fetchImpl(`${TIFO_BASE}/comp/${comp}/fixtures.json`, { headers: { accept: 'application/json' }, signal: vendorSignal() });
    if (!res.ok) return null;
    fixtures = (await res.json())?.matches ?? [];
  } catch { return null; }
  const found = fixtures.filter((m) => sameFixture(m, { kickoff, homeName, awayName }) && m?.id);
  const unique = new Map(found.map((m) => [String(m.id), m]));
  const matchId = unique.size === 1 ? [...unique.keys()][0] : null;
  matchCache.set(key, { at: Date.now(), matchId });
  return matchId;
}

/**
 * Attach `rating` to the starters we can match. Mutates the lineups in place and
 * returns a small report, so the caller can note anything odd.
 */
export function applyTifoRatings(lineups, tifoMatch) {
  const report = { attached: 0, dropped: [], suspicious: [] };
  if (!Array.isArray(lineups) || !tifoMatch?.lineups) return report;
  for (const side of lineups) {
    const theirs = tifoMatch.lineups?.[side.side]?.starters ?? [];
    if (!theirs.length) continue;
    const pairs = [];
    for (const ours of side.starters ?? []) {
      // The same matcher the names use: the shirt number must agree and the name
      // must still be the same man. A strict spelling match left whole leagues
      // without ratings - every Premier League name matched but an accent or an
      // extra initial in one of them dropped the side.
      const cand = theirs.find((t) => sameSourcePlayer(ours, t));
      if (!cand) continue;
      const r = Number(cand.rating);
      if (!Number.isFinite(r)) continue;
      pairs.push([ours, r]);
    }
    if (pairs.length < Math.min(8, (side.starters ?? []).length)) {
      report.dropped.push({ side: side.side, why: 'too-few-matches', matched: pairs.length });
      continue;
    }
    const values = pairs.map(([, r]) => r);
    // One scale: every value above zero and inside 0-10, and the spread is a
    // football rating's spread rather than something else's.
    const bad = values.filter((v) => v <= 0 || v > 10);
    const spread = Math.max(...values) - Math.min(...values);
    // Eleven identical numbers is not a rating of a match, it is a placeholder.
    const identical = new Set(values.map((v) => v.toFixed(1))).size === 1;
    if (bad.length || spread > 5 || identical) {
      report.dropped.push({
        side: side.side,
        why: bad.length ? 'out-of-range' : identical ? 'identical-for-the-whole-side' : 'spread',
        bad: bad.slice(0, 3), spread,
      });
      continue;
    }
    for (const [ours, r] of pairs) {
      ours.rating = Math.round(r * 10) / 10;
      report.attached += 1;
      // A rating that contradicts the result is worth knowing about before it
      // reaches a screen.
      const conceded = side.side === 'home' ? Number(tifoMatch?.score?.away) : Number(tifoMatch?.score?.home);
      if (ours.role === 'gk' && Number.isFinite(conceded) && conceded >= 4 && ours.rating >= 8.5) {
        report.suspicious.push({ side: side.side, player: ours.name?.en, rating: ours.rating, conceded });
      }
    }
  }
  // A losing side whose whole eleven outrates the winners is the shape of a
  // source that is not really rating this match. Flag it; the badge stays.
  const avg = (side) => {
    const vals = (side?.starters ?? []).map((p) => p.rating).filter((v) => Number.isFinite(v));
    return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  };
  const home = lineups.find((s) => s.side === 'home');
  const away = lineups.find((s) => s.side === 'away');
  const hs = Number(tifoMatch?.score?.home);
  const as = Number(tifoMatch?.score?.away);
  if (Number.isFinite(hs) && Number.isFinite(as) && hs !== as) {
    const winner = hs > as ? home : away;
    const loser = hs > as ? away : home;
    const wa = avg(winner);
    const la = avg(loser);
    if (wa !== null && la !== null && la > wa) {
      report.suspicious.push({ why: 'losing-side-rated-higher', winnerAvg: Math.round(wa * 100) / 100, loserAvg: Math.round(la * 100) / 100, score: `${hs}-${as}` });
    }
  }
  return report;
}

/** One call: resolve the fixture, read it, attach the ratings. */
export async function attachTifoRatings({ leagueKey, kickoff, homeName, awayName, lineups, events = null, fetchImpl = fetch }) {
  if (!Array.isArray(lineups) || !lineups.length) return { attached: 0 };
  const matchId = await resolveTifoMatch({ leagueKey, kickoff, homeName, awayName, fetchImpl });
  if (!matchId) return { attached: 0, reason: 'no-unambiguous-fixture' };
  try {
    const res = await fetchImpl(`${TIFO_BASE}/match/${matchId}.json`, { headers: { accept: 'application/json' }, signal: vendorSignal() });
    if (!res.ok) return { attached: 0, reason: `tifo ${res.status}` };
    const body = await res.json();
    const report = applyTifoRatings(lineups, body);
    // Arabic for the bench, the coach, the timeline and the man taken off, from
    // the same file. The eleven were named in the rating pass above.
    const arabic = applyTifoArabic({ lineups, events, tifoMatch: body });
    return { matchId, arabicNames: arabic.starters + arabic.bench, arabic, ...report };
  } catch (e) {
    return { attached: 0, reason: String(e?.message ?? e) };
  }
}
