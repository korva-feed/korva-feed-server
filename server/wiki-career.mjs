/**
 * A player's career, club by club, from Wikipedia.
 *
 * Why Wikipedia: it is the one source that publishes this and whose licence covers
 * serving it inside an app. Its text is CC BY-SA 4.0, so a page that shows the career
 * credits the article and its licence; the facts themselves are free. The sites that
 * publish transfer fees most completely (Transfermarkt, BeSoccer, worldfootball) forbid
 * automated use in their terms, so they are not read here at all.
 *
 * What it gives: the senior-career table in the article's infobox - years and clubs,
 * with loans marked - which is the career-by-club a player page needs. What it gives
 * rarely: fees. A fee is taken only when a sentence in the article states one, and it
 * is attached only when that sentence also names the club and the year the move
 * happened. A fee that cannot be tied to one move is not shown: an empty field is
 * honest, a misplaced number is not.
 *
 * The rule that keeps this safe is the identity gate. A name alone finds the wrong
 * man - "Zizo" is also a different Ahmed, "حسام حسن" is also the 1966-born coach, and
 * one Egyptian top scorer's name belongs to an actor. So an article is used only when
 * its own career table ends at the club we already hold for that player. If it does
 * not, the career is withheld and the page says we hold no record; it never shows a
 * career that contradicts the club on the same screen.
 */

const UA = 'KORVAFeed/1.0 (+https://korva-feed-server.onrender.com; football app) node-fetch';
const WEEK = 7 * 24 * 60 * 60_000;
const MIN_GAP_MS = 250;
const memo = new Map();
let lastCall = 0;
let backoffUntil = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One polite request to a Wikimedia API, throttled and backed off on refusal. */
async function wikiJson(host, params, fetchImpl = fetch) {
  if (Date.now() < backoffUntil) return null;
  const wait = lastCall + MIN_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall = Date.now();
  const url = `https://${host}/w/api.php?${new URLSearchParams({ ...params, format: 'json', formatversion: '2' })}`;
  try {
    // A request that hangs must fail, not sit: the fill runs behind a request, and a
    // promise that never settles leaves the page saying "loading" forever.
    const res = await fetchImpl(url, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(6000) : undefined,
    });
    if (!res.ok) {
      // A refusal is not retried in a loop: the caller gets nothing and the next
      // player is asked later, not now.
      if (res.status === 429 || res.status === 403) backoffUntil = Date.now() + 10 * 60_000;
      return null;
    }
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Remove reference markup, self-closing tags first.
 *
 * Order matters: `<ref name="x"/>` matches the opening-tag pattern, and a paired-tag
 * sweep run first would then swallow everything up to the next `</ref>` - which is how
 * a stated transfer fee disappeared along with the reference that followed it.
 */
function stripRefs(text) {
  return String(text ?? '')
    .replace(/<ref[^>]*\/>/g, ' ')
    .replace(/<ref[^>]*>[\s\S]*?<\/ref>/g, ' ');
}

/**
 * The two names a club link carries: "[[ENPPI Club|ENPPI]]" is the club's own title
 * and the short form the article draws. The title is what identity is matched on -
 * the short form is a nickname that several clubs share - and the short form is what
 * a row can show when no Arabic name is resolved.
 */
function cleanLink(value) {
  let s = stripRefs(String(value ?? ''));
  s = s.replace(/\{\{[^{}]*\}\}/g, ' ');
  const m = s.match(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/);
  const title = m ? m[1] : s;
  const display = m ? (m[2] || m[1]) : s;
  const tidy = (t) => String(t).replace(/[''"]/g, '').replace(/\s+/g, ' ').trim();
  return { title: tidy(title), display: tidy(display) };
}

/** A loan is written with an arrow in the infobox: "→ [[Smouha SC". */
function isLoan(value) {
  return /→|->|^\s*loan\b/i.test(String(value ?? ''));
}

/**
 * The senior-career rows of an article's infobox.
 *
 * English Wikipedia football bios carry years1/clubs1 ... yearsN/clubsN. Youth rows
 * (youthyears/youthclubs) are a different table and are not a career at senior level,
 * so they are left out.
 */
export function parseCareer(wikitext) {
  const text = String(wikitext ?? '');
  const out = [];
  for (let i = 1; i <= 40; i += 1) {
    const years = text.match(new RegExp(`\\|\\s*years${i}\\s*=\\s*([^\\n|]{0,40})`));
    const clubs = text.match(new RegExp(`\\|\\s*clubs${i}\\s*=\\s*([^\\n]{0,120})`));
    if (!years && !clubs) {
      if (i > 8) break;
      continue;
    }
    const club = cleanLink(clubs?.[1]);
    if (!club.title) continue;
    const span = String(years?.[1] ?? '').replace(/[–—]/g, '-').trim();
    const [from, to] = span.split('-').map((p) => p.trim()).filter(Boolean);
    out.push({
      club: { en: club.title, display: club.display, ar: null },
      from: from || null,
      // "2024-" has no end: that is the club he is at now, and an empty `to` is how
      // that is written here rather than an invented year.
      to: to || null,
      loan: isLoan(clubs?.[1]),
    });
  }
  return out;
}

// "300 million Moroccan dirham" and "$9 million" are the same kind of statement: an
// amount, a multiplier, and a currency that may carry an adjective in front of it.
const MONEY = /(?:€|£|\$|EUR|GBP|USD)\s?([\d.,]+)\s*(million|m|bn|billion|thousand|k)?|([\d.,]+)\s*(million|m|bn|billion)\s*(?:[A-Za-z]+\s+){0,2}(?:euro|euros|pounds|dollars|dirham|dirhams|جنيه|يورو|دولار)/gi;

/** The first money amount in a sentence, in the shape the sentence wrote it. */
export function moneyIn(sentence) {
  // Articles write "&nbsp;" between the number and the unit, which would otherwise
  // split "$9&nbsp;million" into a nine-dollar fee.
  const text = String(sentence ?? '').replace(/&nbsp;|&#160;/g, ' ');
  MONEY.lastIndex = 0;
  const m = MONEY.exec(text);
  if (!m) return null;
  const amount = m[1] ?? m[3];
  const unit = (m[2] ?? m[4] ?? '').toLowerCase();
  const currency = /€|euro|يورو|EUR/i.test(m[0]) ? 'EUR'
    : /£|pound|GBP/i.test(m[0]) ? 'GBP'
      : /\$|dollar|USD/i.test(m[0]) ? 'USD'
        : /dirham/i.test(m[0]) ? 'MAD'
          : /جنيه/.test(m[0]) ? 'EGP' : null;
  if (!amount || !currency) return null;
  const n = Number(String(amount).replace(/,/g, ''));
  if (!Number.isFinite(n) || n <= 0) return null;
  const multiplier = unit.startsWith('bn') || unit.startsWith('billion') ? 1_000_000_000
    : unit.startsWith('million') || unit === 'm' ? 1_000_000
      : unit.startsWith('thousand') || unit === 'k' ? 1_000 : 1;
  return { amount: Math.round(n * multiplier), currency, text: m[0].trim() };
}

/**
 * Fees the article states in prose, each tied to the club and year it was paid for.
 *
 * The sentence has to name the club and the year of the move; a sentence that says
 * "a fee of €9m" without saying which move it belongs to is dropped rather than
 * attached to the nearest row.
 */
export function parseFees(wikitext, entries) {
  const text = String(wikitext ?? '');
  const sentences = stripRefs(text)
    .split(/(?<=[.!?])\s+/)
    .map((s) => s
      .replace(/\{\{[^{}]*\}\}/g, ' ')
      // "300 million [[Moroccan dirham]]" is 300 million dirham: the link is markup,
      // and leaving it in breaks the amount away from its currency.
      .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, a, b) => b || a)
      .replace(/\s+/g, ' '));
  const found = [];
  for (const sentence of sentences) {
    if (!/(fee|transfer|signed|joined|moved|انتقل|صفقة|مقابل)/i.test(sentence)) continue;
    const money = moneyIn(sentence);
    if (!money) continue;
    const yearMatch = sentence.match(/\b(19|20)\d{2}\b/);
    if (!yearMatch) continue;
    const year = yearMatch[0];
    // Which career row does this sentence name? The club's own words, and the row
    // whose years contain that year.
    const row = entries.find((e) => {
      if (!e.club?.en) return false;
      const clubWords = String(e.club.en).toLowerCase().replace(/\b(fc|sc|club|cf|s\.k\.|f\.c\.)\b/g, ' ').trim();
      const firstWord = clubWords.split(/\s+/)[0];
      if (!firstWord || firstWord.length < 4) return false;
      if (!sentence.toLowerCase().includes(firstWord)) return false;
      const from = Number(e.from) || 0;
      const to = Number(e.to) || 9999;
      return Number(year) >= from - 1 && Number(year) <= to + 1;
    });
    if (!row) continue;
    found.push({ entry: row, fee: money, year, sentence: sentence.slice(0, 300) });
  }
  return found;
}

/** The article title we should read for this player, or null. */
async function resolveArticle(enName, fetchImpl) {
  const name = String(enName ?? '').trim();
  if (!name) return null;
  const variants = [name, `${name} (footballer)`];
  for (const candidate of variants) {
    const data = await wikiJson('en.wikipedia.org', {
      action: 'query', prop: 'revisions', rvprop: 'ids|content', rvslots: 'main', titles: candidate,
    }, fetchImpl);
    const page = data?.query?.pages?.[0];
    if (page && !page.missing) {
      const rev = page.revisions?.[0];
      const content = rev?.slots?.main?.content ?? rev?.slots?.main?.['*'];
      if (content && /\|\s*clubs1\s*=/.test(content)) {
        return { title: page.title, revision: rev?.revid ?? null, wikitext: content };
      }
    }
  }
  // A name that is not a title: search, and take the first hit that is a footballer
  // with a career table. Two hits are enough - the club gate rejects the wrong man.
  const search = await wikiJson('en.wikipedia.org', {
    action: 'query', list: 'search', srsearch: `${name} footballer`, srlimit: '2',
  }, fetchImpl);
  for (const hit of search?.query?.search ?? []) {
    const data = await wikiJson('en.wikipedia.org', {
      action: 'query', prop: 'revisions', rvprop: 'ids|content', rvslots: 'main', titles: hit.title,
    }, fetchImpl);
    const page = data?.query?.pages?.[0];
    const rev = page?.revisions?.[0];
    const content = rev?.slots?.main?.content ?? rev?.slots?.main?.['*'];
    if (content && /\|\s*clubs1\s*=/.test(content)) {
      return { title: page.title, revision: rev?.revid ?? null, wikitext: content };
    }
  }
  return null;
}

const bare = (s) => String(s ?? '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase()
  .replace(/\b(fc|sc|club|cf|afc|s\.k\.|f\.c\.|sporting|association)\b/g, ' ')
  .replace(/[^a-z0-9\u0600-\u06FF ]+/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

/**
 * Does this career table end where our own record says the player is?
 *
 * Only the last non-loan row counts, and only an open-ended one ("2024-"): a table
 * that stops two clubs ago is a stale table, and a stale table would print a career
 * whose last line contradicts the club on the same screen.
 */
export function endsAtClub(entries, currentClubEn) {
  const ours = bare(currentClubEn);
  if (!ours) return false;
  const rows = (entries ?? []).filter((e) => e && e.club?.en && !e.loan);
  if (!rows.length) return false;
  const last = rows[rows.length - 1];
  if (last.to) return false;
  const theirs = bare(last.club.en);
  if (!theirs) return false;
  return theirs === ours || theirs.includes(ours) || ours.includes(theirs);
}

/**
 * The career payload for one player, or a note saying why there is none.
 *
 * `clubArabic` resolves an English club name to the Arabic the rest of the app uses;
 * it is passed in so this module never owns a second copy of the club-name table.
 */
export async function careerFor({ enName, currentClubEn, clubArabic, fetchImpl = fetch, now = Date.now() }) {
  const key = `${bare(enName)}|${bare(currentClubEn)}`;
  const hit = memo.get(key);
  if (hit && now - hit.at < WEEK) return hit.value;
  const article = await resolveArticle(enName, fetchImpl);
  if (!article) {
    const value = { career: null, reason: 'no-article' };
    memo.set(key, { at: now, value });
    return value;
  }
  const entries = parseCareer(article.wikitext);
  if (!endsAtClub(entries, currentClubEn)) {
    // The article is someone else, or it is out of date. Either way the club on the
    // screen would be contradicted by the last line of the career, so it is withheld.
    const value = { career: null, reason: 'unconfirmed-club', article: article.title };
    memo.set(key, { at: now, value });
    return value;
  }
  for (const entry of entries) {
    if (!entry.club.ar) {
      // The club's own title first, then the short form the article draws: "ENPPI
      // Club" and "ENPPI" name the same club and both reach the same Arabic.
      entry.club.ar = await clubArabic(entry.club.en).catch(() => null)
        ?? await clubArabic(entry.club.display).catch(() => null);
    }
  }
  const fees = parseFees(article.wikitext, entries);
  const transfers = [];
  for (let i = 1; i < entries.length; i += 1) {
    const to = entries[i];
    const from = entries[i - 1];
    const feeHit = fees.find((f) => f.entry === to);
    transfers.push({
      from: { en: from.club.en, display: from.club.display, ar: from.club.ar },
      to: { en: to.club.en, display: to.club.display, ar: to.club.ar },
      year: to.from ?? feeHit?.year ?? null,
      loan: Boolean(to.loan),
      // Only a stated fee, with the sentence that stated it. Otherwise null, which the
      // page draws as an empty field rather than an estimate.
      fee: feeHit ? { ...feeHit.fee, stated: feeHit.sentence } : null,
    });
  }
  const value = {
    career: {
      entries,
      transfers,
      source: {
        title: article.title,
        url: `https://en.wikipedia.org/wiki/${encodeURIComponent(article.title.replace(/ /g, '_'))}`,
        revision: article.revision,
        licence: 'CC BY-SA 4.0',
        licenceUrl: 'https://creativecommons.org/licenses/by-sa/4.0/',
        retrievedAt: new Date(now).toISOString(),
      },
    },
    reason: null,
  };
  memo.set(key, { at: now, value });
  return value;
}

/** What the page says when there is no career to show, in the app's own voice. */
export function careerNote(reason) {
  if (reason === 'no-article') {
    return {
      ar: 'مفيش عندنا سجل مسيرة للاعب ده لحد دلوقتي',
      en: 'We hold no career record for this player yet',
    };
  }
  if (reason === 'unconfirmed-club') {
    return {
      ar: 'مفيش عندنا سجل مسيرة متأكدين منه للاعب ده لحد دلوقتي',
      en: 'We have no confirmed career record for this player yet',
    };
  }
  return {
    ar: 'سجل المسيرة بيتحمّل دلوقتي، افتح الصفحة تاني بعد شوية',
    en: 'The career record is loading, open the page again in a moment',
  };
}

/** Test seam: forget the in-process memo. */
export function forgetCareer() {
  memo.clear();
}
