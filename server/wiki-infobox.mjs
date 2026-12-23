/**
 * A club's own facts, from the infobox on its English Wikipedia article.
 *
 * football-data carries a venue field and it is not to be trusted: Brentford's said
 * "Griffin Park", the ground they left in 2020, while the club plays at the Brentford
 * Community Stadium. Founded, ground, capacity and nicknames are read from the
 * article's infobox instead, and the ground's own Arabic name comes from that
 * article's Arabic counterpart. Anything the article does not state stays null.
 */
const UA = 'korva-feed/1.0 (football feed; contact: info@pitchapi.dev)';
const MIN_GAP_MS = 120;
let lastCall = 0;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const memo = new Map();
const WEEK = 7 * 24 * 60 * 60_000;

async function paced(fetchImpl, url) {
  const wait = lastCall + MIN_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall = Date.now();
  const res = await fetchImpl(url, { headers: { 'user-agent': UA, accept: 'application/json' } });
  if (!res.ok) return null;
  return res.json();
}

/** "17,250<sup>[1]</sup>" -> 17250; anything else -> null. */
export function parseCapacity(raw) {
  const digits = String(raw ?? '').replace(/<ref[\s\S]*?<\/ref>/gi, '').replace(/<[^>]*>/g, '').match(/[\d,]{3,}/);
  if (!digits) return null;
  const n = Number(digits[0].replace(/,/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** "10 October 1889; 137 years ago" -> 1889. */
export function parseFounded(raw) {
  const m = String(raw ?? '').match(/\b(1[6-9]\d{2}|20\d{2})\b/);
  return m ? Number(m[1]) : null;
}

/** "The Bees<ref>...</ref>" -> ["The Bees"]. */
export function parseNicknames(raw) {
  const clean = String(raw ?? '')
    .replace(/<ref[\s\S]*?<\/ref>/gi, '')
    .replace(/''+/g, '')
    // Each nickname sits on its own line in the infobox, separated by <br/>; without
    // turning those into line breaks the whole list reads as one long nickname.
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    // A nickname is often wrapped in a language template - Zamalek's reads
    // "{{lang|ar|مدرسة الفن والهندسة}} (School of Art and Engineering)" - so the
    // template's own text is kept, not thrown away with the template.
    .replace(/\{\{\s*(?:lang|nowrap|small)\s*\|[^|]*\|([^}]*)\}\}/gi, '$1')
    .replace(/\{\{[^}]*\}\}/g, '');
  // "School of Art (Dignity)" is one nickname with its gloss in brackets, not two:
  // the bracketed part is dropped before splitting so a card never reads "(Dignity)".
  return clean
    .replace(/\([^)]*\)/g, ' ')
    .split(/,\s*|\s+and\s+|\s*\/\s*|\n/)
    .map((s) => s.trim())
    .filter((s) => s && s.length < 40 && !/^[([]/.test(s));
}

/** The value of one infobox parameter, from the article's wikitext. */
export function infoboxField(wikitext, field) {
  const text = String(wikitext ?? '');
  const re = new RegExp(`\\|\\s*${field}\\s*=\\s*([^\\n]*(?:\\n(?!\\s*\\|)[^\\n]*)*)`, 'i');
  const m = text.match(re);
  if (!m) return null;
  const value = m[1].split(/\n\|\s*/)[0].trim();
  return value || null;
}

/** Plain text out of an infobox value that may carry a link or a template. */
export function plainValue(raw) {
  return String(raw ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/''+/g, '')
    .replace(/<ref[\s\S]*?<\/ref>/gi, '')
    .replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2')
    .replace(/\{\{(?:nowrap|small|lang\|[a-z-]+\|)\s*([^}]*)\}\}/gi, '$1')
    .replace(/<[^>]*>/g, '')
    .replace(/'''?/g, '')
    .trim();
}

/**
 * Read a club's infobox. `arabicName` is filled from the Arabic article's own
 * counterpart when one exists, so the ground reads in Arabic on an Arabic screen.
 */
/**
 * Clubs whose plain English name is a disambiguation page.
 *
 * "Al Ahli" is a page that lists a dozen clubs, so the infobox reader refused it and
 * the card fell back to Latin. These are article titles, checked against Wikipedia
 * (each exists and carries an Arabic counterpart), not facts: everything a card
 * shows still comes from the article itself. The country is kept beside the title so
 * the same name in another country is not silently answered with the wrong club.
 */
export const ARTICLE_TITLES = {
  'al ahli': { title: 'Al-Ahli Saudi FC', country: 'السعودية' },
  'al hilal': { title: 'Al Hilal SFC', country: 'السعودية' },
  'al nassr': { title: 'Al-Nassr FC', country: 'السعودية' },
  'al ittihad': { title: 'Al-Ittihad Club (Jeddah)', country: 'السعودية' },
  'al ettifaq': { title: 'Al-Ettifaq Club', country: 'السعودية' },
  'al fateh': { title: 'Al Fateh SC', country: 'السعودية' },
};

/** The article title to read for a club, when its plain name is a disambiguation page. */
export function articleTitleFor(name, countryAr = '') {
  const key = String(name ?? '').trim().toLowerCase();
  const hit = ARTICLE_TITLES[key];
  if (!hit) return null;
  if (!countryAr) return hit.title;
  return String(countryAr).trim() === hit.country ? hit.title : null;
}

export async function clubInfobox({ name, countryAr = '', fetchImpl = fetch } = {}) {
  const title = String(name ?? '').trim();
  if (!title) return null;
  const key = title.toLowerCase();
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < WEEK) return hit.value;
  const base = 'https://en.wikipedia.org/w/api.php';
  let value = null;
  try {
    // A club whose name is also a disambiguation page ("Al Ahli") parses to nothing:
    // the page lists clubs rather than describing one. The candidates below are the
    // spellings a club article usually carries, and a page with no founded year, no
    // ground and no capacity is refused rather than returned as an empty shell.
    let wikitext = '';
    let usedTitle = title;
    const known = articleTitleFor(title, countryAr);
    for (const candidate of [known, title, `${title} F.C.`, `${title} FC`].filter(Boolean)) {
      const body = await paced(fetchImpl, `${base}?action=parse&page=${encodeURIComponent(candidate)}&prop=wikitext&section=0&format=json&redirects=1`);
      const text = body?.parse?.wikitext?.['*'] ?? '';
      if (!text) continue;
      if (/\{\{\s*(disambig|disambiguation|hndis|geodis)/i.test(text)) continue;
      wikitext = text;
      usedTitle = candidate;
      break;
    }
    if (wikitext) {
      const groundRaw = infoboxField(wikitext, 'ground') ?? infoboxField(wikitext, 'stadium');
      // A club that splits its home games between two grounds lists both; the card
      // shows the primary one and keeps the alternative beside it.
      const groundLines = groundRaw ? plainValue(groundRaw).split('\n').map((v) => v.trim()).filter(Boolean) : [];
      const groundEn = groundLines[0] ?? null;
      const groundAlt = groundLines.slice(1).join(' / ') || null;
      const nicknameRaw = infoboxField(wikitext, 'nickname');
      let groundAr = null;
      if (groundEn) {
        const ll = await paced(fetchImpl, `${base}?action=query&titles=${encodeURIComponent(groundEn)}&prop=langlinks&lllang=ar&format=json&redirects=1`).catch(() => null);
        const page = Object.values(ll?.query?.pages ?? {})[0];
        const ar = page?.langlinks?.[0]?.['*'] ?? null;
        if (ar && /[\u0600-\u06FF]/.test(ar)) groundAr = String(ar).trim();
      }
      const founded = parseFounded(plainValue(infoboxField(wikitext, 'founded')));
      const capacity = parseCapacity(infoboxField(wikitext, 'capacity'));
      if (founded || groundEn || capacity) {
        value = {
          founded,
          ground: groundEn ? { en: groundEn, ar: groundAr ?? groundEn, ...(groundAlt ? { alt: groundAlt } : {}) } : null,
          capacity,
          nicknames: nicknameRaw ? parseNicknames(nicknameRaw) : [],
          source: `en.wikipedia.org/wiki/${usedTitle.replace(/\s+/g, '_')}`,
        };
      }
    }
  } catch {
    value = null;
  }
  memo.set(key, { at: Date.now(), value });
  return value;
}

/**
 * A club's facts from the Arabic Wikipedia article.
 *
 * Six of Egypt's twenty clubs have no English article at all, so their card showed
 * no founded year, no ground and no capacity while the rest of the league's did. The
 * Arabic article is the one that exists for those clubs; its infobox uses Arabic
 * parameter names, which is the only difference. The same rules hold: a field that
 * does not parse is left empty rather than guessed, and the source is named.
 */
export async function clubInfoboxAr({ nameAr, fetchImpl = fetch } = {}) {
  const asked = String(nameAr ?? '').trim();
  if (!asked) return null;
  const key = `ar|${asked.toLowerCase()}`;
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < WEEK) return hit.value;
  let value = null;
  try {
    const base = 'https://ar.wikipedia.org/w/api.php';
    // The article can be titled with the club's prefix and not without it ("نادي إنبي"
    // exists, "إنبي" lands on a page with no infobox), so both spellings are tried and
    // the first one that actually parses a field wins.
    const titles = /^نادي\s/.test(asked) ? [asked] : [asked, `نادي ${asked}`];
    for (const title of titles) {
      const body = await paced(fetchImpl, `${base}?action=parse&page=${encodeURIComponent(title)}&prop=wikitext&section=0&format=json&redirects=1`);
      const text = body?.parse?.wikitext?.['*'] ?? '';
      if (!text) continue;
      // A value that carries a "=" or starts with "|" is the next parameter, not a
      // value: the field was empty and the match ran past it.
      const clean = (raw) => {
        const said = raw ? plainValue(raw).split('\n')[0].trim() : '';
        if (!said || said.startsWith('|') || said.includes('=')) return null;
        return said;
      };
      const field = (...names) => {
        for (const name of names) {
          const said = clean(infoboxField(text, name));
          if (said) return said;
        }
        return null;
      };
      // The Arabic club infobox is "صندوق معلومات نادي كرة قدم": التأسيس / الأرض / السعة.
      const founded = parseFounded(field('التأسيس', 'تأسس', 'تأسيس', 'تاريخ التأسيس', 'سنة التأسيس', 'تاريخ الانشاء'));
      const groundAr = field('الأرض', 'الملعب', 'الملعب الرئيسي', 'الملعب الحالي');
      const capacity = parseCapacity(field('السعة', 'سعة الملعب', 'السعة الاستيعابية'));
      if (!founded && !groundAr && !capacity) continue;
      value = {
        founded,
        ground: groundAr ? { ar: groundAr, en: groundAr } : null,
        capacity,
        nicknames: [],
        source: `ar.wikipedia.org/wiki/${title.replace(/\s+/g, '_')}`,
      };
      break;
    }
  } catch {
    value = null;
  }
  memo.set(key, { at: Date.now(), value });
  return value;
}
