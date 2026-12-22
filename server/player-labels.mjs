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
  IQ: ['العراق', 'Iraq'], IE: ['أيرلندا', 'Ireland'], IL: ['إسرائيل', 'Israel'],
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

/** A nationality label from the vendor's country code, or null. */
export function nationalityLabel(code) {
  const key = String(code ?? '').trim().toUpperCase();
  if (!key) return null;
  const hit = COUNTRIES[key];
  return hit ? L(hit[0], hit[1]) : null;
}
