/**
 * Stadium names in Arabic, for the grounds we serve.
 *
 * The Details tab is an Arabic card, and an English ground name in it reads as an
 * unfinished screen - which is exactly what "El Mahalla Stadium" looked like.
 *
 * Two rules:
 *  1. A name in this table is the Arabic name the ground is actually known by,
 *     not a transliteration of the English label.
 *  2. A ground we do not know returns null for Arabic rather than the English
 *     string, so the app can drop the row instead of printing Latin text inside
 *     an Arabic card. The English name is still sent, so an English screen keeps
 *     it.
 */
import { normName } from './norm.mjs';

/** Normalised English ground name -> Arabic name. */
export const VENUE_AR = {
  // Egypt
  'cairo international stadium': 'استاد القاهرة الدولي',
  'borg el arab stadium': 'استاد برج العرب',
  'alexandria stadium': 'استاد الإسكندرية',
  'al salam stadium': 'استاد السلام',
  'el mahalla stadium': 'ملعب المحلة',
  'new suez stadium': 'استاد السويس الجديد',
  'khaled bichara stadium': 'استاد خالد بشارة',
  'gehaz el reyada stadium': 'استاد جهاز الرياضة',
  'petro sport stadium': 'استاد بتروسبورت',
  'osman ahmed osman stadium': 'استاد عثمان أحمد عثمان',
  'ismailia stadium': 'استاد الإسماعيلية',
  'suez canal stadium': 'استاد قناة السويس',
  'el gouna stadium': 'ملعب الجونة',
  'ceramica cleopatra stadium': 'ملعب سيراميكا كليوباترا',
  '30 june stadium': 'استاد 30 يونيو',
  'mokawloon stadium': 'ملعب المقاولون العرب',
  'smouha stadium': 'ملعب سموحة',
  'hassan el shazly stadium': 'استاد حسن الشاذلي',
  'harras el hodood stadium': 'ملعب حرس الحدود',
  'al assiouty sport stadium': 'ملعب الأسيوطي سبورت',
  'tanta stadium': 'ملعب طنطا',

  // Saudi Arabia
  'kingdom arena': 'المملكة أرينا',
  'al-awwal park': 'الأول بارك',
  'mrsool park': 'ملعب مرسول بارك',
  'king fahd international stadium': 'استاد الملك فهد الدولي',
  'king abdullah sports city': 'مدينة الملك عبدالله الرياضية',
  'king abdullah sports city stadium': 'مدينة الملك عبدالله الرياضية',
  'prince faisal bin fahd stadium': 'استاد الأمير فيصل بن فهد',
  'prince sultan bin abdulaziz sports city stadium': 'مدينة الأمير سلطان بن عبدالعزيز الرياضية',
  'king khalid sport city stadium': 'مدينة الملك خالد الرياضية',
  'al ettifaq club stadium': 'ملعب نادي الاتفاق',
  'shg arena': 'صالة شغ أرينا',
  'prince mohammed bin fahd stadium': 'استاد الأمير محمد بن فهد',
  'king abdulaziz stadium': 'استاد الملك عبدالعزيز',
  'al fateh club stadium': 'ملعب نادي الفتح',
  'prince abdullah al faisal stadium': 'استاد الأمير عبدالله الفيصل',
};

/** A ground as the app shows it: Arabic when we know it, English always. */
export function venueLabel(name) {
  const raw = String(name ?? '').trim();
  // An empty name is empty in both languages, never null in one of them.
  if (!raw) return { ar: '', en: '' };
  return { ar: VENUE_AR[normName(raw)] ?? null, en: raw };
}
