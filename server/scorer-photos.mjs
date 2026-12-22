/**
 * A face for a scorer row, from Wikipedia and Wikidata. Free, no signup, no key.
 *
 * Why this exists: neither provider we hold publishes a player photo. The
 * football-data.org scorer object carries id, name, date of birth, nationality,
 * position and shirt number and nothing else; GOAL API's top-scorers rows carry
 * a name, a club and a goals count. So the scorers card could only ever draw a
 * club crest next to a player's name.
 *
 * How a photo is matched, and why it is conservative. A wrong face is worse than
 * no face, so a row gets a photo only when all of these hold:
 *
 *  1. The Wikipedia search for "<name> footballer" returns a page whose title
 *     still contains the player's surname.
 *  2. The page summary describes a footballer ("Brazilian footballer (born
 *     1996)", "Spanish association football player").
 *  3. Wikidata's P54 (member of sports team) for that page names the club the
 *     scorer row names. This is what rejects the wrong Adrián: the page for the
 *     Málaga forward's name resolves to a different Spanish footballer, and his
 *     clubs do not include Málaga.
 *  4. The image is hosted on Wikimedia Commons (a URL under /wikipedia/commons/).
 *     Commons holds only freely licensed files, so an image that is fair-use on
 *     English Wikipedia is never picked up here.
 *
 * Anything that fails one of those is left without a photo, and the app draws
 * initials for that row.
 *
 * Credit: Commons files are almost all CC BY-SA or CC0, and CC BY-SA needs
 * attribution. Each photo therefore carries the author and the licence short name
 * from Commons' own metadata, so the app can print a credit.
 */
import { vendorSignal } from './timeout.mjs';

const UA = 'KORVA/1.0 (football app scorer photos; https://korva-app.surge.sh)';

const STOP = new Set(['fc', 'cf', 'sc', 'ac', 'afc', 'club', 'de', 'the', 'real', 'cd', 'ud', 'rc', 'rcd', 'ca', 'sv', 'vfb', 'vfl', 'fsv', 'tsg', 'bsc', 'as', 'ss', 'ssc', 'us', 'usm']);

const tokens = (s) => String(s ?? '')
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z0-9 ]+/g, ' ')
  .split(/\s+/).filter((t) => t && !STOP.has(t));

/**
 * One choke point for every Wikipedia and Wikidata read.
 *
 * These are free, unmetered-looking APIs with a real rate limit behind them, and
 * a formation view asks for eleven players at once. A burst earns a 429, and a
 * 429 is not a miss: it means every later lookup in that window would have found
 * a face and returned a silhouette instead. So calls are spaced, and a 429 puts
 * the whole source in a one-minute backoff rather than being retried into the
 * wall - the same rule the football-data gate keeps.
 */
const WIKI_MIN_INTERVAL_MS = 250;
const WIKI_BACKOFF_MS = 60_000;
let wikiLastCall = 0;
let wikiBackoffUntil = 0;
const sleepMs = (ms) => new Promise((r) => { setTimeout(r, ms); });

export function wikiBackoffSeconds() {
  return Math.max(0, Math.ceil((wikiBackoffUntil - Date.now()) / 1000));
}

async function jget(url, fetchImpl = fetch) {
  const isWiki = /wikipedia\.org|wikidata\.org/.test(String(url));
  if (isWiki) {
    if (Date.now() < wikiBackoffUntil) throw new Error(`wikipedia 429: backoff ${wikiBackoffSeconds()}s`);
    const wait = wikiLastCall + WIKI_MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleepMs(wait);
    wikiLastCall = Date.now();
  }
  const res = await fetchImpl(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: vendorSignal() });
  if (res.status === 429) {
    if (isWiki) wikiBackoffUntil = Date.now() + WIKI_BACKOFF_MS;
    throw new Error(`${isWiki ? 'wikipedia' : 'source'} 429`);
  }
  if (!res.ok) throw new Error(`${isWiki ? 'wikipedia' : 'source'} ${res.status}`);
  return res.json();
}

/** Does this club name appear among the teams Wikidata lists for the player? */
export function clubMatches(club, teams) {
  const want = tokens(club).filter((t) => t.length > 3);
  if (!want.length) return false;
  return teams.some((team) => {
    const have = tokens(team);
    return want.every((w) => have.includes(w));
  });
}

/** "…/wikipedia/commons/thumb/b/b4/Name.jpg/330px-Name.jpg?utm…" -> the file name. */
export function commonsFileName(url) {
  const m = /\/wikipedia\/commons\/(?:thumb\/[0-9a-f]\/[0-9a-f]{2}\/)?([^/]+?)(?:\/\d+px-[^/]+)?$/.exec(String(url ?? '').split('?')[0]);
  return m ? decodeURIComponent(m[1]) : null;
}

/**
 * GOAL API's own player search: the source that already supplies the Egyptian
 * and Saudi scorers lists, so its photo is the player the row is about, not a
 * lookalike from another database.
 *
 * GOAL names its scorers by initial and surname ("S. Awujoola"), so the search
 * runs on the surname and a candidate is accepted only when its club id is the
 * same club the row carries and its name ends in the same surname, with the same
 * first initial when the row has one. Exactly one candidate must survive.
 */
export async function findGoalPlayer({ name, vendorTeamId, goalKey, fetchImpl = fetch } = {}) {
  if (!goalKey || !vendorTeamId) return null;
  const parts = tokens(name);
  const surname = parts.slice(-1)[0] ?? '';
  const first = String(name).trim().split(/\s+/)[0] ?? '';
  const initial = /^[A-Za-z]\.$/.test(first) ? first[0].toLowerCase() : null;
  if (!surname) return null;
  const res = await fetchImpl(`https://api.goal-api.com/v1/players?search=${encodeURIComponent(surname)}`, {
    headers: { authorization: `Bearer ${goalKey}`, accept: 'application/json' },
    signal: vendorSignal(),
  });
  if (!res.ok) return null;
  const body = await res.json();
  const hits = (body?.data ?? []).filter((p) => {
    if (String(p?.teamId ?? '') !== String(vendorTeamId)) return false;
    const t = tokens(p?.name);
    if (t.slice(-1)[0] !== surname) return false;
    if (initial && t[0] && t[0][0] !== initial) return false;
    return true;
  });
  // Two records for the same club and surname is ambiguous; only one survives.
  if (hits.length !== 1) return null;
  return { fullName: String(hits[0].name ?? ''), image: hits[0].image ?? null, id: hits[0].id ?? null };
}

/**
 * Resolve a player to one Wikipedia entity, with the guards that keep a wrong
 * person out: the page title must carry the player's surname, the page must
 * describe a footballer, and the club the row names must appear either in
 * Wikidata's team list (P54) or in the page's opening paragraph.
 *
 * Returns { qid, title, summary } or null. Shared by the photo lookup and the
 * Arabic-name lookup so both stand on the same entity.
 */
export async function resolveWikiEntity({ name, club, fetchImpl = fetch } = {}) {
  const titles = [];
  for (const query of [`${name} footballer`, `${name} ${club} footballer`]) {
    try {
      const search = await jget(
        `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=2&format=json`,
        fetchImpl,
      );
      for (const hit of search?.query?.search ?? []) titles.push(hit?.title ?? '');
    } catch { /* a failed search is one fewer candidate */ }
  }
  const surname = tokens(name).slice(-1)[0] ?? '';
  for (const title of titles) {
    if (!title || !surname || !tokens(title).includes(surname)) continue;
    let summary;
    try {
      summary = await jget(`https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}`, fetchImpl);
    } catch { continue; }
    const description = String(summary?.description ?? '').toLowerCase();
    const qid = summary?.wikibase_item ?? '';
    if (!description.includes('football') || !qid) continue;
    const extract = String(summary?.extract ?? '');
    try {
      const claims = await jget(`https://www.wikidata.org/w/api.php?action=wbgetclaims&entity=${qid}&property=P54&format=json`, fetchImpl);
      const ids = (claims?.claims?.P54 ?? []).map((c) => c?.mainsnak?.datavalue?.value?.id).filter(Boolean);
      const ents = ids.length
        ? await jget(`https://www.wikidata.org/w/api.php?action=wbgetentities&ids=${ids.slice(0, 50).join('|')}&props=labels&languages=en&format=json`, fetchImpl)
        : null;
      const teams = Object.values(ents?.entities ?? {}).map((e) => e?.labels?.en?.value).filter(Boolean);
      // Wikidata's club list can lag a transfer; the page's own first paragraph
      // naming the club is the second witness, and either one is enough only when
      // the page is already a footballer with that surname.
      const firstClubWord = tokens(club).filter((t) => t.length > 3).slice(0, 1)[0];
      const named = firstClubWord ? tokens(extract).includes(firstClubWord) : false;
      if (clubMatches(club, teams) || named) return { qid, title, summary };
    } catch { continue; }
  }
  return null;
}

/**
 * One player's photo, or null. `cache` keeps a decision for a week, misses
 * included, so a scorers build costs nothing after the first.
 */
import { playedForClub } from './wikidata-clubs.mjs';

export async function findScorerPhoto({ name, club, vendorTeamId = null, goalKey = null, fetchImpl = fetch, cache = null } = {}) {
  const key = `${tokens(name).join(' ')}|${tokens(club).join(' ')}`;
  const hit = cache?.get(key);
  if (hit && Date.now() - hit.at < 7 * 24 * 60 * 60_000) return hit.photo;

  let photo = null;
  // Did we actually get to ask? A 429 is the source refusing to answer, not the
  // source saying this player has no portrait. The two must not be stored the
  // same way: a cached "no photo" lasts a week, so a burst of lookups at boot
  // used to poison a whole scorers list into initials until the next deploy.
  let couldNotAsk = false;
  // GOAL's own player photos are deliberately not used. Section 7 of their terms
  // says images are for identification, that they own nothing, and that
  // "displaying them in your application, website, or product may require
  // separate authorization or licensing from those rights holders" - which is a
  // permission we cannot get for each photographer. A row with no face beats a
  // face published on a maybe, so the chain starts at Commons.
  // TheSportsDB was the third source and is deliberately gone. Its terms keep
  // the free key to development and testing ("publishing an app that uses the
  // API on an app store requires a Premium or Business subscription") and bar
  // artwork whose Creative Commons status is unconfirmed from public use,
  // published websites included. A face is not worth shipping outside a source's
  // terms, so the row falls through to Commons, and to initials if that misses.
  // One call first: the article whose title is the player's own name. The search
  // API behind resolveWikiEntity is heavily rate limited - it answers 429 "You are
  // making too many requests" after a handful of lookups - and three of the four
  // calls it makes are spent finding a title we already have. The summary
  // endpoint gives the page image and the description in one request.
  if (!photo) try {
    const title = String(name ?? '').trim();
    if (title) {
      // A 429 from Wikipedia is a wait, not a verdict: the same request answers a
      // second later. Without this, a burst of rows reads as "this player has no
      // photo", which is how a list of twenty faces became a list of initials.
      const summaryUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}`;
      let summary = null;
      for (let attempt = 0; attempt < 3 && !summary; attempt += 1) {
        try {
          summary = await jget(summaryUrl, fetchImpl);
        } catch (e) {
          if (!/\b429\b/.test(String(e?.message ?? e)) || attempt === 2) throw e;
          await new Promise((r) => { setTimeout(r, 800 * (attempt + 1)); });
        }
      }
      const said = `${summary?.description ?? ''} ${summary?.extract ?? ''}`.toLowerCase();
      const isFootballer = /footballer|football|soccer/.test(said);
      // The club is the second witness: the page has to name it, or the name has
      // to be unusual enough that there is only one candidate. A same-named
      // rugby player or politician is what this guard is for.
      const clubWord = tokens(club).filter((t) => t.length > 3)[0] ?? '';
      const namesClub = clubWord ? tokens(summary?.extract ?? '').includes(clubWord) : false;
      // The prose is one witness; Wikidata's P54 is the other. The summary often
      // does not spell the club the way our record does - "Inter Milan" against
      // "FC Internazionale Milano" - and real faces were being dropped for it. A
      // club confirmed on Wikidata is accepted too; a player whose club is on
      // neither still keeps his initials.
      const confirmedByWikidata = !namesClub && club
        ? (await playedForClub({ name: title, club, fetchImpl }).catch(() => null)) === true
        : false;
      const thumb = String(summary?.thumbnail?.source ?? summary?.originalimage?.source ?? '');
      if (isFootballer && (namesClub || confirmedByWikidata || !club) && thumb.includes('/wikipedia/commons/')) {
        photo = {
          url: thumb.split('?')[0],
          file: commonsFileName(thumb),
          source: 'wikipedia',
          page: summary?.content_urls?.desktop?.page ?? null,
        };
      }
    }
  } catch { /* a rate limit here falls through to the resolver below */ couldNotAsk = true; }

  if (!photo) try {
    const entity = await resolveWikiEntity({ name, club, fetchImpl });
    const thumb = entity?.summary?.thumbnail?.source ?? '';
    // Only Commons files: they are freely licensed, where an English Wikipedia
    // local upload can be fair use and cannot be reused in an app.
    if (thumb.includes('/wikipedia/commons/')) {
      photo = {
        url: thumb.split('?')[0],
        file: commonsFileName(thumb),
        source: 'wikipedia',
        page: entity.summary?.content_urls?.desktop?.page ?? null,
      };
    }
  } catch {
    // A lookup that fails is a row without a face, never a broken scorers card.
    photo = null;
    couldNotAsk = true;
  }
  // Only a real answer is kept. A failure is asked again next time, which costs
  // one request and is the difference between a list of faces and a week of
  // initials after a rate limit.
  if (!couldNotAsk) cache?.set(key, { at: Date.now(), photo });
  return photo;
}

/**
 * The per-file credit each Commons portrait needs, in one request for the whole
 * card: who made it, where the file page is, which licence it is under and where
 * that licence is written.
 *
 * Nothing here is filled in with a default. A generic "from Wikimedia Commons"
 * line does not satisfy a CC BY-SA file, and a guessed creator is worse than a
 * missing one, so a field the source does not give stays null and the caller
 * drops the face rather than showing an image it cannot attribute.
 */
export async function fetchCredits(photos, { fetchImpl = fetch } = {}) {
  const files = [...new Set(photos.map((p) => p?.file).filter(Boolean))];
  const out = new Map();
  if (!files.length) return out;
  // Batches of eight, each with one retry. One long request for twenty files is
  // what a card of faces hung on: when that single call failed, every row lost
  // its credit and the whole list fell back to initials. A failed batch now
  // costs its own eight rows, not the card.
  const batches = [];
  for (let i = 0; i < files.length; i += 8) batches.push(files.slice(i, i + 8));
  for (const batch of batches) {
    let body = null;
    for (let attempt = 0; attempt < 2 && !body; attempt += 1) {
      try {
        const titles = batch.map((f) => `File:${f}`).join('|');
        body = await jget(
          `https://commons.wikimedia.org/w/api.php?action=query&titles=${encodeURIComponent(titles)}&prop=imageinfo&iiprop=extmetadata%7Curl&format=json`,
          fetchImpl,
        );
      } catch (e) {
        if (attempt === 1) console.warn(`[scorer-photos] credit batch of ${batch.length} failed:`, String(e?.message ?? e));
        else await new Promise((r) => { setTimeout(r, 500); });
      }
    }
    for (const page of Object.values(body?.query?.pages ?? {})) {
      const info = page?.imageinfo?.[0] ?? null;
      const meta = info?.extmetadata ?? {};
      const strip = (v) => String(v ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
      // The API answers with spaces where the file name has underscores, so both
      // spellings are stored; the caller holds the underscore form.
      const name = String(page?.title ?? '').replace(/^File:/, '');
      const credit = {
        source: 'wikimedia-commons',
        creator: strip(meta?.Artist?.value) || null,
        fileUrl: info?.descriptionurl ?? null,
        licenseName: strip(meta?.LicenseShortName?.value) || null,
        licenseUrl: strip(meta?.LicenseUrl?.value) || null,
      };
      out.set(name, credit);
      out.set(name.replace(/ /g, '_'), credit);
    }
  }
  return out;
}

/** A credit is usable only when it names a creator, a file and a licence. */
export function creditComplete(credit) {
  return Boolean(credit && credit.creator && credit.fileUrl && credit.licenseName);
}
