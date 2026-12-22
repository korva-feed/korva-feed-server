/**
 * Round names and their order, for every competition that is played in rounds.
 *
 * The app groups fixtures under a heading and prints them in the order a
 * competition is played. Neither can be done from a label alone: "Quarterfinals"
 * sorts before "Round of 16" alphabetically, and a league-phase matchday has to
 * sit before the knockouts. So every match carries two extra fields beside its
 * round label:
 *
 *   roundName  the round in both languages, or null when the source does not say
 *   roundSort  a number that orders the rounds of one competition correctly
 *
 * Nothing here invents a round. football-data's `stage` is the field the CL is
 * grouped by, ESPN's `season.slug` and the round field the domestic cups give
 * are what those cups are grouped by, and a competition that sends neither keeps
 * roundName null so the app can say so instead of guessing from a date.
 *
 * The numbers are ours, not a source's: they only have to sort, so they are
 * spaced to leave room (group stage 100 + matchday, knockouts 200 and up).
 */
import { arabicRound, roundLabel } from './cups.mjs';

// A name is never null in one language while it exists in the other.
const L = (ar, en) => ({ ar: ar ?? en ?? '', en: en ?? ar ?? '' });

const fold = (s) => String(s ?? '').toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Where a round sits in the order of play. Null when the label is unknown. */
const SORT_BY_NAME = {
  'preliminary round': 10,
  'first qualifying round': 11,
  'second qualifying round': 12,
  'third qualifying round': 13,
  'play-off round': 20,
  'playoffs': 20,
  'play-off': 20,
  'play off': 20,
  'group stage': 100,
  'group stages': 100,
  'league stage': 100,
  'league phase': 100,
  'round of 128': 200,
  'round of 64': 210,
  'round of 32': 220,
  'last 32': 220,
  'round of 16': 230,
  'last 16': 230,
  'eighth finals': 230,
  'quarterfinals': 300,
  'quarter finals': 300,
  'semifinals': 400,
  'semi finals': 400,
  'third place': 450,
  'third place play-off': 450,
  'final': 500,
  '1st round': 60,
  'first round': 60,
  '2nd round': 61,
  'second round': 61,
  '3rd round': 62,
  'third round': 62,
  '4th round': 63,
  'fourth round': 63,
  '5th round': 64,
  'fifth round': 64,
  '6th round': 65,
  'sixth round': 65,
  '7th round': 66,
  'seventh round': 66,
  '8th round': 67,
  'eighth round': 67,
};

/** The order of a round given its label, or null when we do not know it. */
export function roundSortOf(name) {
  const key = fold(name);
  if (!key) return null;
  if (SORT_BY_NAME[key] !== undefined) return SORT_BY_NAME[key];
  // "Group A" sorts with the group stage, after the plain heading.
  const group = /^group ([a-z])$/.exec(key);
  if (group) return 100 + group[1].charCodeAt(0) - 96;
  return null;
}

/**
 * football-data's stage codes. Their CL sends `stage` and a `matchday` inside
 * the league phase, which is what the heading has to say.
 */
const STAGE = {
  // Keys are the folded form: `fold` turns "LEAGUE_STAGE" into "league stage".
  'preliminary round': { name: L('الدور التمهيدي', 'Preliminary round'), sort: 10 },
  'first qualifying round': { name: L('الدور التمهيدي الأول', 'First qualifying round'), sort: 11 },
  'second qualifying round': { name: L('الدور التمهيدي الثاني', 'Second qualifying round'), sort: 12 },
  'third qualifying round': { name: L('الدور التمهيدي الثالث', 'Third qualifying round'), sort: 13 },
  'playoffs': { name: L('الدور الفاصل', 'Play-offs'), sort: 20 },
  'play offs': { name: L('الدور الفاصل', 'Play-offs'), sort: 20 },
  'play off round': { name: L('الدور الفاصل', 'Play-off round'), sort: 20 },
  'group stage': { name: L('دور المجموعات', 'Group stage'), sort: 100 },
  'league stage': { name: L('دور المجموعات', 'League phase'), sort: 100 },
  'league phase': { name: L('دور المجموعات', 'League phase'), sort: 100 },
  'round of 32': { name: L('دور الـ32', 'Round of 32'), sort: 220 },
  'last 32': { name: L('دور الـ32', 'Round of 32'), sort: 220 },
  'round of 16': { name: L('دور الـ16', 'Round of 16'), sort: 230 },
  'last 16': { name: L('دور الـ16', 'Round of 16'), sort: 230 },
  'eighth finals': { name: L('دور الـ16', 'Round of 16'), sort: 230 },
  'quarter finals': { name: L('ربع النهائي', 'Quarter-finals'), sort: 300 },
  'semi finals': { name: L('نصف النهائي', 'Semi-finals'), sort: 400 },
  'third place': { name: L('تحديد المركز الثالث', 'Third place'), sort: 450 },
  'final': { name: L('النهائي', 'Final'), sort: 500 },
};

/**
 * A round from a provider's stage code and its matchday, or null.
 *
 * A group or league phase with a matchday keeps the number in the heading,
 * because "دور المجموعات" alone does not say which of the eight rounds a
 * fixture belongs to. A knockout stage has no matchday and gets no number.
 */
export function roundFromStage(stage, matchday) {
  const key = fold(stage);
  if (!key) return null;
  const hit = STAGE[key];
  if (!hit) return null;
  const day = Number(matchday);
  const numbered = (hit.sort === 100) && Number.isFinite(day) && day > 0;
  return {
    roundName: numbered
      ? L(`${hit.name.ar} - الجولة ${day}`, `${hit.name.en} - Matchday ${day}`)
      : hit.name,
    roundSort: numbered ? 100 + day : hit.sort,
  };
}

/**
 * A round from a free-text round field (ESPN's season slug, a cup's own round).
 * Returns null rather than a guess when the text names nothing we know.
 */
export function roundFromText(text) {
  const label = roundLabel(text);
  if (!label) return null;
  const en = String(label.en ?? '').trim();
  if (!en) return null;
  const sort = roundSortOf(en);
  return { roundName: L(label.ar || arabicRound(en), en), roundSort: sort };
}

/**
 * The two fields a match carries. `stage` wins when it is present, because it is
 * the more precise field; otherwise the round label is read.
 */
export function roundFields({ stage = null, matchday = null, round = null } = {}) {
  const fromStage = roundFromStage(stage, matchday);
  if (fromStage) return fromStage;
  // A league has no stage, only a matchday: the same heading and the same place
  // in the order, so a league tab can group and sort by the same two fields.
  // football-data marks a league's own fixtures "REGULAR_SEASON", which is not a
  // round: a league's round is its matchday, and that is the heading here.
  const stageKey = fold(stage);
  const neutral = !stageKey || stageKey === 'regular season' || stageKey === 'regular season stage';
  const day = Number(matchday);
  if (neutral && Number.isFinite(day) && day > 0) {
    return { roundName: L(`الجولة ${day}`, `Matchday ${day}`), roundSort: 100 + day };
  }
  const text = typeof round === 'string'
    ? round
    : round?.en ?? round?.ar ?? '';
  const fromText = text ? roundFromText(text) : null;
  if (fromText) return fromText;
  return { roundName: null, roundSort: null };
}
