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
  const variants = [title, `${title} (footballer)`, ...hyphenatedVariants(title), title.replace(/\s+/g, '-'), title.replace(/-/g, ' ')];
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

/**
 * Many names at once.
 *
 * One player per request costs four asks (the exact title, then the spellings an
 * article usually uses), and a twenty-event timeline spent its whole budget on the
 * first few names. Wikipedia answers twenty titles in a single query, so the
 * timeline costs one request instead of eighty - and it is kinder to their servers,
 * which is why the same 120ms pace still applies between batches.
 *
 * Returns a Map of lower-cased name -> Arabic name (or null when there is none).
 */
/**
 * The spelling English Wikipedia uses for a Gulf name: "Mohammed Al Owais" is the
 * article "Mohammed Al-Owais", with the hyphen inside the name and not across all
 * of it. Without this variant a Saudi squad resolved none of its own players.
 */
function hyphenatedVariants(title) {
  const parts = String(title).split(/\s+/).filter(Boolean);
  const out = [];
  if (parts.length >= 3) out.push([...parts.slice(0, -2), `${parts.at(-2)}-${parts.at(-1)}`].join(' '));
  if (parts.length === 2) out.push(`${parts[0]}-${parts[1]}`);
  return out;
}

/**
 * A Wikipedia title can carry a qualifier - "أحمد الشمراني (لاعب كرة قدم مواليد 1994)"
 * - and that is the article's disambiguation, not part of the player's name. The
 * qualifier is dropped; a page that is a disambiguation list is refused.
 */
export function cleanArabicName(raw) {
  const said = String(raw ?? '').trim();
  if (!said) return null;
  if (/توضيح|disambiguation/i.test(said)) return null;
  const stripped = said.replace(/\s*[(（][^()（）]*[)）]\s*$/u, '').trim();
  return stripped || null;
}

export async function arabicNamesFromWikipedia({ names = [], fetchImpl = fetch } = {}) {
  const out = new Map();
  const want = [];
  for (const raw of names) {
    const title = String(raw ?? '').trim();
    if (!title) continue;
    const key = title.toLowerCase();
    if (out.has(key) || want.some((w) => w.toLowerCase() === key)) continue;
    const hit = memo.get(key);
    if (hit && Date.now() - hit.at < WEEK) { out.set(key, hit.ar); continue; }
    want.push(title);
  }
  if (!want.length) return out;
  const misses = [];
  for (const title of want) if (!out.has(title.toLowerCase())) misses.push(title);

  const ask = async (titles) => {
    const found = new Map();
    for (let i = 0; i < titles.length; i += 20) {
      const chunk = titles.slice(i, i + 20);
      if (Date.now() < backoffUntil) break;
      const wait = lastCall + MIN_GAP_MS - Date.now();
      if (wait > 0) await sleep(wait);
      lastCall = Date.now();
      const url = `https://en.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(chunk.join('|'))}`
        + '&prop=langlinks&lllang=ar&format=json&redirects=1';
      try {
        const res = await fetchImpl(url, { headers: { 'user-agent': UA, accept: 'application/json' } });
        if (res.status === 429) { backoffUntil = Date.now() + 60_000; break; }
        if (!res.ok) continue;
        const body = await res.json();
        // The answer is keyed by page id and titled after the redirect's target, so
        // the way back to the name that was asked for is the redirect map.
        const back = new Map();
        for (const r of body?.query?.redirects ?? []) back.set(String(r.to).toLowerCase(), String(r.from));
        for (const n of body?.query?.normalized ?? []) if (!back.has(String(n.to).toLowerCase())) back.set(String(n.to).toLowerCase(), String(n.from));
        for (const page of Object.values(body?.query?.pages ?? {})) {
          const ar = page?.langlinks?.[0]?.['*'] ?? null;
          const said = ar ? cleanArabicName(String(ar).trim()) : null;
          if (!said || !/^[\u0600-\u06FF]/.test(said)) continue;
          const title = String(page?.title ?? '');
          found.set((back.get(title.toLowerCase()) ?? title).toLowerCase(), said);
          found.set(title.toLowerCase(), said);
        }
      } catch { /* a failed batch leaves those names Latin, not wrong */ }
    }
    return found;
  };

  const first = await ask(misses);
  for (const [k, v] of first) out.set(k, v);
  const left = misses.filter((t) => !out.has(t.toLowerCase()));
  if (left.length && Date.now() >= backoffUntil) {
    // The second pass is the two spellings an English article most often uses.
    const variants = [];
    for (const t of left) {
      variants.push(`${t} (footballer)`, ...hyphenatedVariants(t), t.replace(/\s+/g, '-'), t.replace(/-/g, ' '));
    }
    const second = await ask([...new Set(variants)]);
    for (const t of left) {
      const ar = second.get(t.toLowerCase())
        ?? second.get(`${t} (footballer)`.toLowerCase())
        ?? hyphenatedVariants(t).map((v) => second.get(v.toLowerCase())).find(Boolean)
        ?? second.get(t.replace(/\s+/g, '-').toLowerCase())
        ?? second.get(t.replace(/-/g, ' ').toLowerCase())
        ?? null;
      out.set(t.toLowerCase(), ar);
    }
  }
  for (const t of want) {
    const key = t.toLowerCase();
    if (!out.has(key)) out.set(key, null);
    memo.set(key, { at: Date.now(), ar: out.get(key) });
  }
  return out;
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
    const said = cleanArabicName(String(ar).trim());
    // A title in Latin script is not an Arabic name; leave the Latin one in place.
    return said && /[\u0600-\u06FF]/.test(said) ? said : null;
  } catch {
    return null;
  }
}
