/**
 * The clubs a player actually played for, from Wikidata.
 *
 * The portrait resolver's second witness used to be the article's prose: the
 * summary had to name the player's club, or the face was dropped. That guard is
 * right in principle - it keeps a same-named rugby player or politician out - but
 * as written it throws away real faces whenever the summary does not spell the
 * club the way our record does, which is most of the German and French lists.
 *
 * Wikidata knows the answer directly: P54 on the person is the list of teams he
 * has been a member of. One look at the person, one at his teams' names, and the
 * club either is one of his or is not.
 *
 * Wikidata rate limits hard - a handful of requests and it answers "You are making
 * too many requests" - so every call here is paced, backed off on a refusal, and
 * the answers are memoised. A caller must treat null as "could not tell", never as
 * "no", and keep its own guard when this cannot answer.
 */
const UA = { 'user-agent': 'korva-feed/1.0 (football feed; contact: info@pitchapi.dev)' };
const MIN_GAP_MS = 400;
let lastCall = 0;
let backoffUntil = 0;

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
const memo = new Map();
const WEEK = 7 * 24 * 60 * 60_000;

/** Words of a club name worth comparing: no accents, no punctuation, no short words. */
export function clubTokens(name) {
  return String(name ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/).filter((w) => w.length > 2);
}

async function api(url, fetchImpl) {
  if (Date.now() < backoffUntil) return null;
  const wait = lastCall + MIN_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall = Date.now();
  try {
    const res = await fetchImpl(url, { headers: { ...UA, accept: 'application/json' } });
    if (res.status === 429) { backoffUntil = Date.now() + 60_000; return null; }
    if (!res.ok) return null;
    const text = await res.text();
    // A refusal is served as plain text, not JSON; treating it as an empty answer
    // would read as "he never played for that club".
    if (!text.trim().startsWith('{')) { backoffUntil = Date.now() + 60_000; return null; }
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The Wikidata item for an English article title, or null. */
export async function wikidataIdFor(title, { fetchImpl = fetch } = {}) {
  const key = `qid:${String(title ?? '').toLowerCase()}`;
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < WEEK) return hit.qid;
  const body = await api(`https://en.wikipedia.org/w/api.php?action=query&titles=${encodeURIComponent(title)}&prop=pageprops&ppprop=wikibase_item&format=json&redirects=1`, fetchImpl);
  const page = Object.values(body?.query?.pages ?? {})[0];
  const qid = page?.pageprops?.wikibase_item ?? null;
  if (qid) memo.set(key, { at: Date.now(), qid });
  return qid;
}

/** The clubs on a person's Wikidata item, as names, or null when it could not tell. */
export async function clubsForPerson(qid, { fetchImpl = fetch } = {}) {
  if (!qid) return null;
  const key = `clubs:${qid}`;
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < WEEK) return hit.clubs;
  const body = await api(`https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${encodeURIComponent(qid)}&props=claims&format=json`, fetchImpl);
  const claims = body?.entities?.[qid]?.claims?.P54;
  if (!claims) return null;
  const ids = claims.map((c) => c?.mainsnak?.datavalue?.value?.id).filter(Boolean);
  if (!ids.length) return [];
  const labels = await api(`https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${ids.slice(0, 40).join('|')}&props=labels&languages=en&format=json`, fetchImpl);
  if (!labels) return null;
  const clubs = Object.values(labels?.entities ?? {}).map((e) => e?.labels?.en?.value ?? '').filter(Boolean);
  memo.set(key, { at: Date.now(), clubs });
  return clubs;
}

/**
 * Did this person play for this club?
 *
 * true only when Wikidata says so; false when it answered and the club is not on
 * the list; null when it could not answer, which the caller must not read as no.
 */
export async function playedForClub({ name, club, fetchImpl = fetch } = {}) {
  if (!name || !club) return null;
  const qid = await wikidataIdFor(String(name).trim(), { fetchImpl });
  if (!qid) return null;
  const clubs = await clubsForPerson(qid, { fetchImpl });
  if (clubs === null) return null;
  const want = clubTokens(club);
  if (!want.length) return null;
  // A word matches when it is equal, or when one is a prefix of the other and both
  // are four letters or more: Wikidata says "Inter Milan" where the app's record
  // says "FC Internazionale Milano", and that is a spelling difference, not a
  // different club. The floor keeps short fragments from matching everything.
  const same = (a, b) => a === b || (a.length >= 4 && b.length >= 4 && (a.startsWith(b) || b.startsWith(a)));
  return clubs.some((c) => {
    const have = clubTokens(c);
    return want.some((w) => have.some((h) => same(w, h)));
  });
}
