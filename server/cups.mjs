/**
 * Cups: the competitions that are not leagues.
 *
 * A cup has no table to draw. It is played in rounds, and the app prints the
 * round as a heading instead of a table, which is the contract the client
 * already reads: a cup answers `/api/standings` with an empty table plus a
 * `rounds` list, and every match keeps the round the provider itself gave it.
 *
 * Two rules, because a heading on the wrong matches is worse than no heading:
 *
 *  1. the round label is the provider's own field, never invented from the
 *     date or the competition name;
 *  2. a round lists the app's own match ids, so the app can put a match under
 *     its heading without a second lookup.
 *
 * The registry is the one place that says which competitions are cups and
 * which source serves them. Adding a cup here is enough for the catalogue, the
 * standings endpoint and the day feed to treat it as one.
 */

// A name is never null in one language while it exists in the other: the app
// draws the Arabic cell first, and a null there is an empty name on screen.
const L = (ar, en) => ({ ar: ar ?? en ?? '', en: en ?? ar ?? '' });

/**
 * The provider's round names in Arabic.
 *
 * football-data and ESPN both name rounds in English, in their own spelling
 * ("Quarterfinals", "QUARTER_FINALS", "quarterfinals"), so the lookup is on a
 * folded key rather than on the exact string.
 */
const ROUND_AR = {
  'group stage': 'دور المجموعات',
  'group stages': 'دور المجموعات',
  'league stage': 'دور الدوري',
  'league phase': 'دور الدوري',
  'league': 'دور الدوري',
  'preliminary round': 'الدور التمهيدي',
  'first qualifying round': 'الدور التمهيدي الأول',
  'second qualifying round': 'الدور التمهيدي الثاني',
  'third qualifying round': 'الدور التمهيدي الثالث',
  'play-off round': 'الدور الفاصل',
  'playoffs': 'الدور الفاصل',
  'play-off': 'الدور الفاصل',
  'round of 128': 'دور الـ128',
  'round of 64': 'دور الـ64',
  'round of 32': 'دور الـ32',
  'round of 16': 'دور الـ16',
  'last 16': 'دور الـ16',
  'eighth finals': 'دور الـ16',
  'quarterfinals': 'ربع النهائي',
  'quarter-finals': 'ربع النهائي',
  'quarter finals': 'ربع النهائي',
  'semifinals': 'نصف النهائي',
  'semi-finals': 'نصف النهائي',
  'semi finals': 'نصف النهائي',
  'final': 'النهائي',
  'third place': 'تحديد المركز الثالث',
  'third-place': 'تحديد المركز الثالث',
  '1st round': 'الدور الأول',
  '2nd round': 'الدور الثاني',
  '3rd round': 'الدور الثالث',
  '4th round': 'الدور الرابع',
  '5th round': 'الدور الخامس',
  '6th round': 'الدور السادس',
  '7th round': 'الدور السابع',
  '8th round': 'الدور الثامن',
  // ESPN names the early rounds in words, not numbers.
  'first round': 'الدور الأول',
  'second round': 'الدور الثاني',
  'third round': 'الدور الثالث',
  'fourth round': 'الدور الرابع',
  'fifth round': 'الدور الخامس',
  'sixth round': 'الدور السادس',
  'seventh round': 'الدور السابع',
  'eighth round': 'الدور الثامن',
};

/** "round-of-16" -> "Round of 16": a provider slug is not a heading. */
const pretty = (s) => {
  const text = String(s ?? '').replace(/[-_]+/g, ' ').replace(/\s+/g, ' ').trim();
  return text ? text[0].toUpperCase() + text.slice(1) : '';
};

const fold = (s) => String(s ?? '').toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Arabic for a provider's round name, or the name itself when we do not know it. */
export function arabicRound(name) {
  const raw = String(name ?? '').trim();
  if (!raw) return '';
  // "Group A" / "Group C": the letter is part of the heading.
  const group = /^group\s+([a-z])$/i.exec(raw);
  if (group) return `المجموعة ${group[1].toUpperCase()}`;
  return ROUND_AR[fold(raw)] ?? pretty(raw);
}

/**
 * A provider round field -> our Localized label, or null when there is none.
 *
 * Providers hand this over in several shapes: a plain string ("Round of 16"),
 * an object with both languages, or a numeric matchday. Anything else is not a
 * round and returns null rather than a guess.
 */
export function roundLabel(raw) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'object') {
    const en = raw.en ?? raw.name_en ?? raw.name ?? raw.label ?? raw.title;
    const ar = raw.ar ?? raw.name_ar ?? en;
    if (en === undefined && ar === undefined) return null;
    const enText = String(en ?? ar).trim();
    if (!enText) return null;
    const arText = String(ar ?? '').trim();
    return L(arText && arText !== enText ? arText : arabicRound(enText), enText);
  }
  const text = String(raw).trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return L(`الجولة ${text}`, `Matchday ${text}`);
  return L(arabicRound(text), pretty(text));
}

/** A matchday number -> its label. */
export function matchdayLabel(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return null;
  return L(`الجولة ${num}`, `Matchday ${num}`);
}

/**
 * Matches -> the `rounds` list the app reads.
 *
 * Ordered by first appearance, so a cup reads from the earliest round to the
 * latest. A match with no round is left out of every heading: the app gives it
 * its own, which is better than filing it under a round it does not belong to.
 */
export function roundsFromMatches(matches = []) {
  const order = [];
  const byKey = new Map();
  for (const m of matches) {
    const label = m?.round;
    const en = String(label?.en ?? '').trim();
    const ar = String(label?.ar ?? '').trim();
    const key = en || ar;
    if (!key || !m?.id) continue;
    let row = byKey.get(key);
    if (!row) {
      row = {
        name: L(ar || arabicRound(en), en || ar),
        matches: [],
        // The round's place in the order of play, from the first match that
        // carries one. The app groups with this instead of guessing from names.
        sort: null,
      };
      byKey.set(key, row);
      order.push(row);
    }
    if (row.sort === null && typeof m?.roundSort === 'number') row.sort = m.roundSort;
    row.matches.push(m.id);
  }
  // Rounds in the order they are played; anything without a sort keeps the
  // order the source listed it in, after the ones we can place.
  return order
    .map((row, i) => ({ row, i }))
    .sort((a, b) => {
      const sa = a.row.sort ?? Number.POSITIVE_INFINITY;
      const sb = b.row.sort ?? Number.POSITIVE_INFINITY;
      return sa === sb ? a.i - b.i : sa - sb;
    })
    .map((x) => x.row);
}

/**
 * The cups the server serves.
 *
 * `id` is the app's competition id (what a catalogue row carries and what the
 * app asks for); `vendorId` is the id the source knows. `provider` says which
 * source answers, and the same value goes in the catalogue row, so the app
 * requests a cup the same way it requests a league.
 */
export const CUPS = [
  // The Champions League is deliberately NOT here yet. It is a cup, but it has
  // no rounds: its provider sends no round field at all, and marking it a cup
  // would take away its table in the app and put nothing in its place. It stays
  // a league until there is a rounds list to flip it with.
  {
    key: 'l_1XLtP0', provider: 'pitchapi', vendorId: 'l_1XLtP0', id: 'pa-l_1XLtP0',
    name: L('كأس العالم', 'World Cup'), country: L('العالم', 'World'),
    short: 'WC', color: '#121722', colorAlt: '#C9A227',
  },
  // The domestic cups. Our own two providers serve none of them; ESPN does, with
  // fixtures and line-ups and no player rating.
  {
    key: 'fa-cup', provider: 'espn', vendorId: 'eng.fa', id: 'fa-cup',
    name: L('كأس إنجلترا', 'FA Cup'), country: L('إنجلترا', 'England'),
    short: 'FAC', color: '#3D195B', colorAlt: '#FFFFFF',
  },
  {
    key: 'efl-cup', provider: 'espn', vendorId: 'eng.league_cup', id: 'efl-cup',
    name: L('كأس الرابطة الإنجليزية', 'EFL Cup'), country: L('إنجلترا', 'England'),
    short: 'EFL', color: '#00A650', colorAlt: '#FFFFFF',
  },
  {
    key: 'coupe-de-france', provider: 'espn', vendorId: 'fra.coupe_de_france', id: 'coupe-de-france',
    name: L('كأس فرنسا', 'Coupe de France'), country: L('فرنسا', 'France'),
    short: 'CDF', color: '#0B1E5A', colorAlt: '#FFFFFF',
  },
  {
    key: 'copa-del-rey', provider: 'espn', vendorId: 'esp.copa_del_rey', id: 'copa-del-rey',
    name: L('كأس إسبانيا', 'Copa del Rey'), country: L('إسبانيا', 'Spain'),
    short: 'CDR', color: '#C8102E', colorAlt: '#FFD100',
  },
  {
    key: 'coppa-italia', provider: 'espn', vendorId: 'ita.coppa_italia', id: 'coppa-italia',
    name: L('كأس إيطاليا', 'Coppa Italia'), country: L('إيطاليا', 'Italy'),
    short: 'CI', color: '#0B1E5A', colorAlt: '#FFFFFF',
  },
  // The two Arabic cups, from the one Arabic source that carries them. `page` is
  // the competition's fixture page; it is read a few times a day, never per
  // request.
  {
    key: 'egy-cup', provider: 'koorayoum', vendorId: 'egy-cup', id: 'egy-cup',
    page: '/league/%D9%83%D8%A3%D8%B3-%D9%85%D8%B5%D8%B1/matches',
    name: L('كأس مصر', 'Egypt Cup'), country: L('مصر', 'Egypt'),
    short: 'EC', color: '#C8102E', colorAlt: '#FFFFFF',
  },
  // The super cups. Each is one match or a handful, so the same cup path serves
  // them: fixtures, a team sheet and a timeline from ESPN. The ids are ESPN's own
  // catalogue entries, read from their soccer list rather than guessed.
  {
    key: 'ita-super-cup', provider: 'espn', vendorId: 'ita.super_cup', id: 'ita-super-cup',
    name: L('كأس السوبر الإيطالي', 'Italian Super Cup'), country: L('إيطاليا', 'Italy'),
    short: 'SCI', color: '#0B1E5A', colorAlt: '#FFFFFF',
  },
  {
    key: 'esp-super-cup', provider: 'espn', vendorId: 'esp.super_cup', id: 'esp-super-cup',
    name: L('كأس السوبر الإسباني', 'Spanish Super Cup'), country: L('إسبانيا', 'Spain'),
    short: 'SCE', color: '#C8102E', colorAlt: '#FFD100',
  },
  {
    key: 'ger-super-cup', provider: 'espn', vendorId: 'ger.super_cup', id: 'ger-super-cup',
    name: L('كأس السوبر الألماني', 'German Super Cup'), country: L('ألمانيا', 'Germany'),
    short: 'SCG', color: '#000000', colorAlt: '#DD0000',
  },
  {
    key: 'fra-super-cup', provider: 'espn', vendorId: 'fra.super_cup', id: 'fra-super-cup',
    name: L('كأس السوبر الفرنسي', 'Trophée des Champions'), country: L('فرنسا', 'France'),
    short: 'SCT', color: '#0B1E5A', colorAlt: '#FFFFFF',
  },
  {
    // No source we have carries these two. ESPN's catalogue has no Egyptian or
    // Saudi super cup, PitchAPI's has neither, and the Arabic source that carries
    // their federations' cups answers 404 on every slug we tried. They are in the
    // catalogue because the owner asked for them, with an honest empty state: the
    // competition appears, says it has no fixtures, and no date is invented.
    key: 'egy-super-cup', provider: 'none', vendorId: 'egy-super-cup', id: 'egy-super-cup',
    name: L('كأس السوبر المصري', 'Egyptian Super Cup'), country: L('مصر', 'Egypt'),
    short: 'ESC', color: '#C8102E', colorAlt: '#FFFFFF',
    emptyReason: L('البطولة لسه من غير ماتشات متاحة', 'No fixtures are available for this competition yet'),
  },
  {
    key: 'ksa-super-cup', provider: 'none', vendorId: 'ksa-super-cup', id: 'ksa-super-cup',
    name: L('كأس السوبر السعودي', 'Saudi Super Cup'), country: L('السعودية', 'Saudi Arabia'),
    short: 'KSC', color: '#00563F', colorAlt: '#FFFFFF',
    emptyReason: L('البطولة لسه من غير ماتشات متاحة', 'No fixtures are available for this competition yet'),
  },
  {
    // ESPN files the Community Shield under its old name, the Charity Shield.
    key: 'eng-community-shield', provider: 'espn', vendorId: 'eng.charity', id: 'eng-community-shield',
    name: L('درع المجتمع الإنجليزي', 'Community Shield'), country: L('إنجلترا', 'England'),
    short: 'CS', color: '#3D195B', colorAlt: '#FFFFFF',
  },
  {
    // ESPN carries this one as ksa.kings.cup, which is the same path the FA Cup
    // and the other domestic cups already take: fixtures, a timeline and line-ups
    // from one source. It was on koorayoum, which publishes no timeline at all and
    // had not yet shown a team sheet for it.
    key: 'ksa-cup', provider: 'espn', vendorId: 'ksa.kings.cup', id: 'ksa-cup',
    name: L('كأس خادم الحرمين الشريفين', "King's Cup"), country: L('السعودية', 'Saudi Arabia'),
    short: 'KC', color: '#00563F', colorAlt: '#FFFFFF',
  },
];

/** The cup a competition id or a provider pair names, if it is one. */
export function cupOf({ id = '', provider = '', vendorId = '' } = {}) {
  const raw = String(id ?? '').trim();
  return CUPS.find((c) => c.id === raw || c.vendorId === raw || (c.provider === provider && c.vendorId === vendorId)) ?? null;
}

/** The competition's own line about having no table. */
export const NO_CUP_TABLE = L('الكأس بتتلعب بأدوار، مفيش جدول ترتيب', 'A cup is played in rounds, so there is no table');
