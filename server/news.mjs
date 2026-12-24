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
const EGYPT = [
  'الأهلي', 'الزمالك', 'بيراميدز', 'المصري', 'الإسماعيلي', 'إسماعيلي', 'سموحة', 'طلائع الجيش',
  'البنك الأهلي', 'مودرن سبورت', 'سيراميكا', 'إنبي', 'الاتحاد السكندري', 'غزل المحلة', 'وادي دجلة',
  'الدوري المصري', 'كأس مصر', 'منتخب مصر', 'الفراعنة', 'حسام حسن', 'محمد صلاح', 'صلاح محسن',
];
const isEgyptian = (item) => {
  const text = `${item?.headline ?? ''} ${item?.summary ?? ''} ${item?.category ?? ''}`;
  return EGYPT.some((w) => text.includes(w));
};

const SPORT_CATEGORIES = new Set(['رياضة', 'رياضة عالمية', 'رياضة سعودية', 'رياضة عربية']);

/** Words that make an item football and not another sport. */
const FOOTBALL = [
  'كرة القدم', 'كرة قدم', 'مباراة', 'مباريات', 'دوري', 'الدوري', 'فريق', 'فريقه', 'لاعب', 'لاعبين',
  'هدف', 'أهداف', 'مرمى', 'منتخب', 'كأس', 'تشكيل', 'مدرب', 'انتقال', 'ملعب', 'ديربي', 'صعود',
  'هبوط', 'الزمالك', 'الأهلي', 'الهلال', 'النصر', 'الاتحاد', 'ريال مدريد', 'برشلونة', 'ليفربول',
  'مانشستر', 'يوفنتوس', 'ميلان', 'بايرن', 'باريس سان جيرمان', 'الدوري الإنجليزي', 'الدوري الإسباني',
  'الدوري الإيطالي', 'الدوري الألماني', 'دوري أبطال', 'فيفا', 'يويفا', 'رونالدو', 'ميسي',
];

/** Sports this gate must not let through, so a miss is visible rather than silent. */
const OTHER_SPORT = ['تنس', 'سلة', 'طائرة', 'ألعاب القوى', 'فورمولا', 'سباحة', 'ملاكمة', 'جولف', 'كريكت', 'يد'];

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
  const hasFootball = FOOTBALL.some((w) => text.includes(w));
  if (!hasFootball) return false;
  // A tennis or motorsport piece that happens to name a football club is not
  // football; the other sport's own word is what settles it.
  const other = OTHER_SPORT.find((w) => text.includes(w));
  return !other;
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
