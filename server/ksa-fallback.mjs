/**
 * Saudi fixtures when GOAL will not answer.
 *
 * GOAL owns the Saudi league: its fixtures, its scores, its table. But it is a
 * single point of failure on a rate-limited key, and when it throttles the whole
 * league disappears from the day feed - which for this app is the league that
 * matters most.
 *
 * PitchAPI covers the same competition (l_0Lpz1f) and its match resources are
 * good: line-ups, events, statistics, head to head. What is not good is its
 * Saudi FIXTURE LIST - 504 rows for 306 distinct pairings, with postponed
 * duplicates - so it is only ever a second source, and only after the list has
 * been put through rules that are strict on purpose:
 *
 *  1. postponed rows are dropped.
 *  2. rows collapse by home club, away club and round.
 *  3. if two surviving rows for the same pairing and day disagree - on the date,
 *     on the score, or on whether it was played - that fixture is HELD: it is
 *     left out of the day rather than guessed at. A missing match is acceptable;
 *     a wrong one is not.
 *
 * Everything kept is mapped through the PitchAPI adapter's own mapper, so the
 * ids and shapes are the ones the rest of the app already understands
 * (pa-ksa-<match>, pa-ksa-<team>), and the match detail route answers for them
 * through the PitchAPI branch it already has.
 */
import { mapLeague } from './pitchapi.mjs';
import { fetchPitchFixtures, seasonOf } from './pitchdetail.mjs';

// A name is never null in one language while it exists in the other: the app
// draws the Arabic cell first, and a null there is an empty name on screen.
const L = (ar, en) => ({ ar: ar ?? en ?? '', en: en ?? ar ?? '' });

/** The competition as the app names it. */
export const SAUDI_DEF = {
  key: 'ksa',
  id: 'l_0Lpz1f',
  name: L('دوري روشن السعودي', 'Saudi Pro League'),
  country: L('السعودية', 'Saudi Arabia'),
  short: 'KSA',
  color: '#00563F',
  colorAlt: '#FFFFFF',
};

const pairKey = (m) => `${m?.home_team?.id ?? ''}|${m?.away_team?.id ?? ''}|${String(m?.round ?? '')}`;
const dayOf = (m) => String(m?.time_utc ?? m?.date ?? '').slice(0, 10);
const scoreOf = (m) => `${m?.score_home ?? ''}-${m?.score_away ?? ''}`;

/**
 * Apply the rules. Pure, so the rules can be read and tested without a vendor.
 * Returns the rows to keep and the rows held back, each held row with its reason.
 */
export function dedupeSaudiFixtures(matches) {
  const kept = [];
  const held = [];
  const groups = new Map();
  for (const m of Array.isArray(matches) ? matches : []) {
    if (!m || !m.home_team || !m.away_team || !m.id) continue;
    if (String(m.status ?? '') === 'postponed') continue;
    const key = pairKey(m);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(m);
  }
  for (const [key, rows] of groups) {
    const unique = new Map(rows.map((r) => [r.id, r]));
    const list = [...unique.values()];
    if (list.length === 1) {
      kept.push(list[0]);
      continue;
    }
    // More than one distinct row for the same pairing and round: only keep them
    // if every row says exactly the same thing. Anything else is a question, and
    // a question is held, not answered.
    const signatures = new Set(list.map((r) => `${dayOf(r)}|${scoreOf(r)}|${String(r.status ?? '')}`));
    if (signatures.size === 1) kept.push(list[0]);
    else held.push({ key, ids: list.map((r) => r.id), days: list.map(dayOf) });
  }
  return { kept, held };
}

/**
 * The Saudi part for the day feed, in the shape buildDay already reads.
 *
 * `cache` is the shared PitchAPI season cache, so a second day in the same
 * season costs nothing. A failure returns a part with no matches and its error,
 * exactly as a failing provider part does, so the day says why the league is
 * missing instead of pretending it is empty.
 */
export async function pitchSaudiPart({ key, cache, fetchImpl = fetch, now = Date.now() } = {}) {
  const base = {
    // The part id matches the matches' own leagueId (`pa-ksa`), the way the
    // Egyptian part does; DAY_ALIASES maps it back to `ksa` for the day's
    // priority order.
    id: 'pa-ksa',
    name: SAUDI_DEF.name,
    country: SAUDI_DEF.country,
    short: SAUDI_DEF.short,
    color: SAUDI_DEF.color,
    colorAlt: SAUDI_DEF.colorAlt,
    provider: 'pitchapi',
    // Says which source answered, so a league that looks odd can be traced.
    source: 'pitchapi-fallback',
    fallback: true,
    matches: [],
    teams: {},
    held: [],
  };
  if (!key) return { ...base, error: 'no pitchapi key' };
  const season = seasonOf(new Date(now).toISOString());
  let fixtures = [];
  try {
    fixtures = await fetchPitchFixtures({ leagueId: SAUDI_DEF.id, season, key, cache, fetchImpl });
  } catch (e) {
    return { ...base, error: `pitchapi saudi fixtures unavailable: ${String(e?.message ?? e)}` };
  }
  const { kept, held } = dedupeSaudiFixtures(fixtures);
  const mapped = mapLeague('ksa', kept, now, SAUDI_DEF);
  const leagueId = mapped.league.id;
  return {
    ...base,
    leagueId,
    name: mapped.league.name,
    country: mapped.league.country,
    short: mapped.league.short,
    color: mapped.league.color,
    colorAlt: mapped.league.colorAlt,
    ...(mapped.league.logoUrl ? { logoUrl: mapped.league.logoUrl } : {}),
    teams: Object.fromEntries(Object.entries(mapped.teams).filter(([, t]) => t.leagueId === leagueId)),
    matches: mapped.matches,
    held,
    ...(held.length ? { heldNote: `${held.length} saudi fixtures held: the source lists them twice with different results` } : {}),
  };
}
