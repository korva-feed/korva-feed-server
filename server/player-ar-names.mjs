/**
 * Arabic names for players, where Arabic football media already settled one.
 *
 * The rule is the same as the club table: a curated spelling, not a
 * transliteration. An engine writes هالند for Haaland where Arabic media write
 * هالاند, and an Arabic reader sees the mistake in one second. So this table only
 * carries names with an established spelling in Arabic football writing, and a
 * player who is not here stays Latin on purpose - that is the honest answer, not
 * a generated one.
 *
 * The player card also asks Wikidata for the Arabic Wikipedia title (see
 * player-names.mjs); this table is what answers when that lookup has nothing, and
 * what fixes the handful of names where the article title is not what the
 * sports pages write.
 *
 * Keys are the name as the source sends it, lower-cased and stripped of
 * punctuation by normPlayerName below.
 */
import { normName } from './norm.mjs';

export const AR_PLAYERS = {
  'erling haaland': 'إيرلينج هالاند',
  'mohamed salah': 'محمد صلاح',
  'harry kane': 'هاري كين',
  'kevin de bruyne': 'كيفن دي بروين',
  'phil foden': 'فيل فودين',
  'bukayo saka': 'بوكايو ساكا',
  'cole palmer': 'كول بالمر',
  'rodri': 'رودري',
  'virgil van dijk': 'فيرجيل فان دايك',
  'declan rice': 'ديكلان رايس',
  'martin odegaard': 'مارتن أوديجارد',
  'alexander isak': 'ألكسندر إيزاك',
  'mohamed kudus': 'محمد كودوس',
  'bruno fernandes': 'برونو فيرنانديز',
  'marcus rashford': 'ماركوس راشفورد',
  'ian maatsen': 'إيان ماتسين',
  'vinicius junior': 'فينيسيوس جونيور',
  'jude bellingham': 'جود بيلينجهام',
  'kylian mbappe': 'كيليان مبابي',
  'lamine yamal': 'لامين يامال',
  'pedri': 'بيدري',
  'robert lewandowski': 'روبرت ليفاندوفسكي',
  'raphinha': 'رافينيا',
  'ousmane dembele': 'عثمان ديمبيلي',
  'lautaro martinez': 'لاوتارو مارتينيز',
  'marcus thuram': 'ماركوس تورام',
  'rafael leao': 'رافاييل لياو',
  'dusan vlahovic': 'دوشان فلاهوفيتش',
  'khvicha kvaratskhelia': 'خفيتشا كفاراتسخيليا',
  'antoine griezmann': 'أنطوان جريزمان',
  'julian alvarez': 'جوليان ألفاريز',
  'manuel neuer': 'مانويل نوير',
  'jamal musiala': 'جمال موسيالا',
  'leroy sane': 'لوروي ساني',
  'florian wirtz': 'فلوريان فيرتز',
  'victor osimhen': 'فيكتور أوسيمين',
  'adama traore': 'أداما تراوري',
  'youssef en nesyri': 'يوسف النصيري',
  'achraf hakimi': 'أشرف حكيمي',
  'hakim ziyech': 'حكيم زياش',
  'riyad mahrez': 'رياض محرز',
  'sadio mane': 'ساديو ماني',
  'edouard mendy': 'إدوارد ميندي',
  'trevoh chalobah': 'تريفوه تشالوباه',
  'noni madueke': 'نوني مادويكي',
  'pedro neto': 'بيدرو نيتو',
  'joao palhinha': 'جواو بالينيا',
  'matheus cunha': 'ماتيوس كونيا',
  'morgan rogers': 'مورجان روجرز',
};

/** The key form of a player name: lower case, letters and digits only. */
export const normPlayerName = (name) => String(name ?? '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/[^a-z0-9 ]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

/**
 * The Arabic name for a player, or null.
 *
 * A trailing club suffix some sources append ("Erling Haaland (Man City)") is
 * dropped before the lookup, because it is not part of the name.
 */
export function arabicPlayerName(name) {
  const key = normPlayerName(String(name ?? '').replace(/\s*\([^)]*\)\s*$/, ''));
  if (!key) return null;
  const hit = AR_PLAYERS[key];
  if (hit) return hit;
  // A source that writes the full name where the table has the short one, or the
  // other way round: match on the surname plus the first name's initial-free
  // form only when it is unambiguous, which here means an exact key.
  return null;
}

/** Keys that normalising would change can never match; the test suite checks. */
export const badPlayerKeys = () => Object.keys(AR_PLAYERS).filter((k) => normPlayerName(k) !== k);

export { normName };
