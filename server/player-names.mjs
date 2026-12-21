/**
 * Arabic player names, from Wikidata's Arabic Wikipedia sitelink.
 *
 * Why this and not a transliterator: an engine writes هالند for Haaland where
 * Arabic media write هالاند, and an Arabic reader sees the mistake instantly. The
 * title of the player's Arabic Wikipedia article is the spelling Arabic media
 * already use, so that is the only source we take.
 *
 * A name is accepted only when every one of these holds:
 *  1. The player resolves to exactly one English Wikipedia entity through the
 *     same guard the photo lookup uses - surname in the title, a footballer's
 *     description, and the club the row names present in Wikidata's P54 list or
 *     in the article's opening paragraph.
 *  2. That entity has an Arabic Wikipedia sitelink.
 *  3. The Arabic title is written in Arabic letters and is not a disambiguation
 *     page. A trailing parenthetical ("(لاعب كرة قدم)") is dropped, because it is
 *     Wikipedia's way of telling two people apart, not part of the name.
 *
 * Anything else is null, and the app shows the Latin name.
 */
import { resolveWikiEntity, findGoalPlayer, clubMatches } from './scorer-photos.mjs';
import { vendorSignal } from './timeout.mjs';

const UA = 'KORVA/1.0 (football app; https://korva-app.surge.sh)';

async function jget(url, fetchImpl = fetch) {
  const res = await fetchImpl(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: vendorSignal() });
  if (!res.ok) throw new Error(`wikidata ${res.status}`);
  return res.json();
}

const ARABIC = /[\u0600-\u06FF]/;

/** "محمد صلاح (لاعب كرة قدم)" -> "محمد صلاح"; a disambiguation page -> null. */
export function cleanArabicTitle(title) {
  const raw = String(title ?? '').trim();
  if (!raw || !ARABIC.test(raw)) return null;
  if (/توضيح|disambiguation/i.test(raw)) return null;
  const name = raw.replace(/\s*\([^)]*\)\s*$/, '').trim();
  // A one-word Arabic title is a first name or a place, not a player's name: the
  // Arabic Wikipedia article for a footballer carries at least two words.
  return name.split(/\s+/).length >= 2 ? name : null;
}

/** The Arabic name of one player, or null. Cached a month per player. */
export async function findArabicName({ name, club, vendorTeamId = null, goalKey = null, fetchImpl = fetch, cache = null } = {}) {
  const key = `${String(name ?? '').toLowerCase()}|${String(club ?? '').toLowerCase()}`;
  const hit = cache?.get(key);
  if (hit && Date.now() - hit.at < 30 * 24 * 60 * 60_000) return hit.ar;

  let ar = null;
  try {
    // A single-word Latin name ("Adrian", "Isaac") names more than one footballer
    // and nothing in the row tells them apart, so it never resolves. This is the
    // same rule as the one-word Arabic title below, on the other side.
    const latinTokens = String(name ?? '').trim().split(/\s+/).filter(Boolean);
    const firstLatin = latinTokens[0] ?? '';
    if (latinTokens.length < 2 && !/^[A-Za-z]\.$/.test(firstLatin)) return null;
    // GOAL names its scorers by initial and surname ("S. Awujoola"), and an
    // initial cannot be resolved to one person. Their own player search, matched
    // on club id, surname and first initial, gives the full name - and only when
    // exactly one record survives, so an ambiguous surname still ends in null.
    let lookupName = String(name ?? '');
    if (/^[A-Za-z]\./.test(lookupName.trim()) && vendorTeamId && goalKey) {
      const player = await findGoalPlayer({ name: lookupName, vendorTeamId, goalKey, fetchImpl });
      lookupName = player?.fullName ?? '';
    }
    if (!lookupName) {
      cache?.set(key, { at: Date.now(), ar: null });
      return null;
    }
    // Its own try: a Wikidata hiccup must not skip the Wikipedia route below.
    try {
      ar = await findArabicNameFromWikidata({ fullName: lookupName, club, fetchImpl });
    } catch {
      ar = null;
    }
    const entity = ar ? null : await resolveWikiEntity({ name: lookupName, club, fetchImpl });
    if (entity?.qid) {
      const body = await jget(
        `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${entity.qid}&props=sitelinks&sitefilter=arwiki&format=json`,
        fetchImpl,
      );
      const title = body?.entities?.[entity.qid]?.sitelinks?.arwiki?.title ?? '';
      ar = cleanArabicTitle(title);
    }
  } catch {
    ar = null;
  }
  cache?.set(key, { at: Date.now(), ar });
  return ar;
}

/**
 * The Arabic name from Wikidata alone, without needing an English Wikipedia
 * article. This is what reaches the Egyptian league: most of its players have a
 * Wikidata item and an Arabic article, but no English one, so the enwiki route
 * finds nothing for them.
 *
 * The link is proven, not guessed:
 *  - the entity's occupation (P106) is association football player (Q937857),
 *  - its team list (P54) names the club the scorer row names,
 *  - and exactly one candidate survives both checks. Two candidates means the
 *    name is ambiguous and the answer is null.
 */
const FOOTBALLER = 'Q937857';

export async function findArabicNameFromWikidata({ fullName, club, fetchImpl = fetch } = {}) {
  const name = String(fullName ?? '').trim();
  if (!name) return null;
  const search = await jget(
    `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(name)}&language=en&uselang=en&type=item&limit=7&format=json`,
    fetchImpl,
  );
  const ids = (search?.search ?? []).map((r) => r.id).filter(Boolean);
  if (!ids.length) return null;
  const body = await jget(
    `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${ids.join('|')}&props=claims|labels|sitelinks&sitefilter=arwiki&languages=en&format=json`,
    fetchImpl,
  );
  const entities = Object.values(body?.entities ?? {});
  const candidates = entities.filter((e) => {
    const occupations = (e?.claims?.P106 ?? []).map((c) => c?.mainsnak?.datavalue?.value?.id).filter(Boolean);
    if (!occupations.includes(FOOTBALLER)) return false;
    if (!e?.sitelinks?.arwiki?.title) return false;
    return true;
  });
  if (!candidates.length) return null;

  const teamIds = [...new Set(candidates.flatMap((e) => (e?.claims?.P54 ?? [])
    .map((c) => c?.mainsnak?.datavalue?.value?.id).filter(Boolean)))];
  if (!teamIds.length) return null;
  const labelBody = await jget(
    `https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${teamIds.slice(0, 50).join('|')}&props=labels&languages=en&format=json`,
    fetchImpl,
  );
  const teamLabels = new Map(Object.entries(labelBody?.entities ?? {}).map(([id, e]) => [id, e?.labels?.en?.value ?? '']));
  const withClub = candidates.filter((e) => {
    const teams = (e?.claims?.P54 ?? []).map((c) => c?.mainsnak?.datavalue?.value?.id).filter(Boolean);
    return clubMatches(club, teams.map((id) => teamLabels.get(id)).filter(Boolean));
  });
  if (withClub.length !== 1) return null;
  return cleanArabicTitle(withClub[0].sitelinks.arwiki.title);
}
