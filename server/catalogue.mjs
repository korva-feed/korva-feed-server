import { unwrapList } from './unwrap.mjs';
import { CUPS, cupOf } from './cups.mjs';
import { vendorSignal } from './timeout.mjs';

/**
 * League catalogue: the app's competition list comes from the providers, not
 * from a hardcoded set.
 *
 *   PitchAPI  GET /v1/leagues                  (77 competitions)
 *   GOAL API  GET /v1/leagues?countryId=42|97  (Egypt, Saudi)
 *
 * Each entry keeps the provider and the vendor id, so a league row in the app
 * can be turned back into a feed request. Ordering is fixed by importance for
 * this user: Egypt, Saudi, the big five, then everything else alphabetically.
 *
 * The catalogue endpoint's exact field names were NOT captured, so the reader
 * accepts several spellings (id/leagueId, name/leagueName/title, country/
 * countryName). Verified only against synthetic rows in
 * scripts/test-catalogue.mjs.
 */

// A name is never null in one language while it exists in the other: the app
// draws the Arabic cell first, and a null there is an empty name on screen.
const L = (ar, en) => ({ ar: ar ?? en ?? '', en: en ?? ar ?? '' });
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Well-known competitions in Arabic; anything else falls back to the vendor name. */
export const AR_LEAGUE_NAMES = {
  'premier league egypt': 'الدوري المصري',
  'egyptian premier league': 'الدوري المصري',
  'egyptian league': 'الدوري المصري',
  'saudi league': 'دوري روشن السعودي',
  'saudi pro league': 'دوري روشن السعودي',
  'premier league': 'الدوري الإنجليزي',
  'english premier league': 'الدوري الإنجليزي',
  'la liga': 'الدوري الإسباني',
  laliga: 'الدوري الإسباني',
  'primera division': 'الدوري الإسباني',
  'serie a': 'الدوري الإيطالي',
  bundesliga: 'الدوري الألماني',
  'ligue 1': 'الدوري الفرنسي',
  'champions league': 'دوري أبطال أوروبا',
  'uefa champions league': 'دوري أبطال أوروبا',
  'europa league': 'الدوري الأوروبي',
  'uefa europa league': 'الدوري الأوروبي',
  'conference league': 'دوري المؤتمر الأوروبي',
  'uefa conference league': 'دوري المؤتمر الأوروبي',
  'fa cup': 'كأس الاتحاد الإنجليزي',
  'efl cup': 'كأس الرابطة الإنجليزية',
  'carabao cup': 'كأس الرابطة الإنجليزية',
  'copa del rey': 'كأس ملك إسبانيا',
  'coppa italia': 'كأس إيطاليا',
  'dfb pokal': 'كأس ألمانيا',
  'coupe de france': 'كأس فرنسا',
  'egypt cup': 'كأس مصر',
  'egyptian cup': 'كأس مصر',
  'kings cup': 'كأس الملك',
  'saudi kings cup': 'كأس الملك',
  'saudi super cup': 'السوبر السعودي',
  'egyptian super cup': 'السوبر المصري',
  'africa cup of nations': 'كأس الأمم الأفريقية',
  'caf champions league': 'دوري أبطال أفريقيا',
  'world cup': 'كأس العالم',
  'club world cup': 'كأس العالم للأندية',
};

const AR_COUNTRIES = {
  egypt: 'مصر', 'saudi arabia': 'السعودية', saudi: 'السعودية', england: 'إنجلترا', spain: 'إسبانيا',
  italy: 'إيطاليا', germany: 'ألمانيا', france: 'فرنسا', europe: 'أوروبا', africa: 'أفريقيا',
  'united arab emirates': 'الإمارات', qatar: 'قطر', morocco: 'المغرب', tunisia: 'تونس',
  algeria: 'الجزائر', turkey: 'تركيا', portugal: 'البرتغال', netherlands: 'هولندا',
};

/** Importance for this user: Egypt, Saudi, big five, then everything else. */
const ORDER = [
  'الدوري المصري', 'دوري روشن السعودي', 'الدوري الإنجليزي', 'الدوري الإسباني',
  'الدوري الإيطالي', 'الدوري الألماني', 'الدوري الفرنسي', 'دوري أبطال أوروبا',
];
const rank = (arName) => {
  const i = ORDER.indexOf(arName);
  return i === -1 ? 100 : i;
};

/**
 * Arabic league name. Country matters: "Premier League" is the Egyptian league
 * in Egypt and the English one in England, and the Saudi league is listed as
 * either "Saudi League" or "Premier League".
 */
/**
 * The country a well-known competition name belongs to. A name-only match is
 * what put "الدوري الإيطالي" on Brazil's Serie A and "الدوري الألماني" on
 * Austria's Bundesliga, so a known name in a different country is named after
 * that country instead.
 */
const NAME_OWNER = {
  'serie a': 'italy',
  bundesliga: 'germany',
  'la liga': 'spain',
  laliga: 'spain',
  'primera division': 'spain',
  'ligue 1': 'france',
  'premier league': 'england',
};

/**
 * Competitions whose bare name is shared by several countries, named per country.
 *
 * "Super League" is Switzerland's and China's, "Serie B" is Italy's and Brazil's,
 * "1. Liga" is the Czech and the Slovak second tier. The bare name has no single
 * Arabic answer, so the country decides; a country missing from this table keeps the
 * vendor's Latin name rather than borrowing another country's.
 */
/**
 * Two rows, one competition. A vendor's own Arabic label for a competition is not
 * always the name the app uses for it, so the same cup can arrive twice under two
 * spellings. The row carrying a served feed id wins the collapse.
 */
const SAME_COMPETITION_AR = {
  'كأس سوبر مصر': 'كأس السوبر المصري',
};

const AR_LEAGUE_BY_COUNTRY = {
  'premiership|scotland': 'الدوري الإسكتلندي الممتاز',
  'super league|switzerland': 'الدوري السويسري الممتاز',
  'super league|china': 'الدوري الصيني الممتاز',
  'pro league|united arab emirates': 'دوري المحترفين الإماراتي',
  'super liga|serbia': 'الدوري الصربي الممتاز',
  '1 liga|czechia': 'الدوري التشيكي',
  '1 liga|slovakia': 'الدوري السلوفاكي',
  '1 division|denmark': 'دوري الدرجة الأولى الدنماركي',
  'serie b|brazil': 'دوري الدرجة الثانية البرازيلي',
  'liga 1|peru': 'الدوري البيروفي',
  'division profesional|paraguay': 'الدوري الباراغواياني',
};

export function leagueNameAr(en, countryEn, countryAr = '') {
  const n = norm(en);
  const c = norm(countryEn);
  const byCountry = AR_LEAGUE_BY_COUNTRY[`${n}|${c}`];
  if (byCountry) return byCountry;
  // A women's competition is its own competition, not the men's league.
  if (/\bwomen\b/.test(n)) {
    if (c === 'saudi arabia' || c === 'saudi') return 'دوري روشن السعودي للسيدات';
    if (countryAr) return `${String(en).replace(/\s*Wom[ae]n'?s?\s*/i, ' ').trim()} - ${countryAr}`;
  }
  if (c === 'egypt' && n.includes('premier league')) return 'الدوري المصري';
  if ((c === 'saudi arabia' || c === 'saudi') && (n.includes('premier league') || n.includes('saudi league'))) {
    return 'دوري روشن السعودي';
  }
  const owner = NAME_OWNER[n];
  if (owner && c && c !== owner) {
    return countryAr ? `دوري ${countryAr}` : String(en);
  }
  return AR_LEAGUE_NAMES[n] ?? String(en);
}

/** Vendor id -> the league id the adapters use, for the competitions they serve directly. */
const FEED_IDS = {
  'pitchapi:l_46aZMC': 'pa-egy',
  'goalapi:cmr77dvw600b9rx06euixf818': 'go-ksa',
  'goalapi:cmr77dwd000irrx06go0ax033': 'go-egy',
};

/**
 * Which league id the app's dataset actually serves, by competition rather than
 * by vendor row. Egypt is served by PitchAPI (pa-egy) and Saudi by GOAL
 * (go-ksa) no matter which provider listed the competition, so a card that
 * pointed at its own vendor id opened an empty table.
 */
const SERVED_LEAGUES = [
  { feed: 'pa-egy', country: 'egypt', names: ['premier league', 'egyptian premier league', 'egyptian league'] },
  { feed: 'go-ksa', country: 'saudi arabia', names: ['saudi pro league', 'saudi league', 'roshn saudi league', 'saudi premier league'] },
  // The six competitions the adapter serves, so the client can go from an app league
  // id to its catalogue row without guessing by name. Four competitions are called
  // "Premier League" (Egypt, England, Russia, Canada) and the name alone put
  // Haaland's matches under الدوري المصري.
  { feed: 'pl', country: 'england', names: ['premier league', 'english premier league', 'epl'] },
  { feed: 'pd', country: 'spain', names: ['la liga', 'laliga', 'primera division', 'spanish la liga'] },
  { feed: 'bl1', country: 'germany', names: ['bundesliga', 'german bundesliga'] },
  { feed: 'fl1', country: 'france', names: ['ligue 1', 'french ligue 1'] },
  { feed: 'sa', country: 'italy', names: ['serie a', 'italian serie a'] },
  { feed: 'cl', countries: ['europe', 'world', ''], names: ['uefa champions league', 'champions league'] },
];

export function servedFeedId(entry) {
  const country = norm(entry?.country?.en ?? '');
  const name = norm(entry?.name?.en ?? '');
  // Both sides now carry a country, so the match is exact: a bare "Premier
  // League" row is England, never Egypt. A competition with no single country
  // (the Champions League) lists the ones it can carry.
  const hit = SERVED_LEAGUES.find((s) => s.names.includes(name)
    && (s.countries ? s.countries.includes(country) : country === s.country));
  return hit ? hit.feed : null;
}


/** ISO-3 codes the vendor puts on a competition row -> country names. */
const ISO_COUNTRIES = {
  EGY: ['مصر', 'Egypt'], KSA: ['السعودية', 'Saudi Arabia'], SAU: ['السعودية', 'Saudi Arabia'],
  ENG: ['إنجلترا', 'England'], ESP: ['إسبانيا', 'Spain'], ITA: ['إيطاليا', 'Italy'],
  GER: ['ألمانيا', 'Germany'], DEU: ['ألمانيا', 'Germany'], FRA: ['فرنسا', 'France'],
  POR: ['البرتغال', 'Portugal'], NED: ['هولندا', 'Netherlands'], BEL: ['بلجيكا', 'Belgium'],
  TUR: ['تركيا', 'Turkey'], GRE: ['اليونان', 'Greece'], SCO: ['اسكتلندا', 'Scotland'],
  SUI: ['سويسرا', 'Switzerland'], AUT: ['النمسا', 'Austria'], DEN: ['الدنمارك', 'Denmark'],
  SWE: ['السويد', 'Sweden'], NOR: ['النرويج', 'Norway'], FIN: ['فنلندا', 'Finland'],
  ISL: ['آيسلندا', 'Iceland'], POL: ['بولندا', 'Poland'], CRO: ['كرواتيا', 'Croatia'],
  ROU: ['رومانيا', 'Romania'], LAT: ['لاتفيا', 'Latvia'], ISR: ['الكيان الصهيوني', 'Israel'],
  USA: ['أمريكا', 'United States'], MEX: ['المكسيك', 'Mexico'], BRA: ['البرازيل', 'Brazil'],
  ARG: ['الأرجنتين', 'Argentina'], COL: ['كولومبيا', 'Colombia'], CHI: ['تشيلي', 'Chile'],
  JPN: ['اليابان', 'Japan'], KOR: ['كوريا الجنوبية', 'South Korea'], AUS: ['أستراليا', 'Australia'],
  IND: ['الهند', 'India'], THA: ['تايلاند', 'Thailand'], QAT: ['قطر', 'Qatar'],
  RSA: ['جنوب أفريقيا', 'South Africa'], INT: ['العالم', 'World'], EUR: ['أوروبا', 'Europe'],
  // The codes PitchAPI actually sends that were missing here. Without them a row
  // fell through to the name-based table and came out as the wrong competition:
  // its Canadian "Premier League" (CAN) was labelled England and swallowed the
  // real English one, and its Ecuadorian "Serie A" (ECU) did the same to Italy.
  CAN: ['كندا', 'Canada'], ECU: ['الإكوادور', 'Ecuador'], BOL: ['بوليفيا', 'Bolivia'],
  VEN: ['فنزويلا', 'Venezuela'], RUS: ['روسيا', 'Russia'], PAR: ['باراغواي', 'Paraguay'],
  PER: ['بيرو', 'Peru'], CHN: ['الصين', 'China'], IRL: ['أيرلندا', 'Ireland'],
  SRB: ['صربيا', 'Serbia'], SVK: ['سلوفاكيا', 'Slovakia'], LVA: ['لاتفيا', 'Latvia'],
  UAE: ['الإمارات', 'United Arab Emirates'], CZE: ['التشيك', 'Czechia'],
  'INT-2': ['أوروبا', 'Europe'],
};

/**
 * Competition -> country and Arabic name, for the rows the vendor returns with
 * no country at all (66 of 71 on the live feed). Only used when the row itself
 * carries nothing, so an Egyptian "Premier League" keeps Egypt.
 */
const LEAGUE_META = {
  'premier league': { country: 'England', ar: 'الدوري الإنجليزي' },
  championship: { country: 'England', ar: 'دوري البطولة الإنجليزية' },
  'league one': { country: 'England', ar: 'الدوري الإنجليزي - الدرجة الأولى' },
  'league two': { country: 'England', ar: 'الدوري الإنجليزي - الدرجة الثانية' },
  'women s premier league': { country: 'England', ar: 'الدوري الإنجليزي للسيدات' },
  laliga: { country: 'Spain', ar: 'الدوري الإسباني' },
  laliga2: { country: 'Spain', ar: 'دوري الدرجة الثانية الإسباني' },
  'serie a': { country: 'Italy', ar: 'الدوري الإيطالي' },
  'serie b': { country: 'Italy', ar: 'دوري الدرجة الثانية الإيطالي' },
  bundesliga: { country: 'Germany', ar: 'الدوري الألماني' },
  '2 bundesliga': { country: 'Germany', ar: 'دوري الدرجة الثانية الألماني' },
  '3 liga': { country: 'Germany', ar: 'الدوري الألماني - الدرجة الثالثة' },
  'ligue 1': { country: 'France', ar: 'الدوري الفرنسي' },
  'ligue 2': { country: 'France', ar: 'دوري الدرجة الثانية الفرنسي' },
  'champions league': { country: 'Europe', ar: 'دوري أبطال أوروبا' },
  'europa league': { country: 'Europe', ar: 'الدوري الأوروبي' },
  'conference league': { country: 'Europe', ar: 'دوري المؤتمر الأوروبي' },
  'saudi pro league': { country: 'Saudi Arabia', ar: 'دوري روشن السعودي' },
  'saudi first division': { country: 'Saudi Arabia', ar: 'دوري الدرجة الأولى السعودي' },
  'world cup': { country: 'World', ar: 'كأس العالم' },
  eredivisie: { country: 'Netherlands', ar: 'الدوري الهولندي' },
  'eerste divisie': { country: 'Netherlands', ar: 'دوري الدرجة الثانية الهولندي' },
  'liga portugal': { country: 'Portugal', ar: 'الدوري البرتغالي' },
  'liga i': { country: 'Romania', ar: 'الدوري الروماني' },
  'super lig': { country: 'Turkey', ar: 'الدوري التركي' },
  '1 lig': { country: 'Turkey', ar: 'دوري الدرجة الأولى التركي' },
  'super league 1': { country: 'Greece', ar: 'الدوري اليوناني' },
  superligaen: { country: 'Denmark', ar: 'الدوري الدنماركي' },
  eliteserien: { country: 'Norway', ar: 'الدوري النرويجي' },
  allsvenskan: { country: 'Sweden', ar: 'الدوري السويدي' },
  veikkausliiga: { country: 'Finland', ar: 'الدوري الفنلندي' },
  'besta deild': { country: 'Iceland', ar: 'الدوري الآيسلندي' },
  ekstraklasa: { country: 'Poland', ar: 'الدوري البولندي' },
  hnl: { country: 'Croatia', ar: 'الدوري الكرواتي' },
  virsliga: { country: 'Latvia', ar: 'الدوري اللاتفي' },
  'challenge league': { country: 'Switzerland', ar: 'دوري الدرجة الثانية السويسري' },
  'challenger pro league': { country: 'Belgium', ar: 'دوري الدرجة الثانية البلجيكي' },
  'first division a': { country: 'Belgium', ar: 'الدوري البلجيكي' },
  'liga mx': { country: 'Mexico', ar: 'الدوري المكسيكي' },
  mls: { country: 'United States', ar: 'الدوري الأمريكي' },
  'mls next pro': { country: 'United States', ar: 'الدوري الأمريكي - الرديف' },
  'usl championship': { country: 'United States', ar: 'دوري USL' },
  'usl league one': { country: 'United States', ar: 'دوري USL - الدرجة الأولى' },
  'liga profesional': { country: 'Argentina', ar: 'الدوري الأرجنتيني' },
  'primera a': { country: 'Colombia', ar: 'الدوري الكولومبي' },
  'liga de primera': { country: 'Chile', ar: 'الدوري التشيلي' },
  'paulista a1': { country: 'Brazil', ar: 'دوري باوليستا' },
  'j league': { country: 'Japan', ar: 'الدوري الياباني' },
  'j3 league': { country: 'Japan', ar: 'الدوري الياباني - الدرجة الثالثة' },
  'k league 1': { country: 'South Korea', ar: 'الدوري الكوري' },
  'k league 2': { country: 'South Korea', ar: 'دوري الدرجة الثانية الكوري' },
  'a league': { country: 'Australia', ar: 'الدوري الأسترالي' },
  'indian super league': { country: 'India', ar: 'الدوري الهندي' },
  'thai league 1': { country: 'Thailand', ar: 'الدوري التايلاندي' },
  'qatar stars league': { country: 'Qatar', ar: 'دوري نجوم قطر' },
  'premier soccer league': { country: 'South Africa', ar: 'الدوري الجنوب أفريقي' },
  "ligat ha al": { country: 'Israel', ar: 'الدوري الصهيوني' },
  cup: { ar: 'كأس' },
  'league cup': { ar: 'كأس الرابطة' },
  'super cup': { ar: 'كأس السوبر' },
  'second division a': { ar: 'دوري الدرجة الثانية أ' },
};

/** Arabic for a cup name that carries its country: "Cup" in Egypt -> كأس مصر. */
const countryCupName = (ar, countryAr) => {
  if (!countryAr) return ar;
  if (ar === 'كأس') return `كأس ${countryAr}`;
  if (ar === 'كأس الرابطة') return `كأس رابطة ${countryAr}`;
  if (ar === 'كأس السوبر') return `كأس سوبر ${countryAr}`;
  return ar;
};

/** English country name -> Arabic, derived from the ISO table so the two never drift. */
const COUNTRY_AR = Object.fromEntries(
  Object.values(ISO_COUNTRIES).map(([ar, en]) => [norm(en), ar]),
);

const arabicCountry = (name) => AR_COUNTRIES[norm(name)] ?? COUNTRY_AR[norm(name)] ?? '';

const pick = (o, keys) => keys.map((k) => o?.[k]).find((v) => v !== undefined && v !== null && v !== '');

/** One vendor row -> a catalogue entry (or null when it is not a league we can use). */
export function mapLeagueRow(row, provider) {
  if (!row) return null;
  const id = pick(row, ['id', 'leagueId', 'league_id', 'key']);
  const en = pick(row, ['name', 'leagueName', 'title', 'league_name']);
  if (!id || !en) return null;
  const nname = norm(en);
  let countryEn = String(pick(row, ['countryName', 'country', 'country_name']) ?? '');
  let countryAr = countryEn ? arabicCountry(countryEn) : '';
  // The vendor often sends only an ISO code, and 66 of 71 live rows send nothing
  // at all: fill from the code, then from what we know about the competition.
  const code = String(pick(row, ['country_code', 'countryCode', 'countryIso', 'iso']) ?? '').toUpperCase();
  if (!countryEn && code) {
    const iso = ISO_COUNTRIES[code];
    if (iso) { countryAr = iso[0]; countryEn = iso[1]; }
  }
  // Whether the row knew its own country decides which Arabic name wins.
  const ownCountry = !!countryEn;
  const meta = LEAGUE_META[nname];
  // A country the row stated itself always wins over one guessed from the
  // competition's name. An unknown code is left blank rather than borrowed: the
  // name is not evidence of where the competition is played.
  if (!countryEn && !code && meta?.country) {
    countryEn = meta.country;
    countryAr = arabicCountry(meta.country);
  }
  // A competition-specific Arabic name only when the row has no country of its
  // own, so an Egyptian "Premier League" stays الدوري المصري.
  let baseAr = ownCountry ? leagueNameAr(en, countryEn, countryAr) : (meta?.ar ?? leagueNameAr(en, countryEn, countryAr));
  // leagueNameAr returns the English name when it has no mapping; a generic
  // competition name ("Cup") is still better Arabic than the vendor string.
  // The competition's Arabic name from the table is only used when the table's
  // country agrees with the row's. "Serie B" is Italy's second division and
  // Brazil's, and the table's answer for the bare name put Italy's Arabic on a
  // row whose clubs are all Brazilian.
  const metaAgrees = !countryEn || !meta?.country || norm(meta.country) === norm(countryEn);
  if (baseAr === String(en) && meta?.ar && metaAgrees) baseAr = meta.ar;
  const ar = countryCupName(baseAr, countryAr);
  return {
    id: `${provider === 'pitchapi' ? 'pa' : 'go'}-${id}`,
    provider,
    vendorId: String(id),
    name: L(ar, String(en)),
    country: L(countryAr || countryEn, countryEn),
    logo: pick(row, ['logo', 'logoUrl', 'image', 'image_url']) ?? null,
    /** League id already present in the app's dataset, when the adapter serves it. */
    feedId: FEED_IDS[`${provider}:${id}`] ?? null,
    // A cup has no table and is grouped by rounds; the app needs to know which
    // competitions those are to file them in their own section and to skip the
    // table tab. The registry is the one place that decides.
    type: cupOf({ id: `${provider === 'pitchapi' ? 'pa' : 'go'}-${id}`, provider, vendorId: String(id) }) ? 'cup' : 'league',
    rank: rank(ar),
  };
}

/**
 * Vendor spellings of the same competition. PitchAPI lists La Liga twice
 * ("LaLiga" and "Primera Division"); without this the Arabic list shows two
 * identical cards.
 */
const NAME_ALIASES = {
  'primera division': 'laliga',
  'la liga': 'laliga',
  'laliga ea sports': 'laliga',
};

const canonicalName = (en) => {
  const n = norm(en);
  return NAME_ALIASES[n] ?? n;
};

/** Merge both providers, dedupe by English name, and order for this user. */
export function buildCatalogue({ pitch = [], goal = [] } = {}) {
  const byName = new Map();
  for (const [rows, provider] of [[pitch, 'pitchapi'], [goal, 'goalapi']]) {
    for (const row of rows ?? []) {
      const entry = mapLeagueRow(row, provider);
      if (!entry) continue;
      // The served id wins: a vendor row can point at a feed the app does not
      // serve (GOAL's Egypt row), which opened an empty table.
      entry.feedId = servedFeedId(entry) ?? entry.feedId;
      // Two providers describing one competition is exactly what the feed id is
      // for: dedupe on it first, then on name + country (the same English name in
      // two countries is two competitions).
      const key = entry.feedId
        ? `feed:${entry.feedId}`
        : `${canonicalName(entry.name.en)}|${norm(entry.country.en)}`;
      const seen = byName.get(key);
      if (!seen) byName.set(key, entry);
      else {
        // Keep the row that carries a country and a real Arabic name.
        const better = (a, b) => (b.country.en ? 1 : 0) + (b.name.ar !== b.name.en ? 1 : 0)
          - ((a.country.en ? 1 : 0) + (a.name.ar !== a.name.en ? 1 : 0));
        if (better(seen, entry) > 0) byName.set(key, entry);
      }
    }
  }
  // Cups whose source is not one of the two league providers (the domestic cups
  // from ESPN and koorayoum) are added from the registry, so every competition
  // the server serves is in one list the app can draw.
  for (const cup of CUPS) {
    if (cup.provider === 'pitchapi' || cup.provider === 'goalapi') continue;
    const key = `cup:${cup.id}`;
    if (byName.has(key)) continue;
    byName.set(key, {
      id: cup.id,
      provider: cup.provider,
      vendorId: cup.vendorId,
      name: cup.name,
      country: cup.country,
      logo: cup.logo ?? null,
      feedId: cup.id,
      type: 'cup',
      rank: rank(cup.name.ar),
    });
  }
  // One competition, one row. A cup can arrive twice - once as a vendor row and once
  // from the registry under its served id - and "كأس مصر" printed twice on the
  // competition list is the first thing a reader sees. The row that carries a served
  // feed id wins, because that is the one the app can open; then the one that already
  // reads Arabic.
  const byCompetition = new Map();
  const weight = (e) => (e.feedId ? 4 : 0) + (e.name.ar !== e.name.en ? 2 : 0) + (e.country.en ? 1 : 0);
  for (const entry of byName.values()) {
    // The Arabic name is compared as written: `norm` folds to Latin letters and would
    // empty every Arabic name, which collapsed the whole catalogue to one row per
    // country the first time this ran.
    const said = SAME_COMPETITION_AR[String(entry.name.ar ?? '').trim()] ?? String(entry.name.ar ?? '').trim();
    const key = `${said}|${norm(entry.country.en)}`;
    const seen = byCompetition.get(key);
    if (!seen) { byCompetition.set(key, entry); continue; }
    if (weight(entry) > weight(seen)) byCompetition.set(key, entry);
  }
  return Array.from(byCompetition.values()).sort(
    (a, b) => a.rank - b.rank || a.name.ar.localeCompare(b.name.ar, 'ar'),
  );
}

/** 24h cache that keeps the last good catalogue when a provider call fails. */
export function createCatalogueCache({ fetchCatalogue, now = () => Date.now() }) {
  const TTL = 24 * 3600_000;
  let state = null;
  return {
    async get({ force = false } = {}) {
      const t = now();
      if (!force && state && t - state.at < TTL) return state.value;
      try {
        const value = await fetchCatalogue();
        state = { at: t, value };
        return value;
      } catch (e) {
        if (state) return state.value; // last good list, never an empty screen
        throw e;
      }
    },
    peek: () => state?.value ?? null,
  };
}

export async function fetchPitchLeagues(apiKey, base = 'https://api.pitchapi.dev/v1') {
  const res = await fetch(`${base}/leagues`, { headers: { 'X-API-KEY': apiKey, accept: 'application/json' }, signal: vendorSignal() });
  if (!res.ok) throw new Error(`pitchapi leagues ${res.status}`);
  const body = await res.json();
  return unwrapList(body, 'leagues');
}

export const GOAL_API_BASE = 'https://api.goal-api.com/v1';
export const GOAL_COUNTRY_NAMES = ['Egypt', 'Saudi Arabia'];
// Last-resort ids, used only when /v1/countries cannot be read. GOAL has two id
// spaces: fixtures carry the upstream numeric apiId ("42", "97") while
// /v1/leagues?countryId= accepts only the cmr... entity id.
export const GOAL_FALLBACK_COUNTRY_IDS = ['cmr77dwcr00iqrx06fxxyvm9c', 'cmr77dvw100b8rx06v6kglvzi'];

let countryCache = null;

/** The entity id of a country row: a cmr-style string, never the numeric apiId. */
export function countryEntityId(row) {
  if (!row || typeof row !== 'object') return null;
  const raw = [row.id, row.countryId, row.entityId, row._id];
  return raw.find((v) => typeof v === 'string' && v.length > 8 && !/^\d+$/.test(v)) ?? null;
}

/** Resolve a country name to its entity id inside a /v1/countries payload. */
export function findCountryId(rows, name) {
  if (!Array.isArray(rows)) return null;
  const want = String(name).trim().toLowerCase();
  const nameOf = (r) => String(r?.name ?? r?.countryName ?? r?.title ?? r?.label ?? '').trim().toLowerCase();
  const hit = rows.find((r) => nameOf(r) === want) ?? rows.find((r) => nameOf(r).includes(want));
  return hit ? countryEntityId(hit) : null;
}

export function clearGoalCountryCache() { countryCache = null; }

export async function fetchGoalCountries(apiKey, base = GOAL_API_BASE) {
  const res = await fetch(`${base}/countries`, { headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' }, signal: vendorSignal() });
  if (!res.ok) throw new Error(`goal countries ${res.status}`);
  return unwrapList(await res.json(), 'countries');
}

/**
 * Country ids for the catalogue, resolved once from /v1/countries by name so a
 * hardcoded id can never silently point at nothing.
 */
export async function resolveGoalCountryIds(apiKey, names = GOAL_COUNTRY_NAMES, base = GOAL_API_BASE) {
  const key = names.join('|');
  if (countryCache && countryCache.key === key && Date.now() - countryCache.at < 24 * 60 * 60 * 1000) {
    return countryCache.ids;
  }
  const rows = await fetchGoalCountries(apiKey, base);
  const ids = names.map((n) => findCountryId(rows, n)).filter(Boolean);
  if (ids.length) countryCache = { key, ids, at: Date.now() };
  return ids;
}

export async function fetchGoalLeagues(apiKey, countryIds, base = GOAL_API_BASE) {
  let ids = Array.isArray(countryIds) && countryIds.length ? countryIds : null;
  if (!ids) {
    ids = await resolveGoalCountryIds(apiKey, GOAL_COUNTRY_NAMES, base).catch(() => []);
    if (!ids.length) ids = GOAL_FALLBACK_COUNTRY_IDS;
  }
  const out = [];
  for (const countryId of ids) {
    const res = await fetch(`${base}/leagues?countryId=${countryId}`, {
      headers: { authorization: `Bearer ${apiKey}`, accept: 'application/json' },
    });
    if (!res.ok) continue;
    const body = await res.json();
    out.push(...unwrapList(body, 'leagues'));
  }
  return out;
}
