/**
 * The news tab: Asharq Al-Awsat's own RSS feed.
 *
 * Free, no key, Arabic, an image on every item and a link back to the
 * publisher, and its robots.txt allows the feed. The publisher's own categories
 * are used first (the sport ones), then a football keyword gate, because the
 * sport categories also carry athletics, tennis and motorsport.
 *
 * Nothing is rewritten except the image path: the feed serves a 414x217
 * rendition of a 618x412 file, and the same file at 1008x534 is served intact
 * (1920x1080 answers 403, so the rewrite stops there). The original URL is kept
 * beside it so the app can fall back.
 */
import crypto from 'node:crypto';
import { vendorSignal } from './timeout.mjs';

const FEED = 'https://aawsat.com/feed';
const SOURCE = 'الشرق الأوسط';
const SOURCE_URL = 'https://aawsat.com';
const CACHE_MS = 10 * 60_000;
/** The publisher this tab reads, named so a missing source can be said out loud. */
export const NEWS_SOURCE = { name: SOURCE, url: SOURCE_URL };

/**
 * What makes an item Egyptian.
 *
 * The feed's own categories are Saudi, Arab and world sport: it has no Egyptian one, so
 * an Egyptian reader found his own league nowhere near the top of the tab. These are the
 * clubs and competitions that put an item first, matched on the headline and summary.
 */
/**
 * Egyptian clubs and competitions that cannot be anywhere else, and the bare names
 * that are shared with Gulf clubs.
 *
 * The feed writes "الأهلي" for Al-Ahli of Jeddah as readily as for Al-Ahli of Cairo,
 * and "الاتحاد" for Al-Ittihad of Jeddah as readily as for Al-Ittihad of Alexandria.
 * Matching those alone put Saudi Super Cup coverage at the top of an Egyptian tab,
 * which is worse than an empty lead: the reader is told a Saudi story is his own.
 * So a bare shared name only counts when the item also carries an Egyptian anchor,
 * and a Gulf marker anywhere disqualifies it unless an Egyptian-only club is named.
 */
const EGYPT_ONLY = [
  'الزمالك', 'زمالك', 'بيراميدز', 'سموحة', 'الإسماعيلي', 'إسماعيلي', 'طلائع الجيش', 'البنك الأهلي',
  'مودرن سبورت', 'سيراميكا', 'إنبي', 'الاتحاد السكندري', 'غزل المحلة', 'وادي دجلة', 'المصري البورسعيدي',
  'الجونة', 'حرس الحدود', 'المقاولون العرب', 'بتروجت', 'فيوتشر', 'الداخلية', 'الدوري المصري',
  'كأس مصر', 'منتخب مصر', 'الفراعنة', 'حسام حسن', 'محمد صلاح', 'الجبلاية', 'اتحاد الكرة المصري',
];
const EGYPT_CONTEXT = ['مصر', 'مصري', 'مصريين', 'مصرية', 'القاهرة', 'الإسكندرية'];
const EGYPT_SHARED = ['الأهلي', 'الاتحاد', 'المصري'];
/** Gulf markers: a shared club name next to one of these is not the Egyptian club. */
const GULF = [
  'السعودي', 'السعودية', 'روشن', 'الهلال', 'النصر', 'جدة', 'الرياض', 'مكة', 'أبها', 'الشباب',
  'الأخضر', 'حمدالله', 'رونالدو', 'الإماراتي', 'القطري', 'الكويتي',
];

/** Whether an item is Egyptian football, on the headline, summary and category. */
export const isEgyptian = (item) => {
  const text = `${item?.headline ?? ''} ${item?.summary ?? ''} ${item?.category ?? ''}`;
  if (EGYPT_ONLY.some((w) => text.includes(w))) return true;
  if (GULF.some((w) => text.includes(w))) return false;
  return EGYPT_SHARED.some((w) => text.includes(w)) && EGYPT_CONTEXT.some((w) => text.includes(w));
};

const SPORT_CATEGORIES = new Set(['رياضة', 'رياضة عالمية', 'رياضة سعودية', 'رياضة عربية']);

/**
 * Words that make an item football. A club, a competition, a goal or a coach is
 * football on its own; "فريق" and "مباراة" are not, because they carry basketball
 * and handball just as well, so they only count alongside a football word or
 * another of their kind.
 */
const FOOTBALL_STRONG = [
  'كرة القدم', 'كرة قدم', 'دوري', 'الدوري', 'كأس', 'منتخب', 'هدف', 'أهداف', 'مرمى', 'تشكيل',
  'مدرب', 'انتقال', 'ملعب', 'ديربي', 'صعود', 'هبوط', 'الزمالك', 'الأهلي', 'الهلال', 'النصر',
  'الاتحاد', 'ريال مدريد', 'برشلونة', 'ليفربول', 'مانشستر', 'يوفنتوس', 'ميلان', 'بايرن',
  'باريس سان جيرمان', 'الدوري الإنجليزي', 'الدوري الإسباني', 'الدوري الإيطالي', 'الدوري الألماني',
  'دوري أبطال', 'فيفا', 'يويفا', 'رونالدو', 'ميسي', 'مهاجم', 'حارس', 'وسط الميدان', 'ركلة',
];
const FOOTBALL_GENERIC = ['فريق', 'فريقه', 'لاعب', 'لاعبين', 'مباراة', 'مباريات'];

/** Sports this gate must not let through, so a miss is visible rather than silent. */
const OTHER_SPORT = [
  // "سلة" alone is inside "سلسلة", so basketball is caught by its full names.
  'تنس', 'السلة', 'كرة السلة', 'دوري السلة', 'طائرة', 'ألعاب القوى', 'فورمولا', 'سباحة', 'ملاكمة', 'جولف', 'كريكت',
  'كرة اليد', 'إن بي إيه', 'NBA', 'سلتيكس', 'بلاي أوف', 'أولمبياد', 'ماراثون', 'دراجات', 'شطرنج',
  'كرة السلة', 'ريشة طائرة', 'تنس الطاولة',
];

let cache = { at: 0, items: [] };

const decode = (s) => String(s ?? '')
  .replace(/<!\[CDATA\[|\]\]>/g, '')
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#039;|&#39;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
  .replace(/<[^>]*>/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

const tagOf = (item, tag) => {
  const m = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(item);
  return m ? decode(m[1]) : '';
};

const isoDate = (raw) => {
  const t = Date.parse(raw ?? '');
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
};

/** The larger rendition of the same file, when the feed gives us one. */
export function bigImage(url) {
  const u = String(url ?? '');
  if (!u) return null;
  return u.replace('/styles/414x217/', '/styles/1008x534/');
}

export function isFootball({ category, headline, summary } = {}) {
  const text = `${headline ?? ''} ${summary ?? ''}`;
  // Another sport's own word settles it: a basketball round-up that says "فريقه"
  // is not football, however many football words its summary borrows.
  if (OTHER_SPORT.some((w) => text.includes(w))) return false;
  if (FOOTBALL_STRONG.some((w) => text.includes(w))) return true;
  return FOOTBALL_GENERIC.filter((w) => text.includes(w)).length >= 2;
}

export function parseFeed(xml) {
  const items = [...String(xml ?? '').matchAll(/<item>([\s\S]*?)<\/item>/gi)].map((m) => m[1]);
  const out = [];
  for (const raw of items) {
    const headline = tagOf(raw, 'title');
    const link = tagOf(raw, 'link');
    if (!headline || !link) continue; // the two fields an item cannot be without
    const category = tagOf(raw, 'category');
    const summary = tagOf(raw, 'description');
    const imageMatch = /https?:\/\/[^"'<> ]+\.(?:webp|jpe?g|png)/i.exec(raw);
    const image = imageMatch ? imageMatch[0] : null;
    out.push({
      id: crypto.createHash('sha1').update(link).digest('hex').slice(0, 16),
      headline,
      summary: summary || null,
      image: bigImage(image),
      image_original: image,
      source: SOURCE,
      source_url: SOURCE_URL,
      published_at: isoDate(tagOf(raw, 'pubDate')),
      link,
      category: category || null,
      lang: 'ar',
    });
  }
  return out;
}

/**
 * The football items, newest first. A failed fetch serves the last good list, and
 * a cold failure serves an empty list - never an error, because the tab must
 * draw something.
 */
export async function newsItems({ fetchImpl = fetch, now = Date.now(), force = false } = {}) {
  if (!force && cache.items.length && now - cache.at < CACHE_MS) return cache.items;
  try {
    const res = await fetchImpl(FEED, {
      headers: { accept: 'application/rss+xml, application/xml, text/xml', 'user-agent': 'KORVA/1.0 (+news)' },
      signal: vendorSignal(),
    });
    if (!res.ok) throw new Error(`aawsat ${res.status}`);
    const xml = await res.text();
    const all = parseFeed(xml);
    const items = all
      .filter((i) => SPORT_CATEGORIES.has(i.category))
      .filter(isFootball)
      // Egyptian first, newest first inside each group: the tab opens on Egyptian
      // football, and the rest of the Arab and world coverage follows it.
      .sort((a, b) => (Number(isEgyptian(b)) - Number(isEgyptian(a)))
        || (Date.parse(b.published_at ?? 0) - Date.parse(a.published_at ?? 0)))
      .slice(0, 60);
    cache = { at: now, items };
    return items;
  } catch {
    return cache.items;
  }
}
