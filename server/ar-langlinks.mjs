/**
 * A player's Arabic name, taken from the Arabic Wikipedia's own title.
 *
 * Not a transliteration and not a guess: the English article is asked for its
 * Arabic counterpart, and the Arabic title is the name. A player with no Arabic
 * article keeps the Latin name, which is the honest answer - the app draws the
 * Latin name rather than an invented Arabic one.
 *
 * The lookups are paced against the same Wikipedia budget the portraits use, and
 * the answers are cached by the caller so a screen costs one lookup per player
 * for a week, not one per render.
 */
const UA = 'korva-feed/1.0 (football feed; contact: info@pitchapi.dev)';
const MIN_GAP_MS = 120;
let lastCall = 0;
let backoffUntil = 0;

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** Answers kept for a week, misses included, so a list costs one lookup each. */
const memo = new Map();
const WEEK = 7 * 24 * 60 * 60_000;

export async function arabicNameFromWikipedia({ name, fetchImpl = fetch } = {}) {
  const title = String(name ?? '').trim();
  if (!title) return null;
  const key = title.toLowerCase();
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < WEEK) return hit.ar;
  if (Date.now() < backoffUntil) return null;
  const wait = lastCall + MIN_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall = Date.now();
  // The exact title first, then the two spellings an English article most often
  // uses for a player whose plain name is not an article: the disambiguated form
  // and the hyphenated form. Three asks at most, then the Latin name stands.
  const variants = [title, `${title} (footballer)`, title.replace(/\s+/g, '-'), title.replace(/-/g, ' ')];
  for (const candidate of [...new Set(variants)]) {
    const ar = await langlinkFor(candidate, fetchImpl);
    if (ar) {
      memo.set(key, { at: Date.now(), ar });
      return ar;
    }
    if (Date.now() < backoffUntil) break;
  }
  memo.set(key, { at: Date.now(), ar: null });
  return null;
}

async function langlinkFor(title, fetchImpl) {
  if (Date.now() < backoffUntil) return null;
  const wait = lastCall + MIN_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall = Date.now();
  const url = `https://en.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(title)}&prop=langlinks&lllang=ar&format=json&redirects=1`;
  try {
    const res = await fetchImpl(url, { headers: { 'user-agent': UA, accept: 'application/json' } });
    if (res.status === 429) { backoffUntil = Date.now() + 60_000; return null; }
    if (!res.ok) return null;
    const body = await res.json();
    const page = Object.values(body?.query?.pages ?? {})[0];
    const ar = page?.langlinks?.[0]?.['*'] ?? null;
    if (!ar) return null;
    const said = String(ar).trim();
    // A title in Latin script is not an Arabic name; leave the Latin one in place.
    return /[\u0600-\u06FF]/.test(said) ? said : null;
  } catch {
    return null;
  }
}
