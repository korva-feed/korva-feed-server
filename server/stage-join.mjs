/**
 * Stage headings for a competition another source serves the fixtures for.
 *
 * The app reads PitchAPI for the Premier League, the Champions League, Egypt and
 * Saudi Arabia, and PitchAPI's fixture object carries exactly eight fields -
 * away_team, date, home_team, id, score_away, score_home, status, time_utc.
 * There is no round, stage, group or matchday in it, so a CL fixture cannot be
 * grouped from the source that serves it.
 *
 * football-data does send a stage and a matchday for the same competition, so
 * this joins the two: one season-wide fetch, cached for hours, matched to the
 * PitchAPI fixtures on the UTC date of the kick-off plus both club names.
 *
 * The rule is deliberately narrow. A match is named only when exactly one
 * football-data fixture carries the same date and the same two clubs after
 * normalising their names; anything else - a missing date, one club that only
 * nearly matches, two fixtures that could both be the one - stays unmatched and
 * the fixture renders with no heading. A wrong heading on the wrong match is
 * worse than no heading, so the rule is never widened to make the numbers look
 * better.
 */

const STOP = new Set([
  'fc', 'cf', 'afc', 'sc', 'ac', 'club', 'cd', 'ud', 'rc', 'rcd', 'ca', 'sv', 'vfb', 'vfl',
  'fsv', 'tsg', 'bsc', 'as', 'ss', 'ssc', 'us', 'usm', 'bk', 'if', 'ff', 'kf', 'nk', 'fk',
  'the', 'de', 'of', 'club', 'sad', 'sa', 'calcio', 'football', 'soccer',
]);

/** A club name reduced to the words that identify it, for matching only. */
export function clubKey(name) {
  return String(name ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !STOP.has(w))
    .join(' ');
}

const dayOf = (iso) => {
  const t = Date.parse(iso ?? '');
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : '';
};

/**
 * An index of one competition's football-data fixtures, by date and both clubs.
 * Built once per fetch and cached by the caller.
 */
export function buildStageIndex(fixtures) {
  const byKey = new Map();
  for (const m of fixtures ?? []) {
    const stage = m?.stage ?? null;
    const matchday = m?.matchday ?? null;
    if (!stage && !matchday) continue;
    const home = clubKey(m?.homeTeam?.name ?? m?.homeTeam?.shortName);
    const away = clubKey(m?.awayTeam?.name ?? m?.awayTeam?.shortName);
    const day = dayOf(m?.utcDate);
    if (!home || !away || !day) continue;
    const key = `${day}|${home}|${away}`;
    // Two fixtures on the same day between the same two clubs would make the
    // match ambiguous, and an ambiguous match is not named.
    byKey.set(key, byKey.has(key) ? null : { stage, matchday });
  }
  return byKey;
}

/** The stage of one fixture, or null when the join cannot name it. */
export function stageLookup(index) {
  return ({ kickoff, homeName, awayName } = {}) => {
    if (!index || !index.size) return null;
    const day = dayOf(kickoff);
    const home = clubKey(homeName);
    const away = clubKey(awayName);
    if (!day || !home || !away) return null;
    const hit = index.get(`${day}|${home}|${away}`);
    return hit && (hit.stage || hit.matchday) ? hit : null;
  };
}

/**
 * Why one fixture did not match: the keys the index holds for that same date,
 * and the two club keys we looked for. Diagnostic only - it names nothing.
 */
export function diagnoseMiss(index, { kickoff, homeName, awayName } = {}) {
  const day = dayOf(kickoff);
  const home = clubKey(homeName);
  const away = clubKey(awayName);
  const sameDate = [];
  if (index && day) {
    for (const key of index.keys()) {
      if (key.startsWith(`${day}|`)) sameDate.push(key.slice(day.length + 1));
      if (sameDate.length >= 5) break;
    }
  }
  return { day, home, away, sameDate };
}
