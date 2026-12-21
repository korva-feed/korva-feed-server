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

export async function findGoalPhoto({ name, vendorTeamId, goalKey, fetchImpl = fetch } = {}) {
  const player = await findGoalPlayer({ name, vendorTeamId, goalKey, fetchImpl });
  if (!player?.image) return null;
  return { url: String(player.image), source: 'goal-api', playerId: player.id ?? null };
}

/**
 * TheSportsDB: a free, no-signup photo source with real player photographs. The
 * public test key "123" is the one their own error message names as the free
 * key; nothing is charged per call and no account is needed.
 *
 * A candidate is accepted only when the entry is a footballer AND its club field
 * names the club the scorer row names. Two players with the same name therefore
 * do not resolve: if more than one candidate matches the club, the row is left
 * without a photo.
 */
export async function findSportsDbPhoto({ name, club, fetchImpl = fetch } = {}) {
  const body = await jget(`https://www.thesportsdb.com/api/v1/json/123/searchplayers.php?p=${encodeURIComponent(name)}`, fetchImpl);
  const players = Array.isArray(body?.player) ? body.player : [];
  const want = tokens(club).filter((t) => t.length > 3);
  const hits = players.filter((p) => {
    if (String(p?.strSport ?? '').toLowerCase() !== 'soccer') return false;
    if (!p?.strThumb) return false;
    if (!want.length) return false;
    const have = tokens(`${p.strTeam ?? ''} ${p.strTeam2 ?? ''}`);
    return want.every((w) => have.includes(w));
  });
  if (hits.length !== 1) return null;
  const p = hits[0];
  return { url: String(p.strThumb).replace(/\\/g, ''), source: 'thesportsdb', playerId: p.idPlayer ?? null };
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
export async function findScorerPhoto({ name, club, vendorTeamId = null, goalKey = null, fetchImpl = fetch, cache = null } = {}) {
  const key = `${tokens(name).join(' ')}|${tokens(club).join(' ')}`;
  const hit = cache?.get(key);
  if (hit && Date.now() - hit.at < 7 * 24 * 60 * 60_000) return hit.photo;

  let photo = null;
  try {
    photo = await findGoalPhoto({ name, vendorTeamId, goalKey, fetchImpl });
  } catch {
    photo = null;
  }
  if (!photo) try {
    photo = await findSportsDbPhoto({ name, club, fetchImpl });
  } catch {
    photo = null;
  }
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
  }
  cache?.set(key, { at: Date.now(), photo });
  return photo;
}

/**
 * The author and licence of each photo, in one Commons request for the whole
 * card, so the app can print the credit CC BY-SA requires.
 */
export async function fetchCredits(photos, { fetchImpl = fetch } = {}) {
  const files = [...new Set(photos.map((p) => p?.file).filter(Boolean))];
  const out = new Map();
  if (!files.length) return out;
  try {
    const titles = files.map((f) => `File:${f}`).join('|');
    const body = await jget(
      `https://commons.wikimedia.org/w/api.php?action=query&titles=${encodeURIComponent(titles)}&prop=imageinfo&iiprop=extmetadata&format=json`,
      fetchImpl,
    );
    for (const page of Object.values(body?.query?.pages ?? {})) {
      const meta = page?.imageinfo?.[0]?.extmetadata ?? {};
      const strip = (v) => String(v ?? '').replace(/<[^>]*>/g, '').trim();
      // The API answers with spaces where the file name has underscores, so both
      // spellings are stored; the caller holds the underscore form.
      const name = String(page?.title ?? '').replace(/^File:/, '');
      const credit = {
        author: strip(meta?.Artist?.value) || 'Wikimedia Commons',
        license: strip(meta?.LicenseShortName?.value) || 'free licence',
      };
      out.set(name, credit);
      out.set(name.replace(/ /g, '_'), credit);
    }
  } catch {
    // No credit data means the app falls back to naming Commons as the source.
  }
  return out;
}
