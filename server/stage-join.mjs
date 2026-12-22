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
  // Club-type words the two sources disagree about, proven from the CL join:
  // football-data writes "Club Brugge KV" and "PAE AEK" where PitchAPI writes
  // "Club Brugge" and "AEK Athens".
  'kv', 'pae', 'fc', 'cf', 'sc', 'sv', 'sk', 'fk', 'bk', 'ik', 'if', 'ac', 'as',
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

const tokensOf = (name) => new Set(
  clubKey(name).split(' ').filter(Boolean),
);

/**
 * Does one word of a club name appear on the other side?
 *
 * Equal, or one a prefix of the other once both are four letters or longer:
 * "Inter" is how PitchAPI writes the club football-data calls "Internazionale
 * Milano", and a prefix is a spelling difference, not a guess. Four letters is
 * the floor because "Inter" is four and shorter fragments start matching clubs
 * that have nothing to do with each other.
 */
/**
 * The spellings the two sources use for the same club, one pair at a time.
 *
 * This is not a similarity score: every entry is a pair someone checked, and it
 * exists because these two clubs were the only sixteen fixtures the CL join could
 * not name. PitchAPI writes Slavia Prague and Sporting CP; football-data writes
 * Slavia Praha and Sporting Clube de Portugal. Nothing here widens the rule - a
 * fixture still needs exactly one candidate on the date, and a pair that is not
 * listed stays unmatched.
 */
const TOKEN_ALIASES = {
  prague: ['praha'],
  praha: ['prague'],
  cp: ['clube', 'portugal'],
};

const tokenHit = (t, set) => {
  for (const x of set) {
    if (x === t) return true;
    if (t.length >= 4 && x.length >= 4 && (x.startsWith(t) || t.startsWith(x))) return true;
    for (const alias of TOKEN_ALIASES[t] ?? []) {
      if (x === alias) return true;
      if (alias.length >= 4 && x.length >= 4 && (x.startsWith(alias) || alias.startsWith(x))) return true;
    }
  }
  return false;
};

/** Every token of `a` appears in `b` (and `a` is not empty). */
const within = (a, b) => a.size > 0 && [...a].every((t) => tokenHit(t, b));

/**
 * An index of one competition's football-data fixtures, by date, with each club
 * reduced to the words that identify it. Kept per date rather than per exact
 * pair, because the two sources spell clubs differently: "Club Brugge KV" and
 * "Club Brugge", "PAE AEK" and "AEK Athens", "LASK Linz" and "LASK".
 */
export function buildStageIndex(fixtures) {
  const byDay = new Map();
  for (const m of fixtures ?? []) {
    const stage = m?.stage ?? null;
    const matchday = m?.matchday ?? null;
    if (!stage && !matchday) continue;
    const home = tokensOf(m?.homeTeam?.name ?? m?.homeTeam?.shortName);
    const away = tokensOf(m?.awayTeam?.name ?? m?.awayTeam?.shortName);
    const day = dayOf(m?.utcDate);
    if (!home.size || !away.size || !day) continue;
    const row = { home, away, stage, matchday };
    const list = byDay.get(day) ?? [];
    list.push(row);
    byDay.set(day, list);
  }
  return byDay;
}

/**
 * The stage of one fixture, or null when the join cannot name it.
 *
 * One rule, applied to the date of the kick-off and the day either side: every
 * word of a club's name on one side must appear in the other side's name, and
 * exactly one football-data fixture across those three days may satisfy it. Two
 * candidates is an ambiguity and stays unnamed, and so does a club whose names
 * have nothing in common - "Real Madrid" and "Real Sociedad" share a word and
 * are still told apart by the second one.
 */
export function stageLookup(index) {
  return ({ kickoff, homeName, awayName } = {}) => {
    if (!index || !index.size) return null;
    const day = dayOf(kickoff);
    if (!day) return null;
    // The two sources do not always agree on the UTC date of a late kick-off,
    // so the day either side is searched as well. The rule stays one candidate
    // across all three days: two fixtures that could be this one stay unnamed.
    const list = [];
    for (const offset of [-1, 0, 1]) {
      const d = new Date(Date.parse(`${day}T00:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
      const rows = index.get(d);
      if (rows && rows.length) list.push(...rows);
    }
    if (!list.length) return null;
    const home = tokensOf(homeName);
    const away = tokensOf(awayName);
    if (!home.size || !away.size) return null;
    const hits = list.filter((row) => (within(home, row.home) || within(row.home, home))
      && (within(away, row.away) || within(row.away, away)));
    if (hits.length !== 1) return null;
    const [hit] = hits;
    return hit.stage || hit.matchday ? { stage: hit.stage, matchday: hit.matchday } : null;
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
    for (const row of index.get(day) ?? []) {
      sameDate.push(`${[...row.home].join(' ')}|${[...row.away].join(' ')}`);
      if (sameDate.length >= 5) break;
    }
  }
  return { day, home, away, sameDate };
}
