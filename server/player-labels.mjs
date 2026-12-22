/**
 * Arabic labels for the two opaque fields PitchAPI gives a player.
 *
 * The vendor sends `position_id` as a number with no name and `country_code` as
 * an ISO code. Both are mapped here, and nothing is invented: a position the
 * bands do not cover comes back as the group it falls in, and a country code we
 * do not know comes back as the code itself rather than a guessed country.
 */
import { positionGroup } from './pitchdetail.mjs';

const L = (ar, en) => ({ ar: ar ?? en ?? '', en: en ?? ar ?? '' });

/** The four bands the vendor's position ids fall in (see positionGroup). */
const GROUPS = {
  gk: L('حراسة المرمى', 'Goalkeeper'),
  def: L('خط الدفاع', 'Defender'),
  mid: L('خط الوسط', 'Midfielder'),
  fwd: L('الهجوم', 'Forward'),
};

/** A player's position, from the vendor's numeric id. */
export function positionLabel(positionId) {
  const group = positionGroup(positionId);
  if (!group) return null;
  return GROUPS[group] ?? null;
}

/** ISO 3166-1 alpha-2 (and the alpha-3 spellings we have seen) in Arabic. */
const COUNTRIES = {
  AR: ['الأرجنتين', 'Argentina'], AT: ['النمسا', 'Austria'], AU: ['أستراليا', 'Australia'],
  BE: ['بلجيكا', 'Belgium'], BA: ['البوسنة والهرسك', 'Bosnia and Herzegovina'], BR: ['البرازيل', 'Brazil'],
  BG: ['بلغاريا', 'Bulgaria'], CM: ['الكاميرون', 'Cameroon'], CA: ['كندا', 'Canada'],
  CL: ['تشيلي', 'Chile'], CN: ['الصين', 'China'], CO: ['كولومبيا', 'Colombia'],
  HR: ['كرواتيا', 'Croatia'], CY: ['قبرص', 'Cyprus'], CZ: ['التشيك', 'Czechia'],
  DK: ['الدنمارك', 'Denmark'], EC: ['الإكوادور', 'Ecuador'], EG: ['مصر', 'Egypt'],
  ENGLAND: ['إنجلترا', 'England'], FI: ['فنلندا', 'Finland'], FR: ['فرنسا', 'France'],
  DE: ['ألمانيا', 'Germany'], GH: ['غانا', 'Ghana'], GR: ['اليونان', 'Greece'],
  HU: ['المجر', 'Hungary'], IS: ['آيسلندا', 'Iceland'], IR: ['إيران', 'Iran'],
  IQ: ['العراق', 'Iraq'], IE: ['أيرلندا', 'Ireland'], IL: ['الكيان الصهيوني', 'Israel'],
  IT: ['إيطاليا', 'Italy'], CI: ['ساحل العاج', 'Ivory Coast'], JM: ['جامايكا', 'Jamaica'],
  JP: ['اليابان', 'Japan'], JO: ['الأردن', 'Jordan'], KR: ['كوريا الجنوبية', 'South Korea'],
  KW: ['الكويت', 'Kuwait'], LB: ['لبنان', 'Lebanon'], LY: ['ليبيا', 'Libya'],
  MA: ['المغرب', 'Morocco'], MX: ['المكسيك', 'Mexico'], ML: ['مالي', 'Mali'],
  NL: ['هولندا', 'Netherlands'], NZ: ['نيوزيلندا', 'New Zealand'], NG: ['نيجيريا', 'Nigeria'],
  NO: ['النرويج', 'Norway'], OM: ['عُمان', 'Oman'], PY: ['باراغواي', 'Paraguay'],
  PE: ['بيرو', 'Peru'], PL: ['بولندا', 'Poland'], PT: ['البرتغال', 'Portugal'],
  QA: ['قطر', 'Qatar'], RO: ['رومانيا', 'Romania'], RU: ['روسيا', 'Russia'],
  SA: ['السعودية', 'Saudi Arabia'], SN: ['السنغال', 'Senegal'], RS: ['صربيا', 'Serbia'],
  SK: ['سلوفاكيا', 'Slovakia'], SI: ['سلوفينيا', 'Slovenia'], ZA: ['جنوب أفريقيا', 'South Africa'],
  ES: ['إسبانيا', 'Spain'], SD: ['السودان', 'Sudan'], SE: ['السويد', 'Sweden'],
  CH: ['سويسرا', 'Switzerland'], SY: ['سوريا', 'Syria'], TN: ['تونس', 'Tunisia'],
  TR: ['تركيا', 'Türkiye'], UA: ['أوكرانيا', 'Ukraine'], AE: ['الإمارات', 'United Arab Emirates'],
  US: ['الولايات المتحدة', 'United States'], UY: ['أوروغواي', 'Uruguay'], UZ: ['أوزبكستان', 'Uzbekistan'],
  VE: ['فنزويلا', 'Venezuela'], WALES: ['ويلز', 'Wales'], SCOTLAND: ['اسكتلندا', 'Scotland'],
};

/** Alpha-3 and common short spellings the sources also send. */
const ALIASES = {
  ARG: 'AR', AUT: 'AT', AUS: 'AU', BEL: 'BE', BIH: 'BA', BRA: 'BR', BUL: 'BG', CMR: 'CM',
  CAN: 'CA', CHI: 'CL', CHN: 'CN', COL: 'CO', CRO: 'HR', CYP: 'CY', CZE: 'CZ', DEN: 'DK',
  ECU: 'EC', EGY: 'EG', ENG: 'ENGLAND', FIN: 'FI', FRA: 'FR', GER: 'DE', GHA: 'GH',
  GRE: 'GR', HUN: 'HU', ISL: 'IS', IRN: 'IR', IRQ: 'IQ', IRL: 'IE', ISR: 'IL', ITA: 'IT',
  CIV: 'CI', JAM: 'JM', JPN: 'JP', JOR: 'JO', KOR: 'KR', KUW: 'KW', LBN: 'LB', LBA: 'LY',
  MAR: 'MA', MEX: 'MX', MLI: 'ML', NED: 'NL', NZL: 'NZ', NGA: 'NG', NOR: 'NO', OMA: 'OM',
  PAR: 'PY', PER: 'PE', POL: 'PL', POR: 'PT', QAT: 'QA', ROU: 'RO', RUS: 'RU', KSA: 'SA',
  SEN: 'SN', SRB: 'RS', SVK: 'SK', SVN: 'SI', RSA: 'ZA', ESP: 'ES', SUD: 'SD', SWE: 'SE',
  SUI: 'CH', SYR: 'SY', TUN: 'TN', TUR: 'TR', UKR: 'UA', UAE: 'AE', USA: 'US', URU: 'UY',
  UZB: 'UZ', VEN: 'VE', WAL: 'WALES', SCO: 'SCOTLAND',
};

/** A nationality label from the vendor's country code, or null. */
export function nationalityLabel(code) {
  const key = String(code ?? '').trim().toUpperCase();
  if (!key) return null;
  const hit = COUNTRIES[key] ?? COUNTRIES[ALIASES[key]];
  return hit ? L(hit[0], hit[1]) : null;
}

/** football-data sends the position as English text; this is its Arabic. */
const POSITIONS = {
  'goalkeeper': ['حراسة المرمى', 'Goalkeeper'],
  'defence': ['خط الدفاع', 'Defence'],
  'defense': ['خط الدفاع', 'Defence'],
  'centre-back': ['قلب الدفاع', 'Centre-back'],
  'center-back': ['قلب الدفاع', 'Centre-back'],
  'left-back': ['ظهير أيسر', 'Left-back'],
  'right-back': ['ظهير أيمن', 'Right-back'],
  'midfield': ['خط الوسط', 'Midfield'],
  'central midfield': ['وسط الملعب', 'Central midfield'],
  'defensive midfield': ['وسط مدافع', 'Defensive midfield'],
  'attacking midfield': ['وسط مهاجم', 'Attacking midfield'],
  'offence': ['الهجوم', 'Offence'],
  'offense': ['الهجوم', 'Offence'],
  'centre-forward': ['مهاجم صريح', 'Centre-forward'],
  'center-forward': ['مهاجم صريح', 'Centre-forward'],
  'left winger': ['جناح أيسر', 'Left winger'],
  'right winger': ['جناح أيمن', 'Right winger'],
  'forward': ['مهاجم', 'Forward'],
};

/** A position from the source's own English text, or null when unknown. */
export function positionFromText(text) {
  const key = String(text ?? '').trim().toLowerCase();
  if (!key) return null;
  const hit = POSITIONS[key];
  return hit ? L(hit[0], hit[1]) : null;
}

/** A nationality from the source's English country name, or null. */
export function nationalityFromName(name) {
  const key = String(name ?? '').trim().toLowerCase();
  if (!key) return null;
  for (const [, [ar, en]] of Object.entries(COUNTRIES)) {
    if (String(en).toLowerCase() === key) return L(ar, en);
  }
  return null;
}
