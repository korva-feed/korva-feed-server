/**
 * koorayoum.com: the Arabic source for the Egypt Cup and the Saudi King's Cup.
 *
 * Our own providers carry neither, and ESPN has no Egyptian football at all, so
 * these two come from the one Arabic site that publishes them. The page is
 * server-rendered HTML - there is no JSON and no __NEXT_DATA__ - so it is read
 * with a parser, cached, and refreshed a few times a day rather than per
 * request: a competition page is 250-800 KB.
 *
 * What it gives: each fixture card carries a machine-readable kick-off
 * (`<time dateTime="2026-12-31T15:00:00Z">`), the two clubs by their Arabic
 * names, the score when the tie has been played, and the match id in the URL
 * (12 hex characters). What it does not give: a round for every tie, so a cup
 * served from here ships flat unless the page says otherwise.
 *
 * robots.txt allows everything except /api/, /admin/, /cover-art/ and /search;
 * none of those is ever touched here.
 */
import { vendorSignal } from './timeout.mjs';

const BASE = 'https://koorayoum.com';
const CACHE_MS = 3 * 60 * 60_000;
const L = (ar, en) => ({ ar, en });

const cache = new Map();

/** The competition page's own fixtures, cached, with the raw HTML kept for the parser. */
async function fetchPage(path, { fetchImpl = fetch, force = false } = {}) {
  const hit = cache.get(path);
  if (!force && hit && Date.now() - hit.at < CACHE_MS) return hit.html;
  try {
    const res = await fetchImpl(`${BASE}${path}`, {
      headers: { accept: 'text/html', 'user-agent': 'KORVA/1.0 (+fixtures)' },
      signal: vendorSignal(),
    });
    if (!res.ok) throw new Error(`koorayoum ${res.status}`);
    const html = await res.text();
    cache.set(path, { at: Date.now(), html });
    return html;
  } catch (e) {
    if (hit) return hit.html; // a stale page beats an empty cup
    throw e;
  }
}

const strip = (s) => String(s ?? '')
  .replace(/<[^>]*>/g, ' ')
  .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'")
  .replace(/&nbsp;/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

/** A stable club id from its Arabic name: the same club keeps the same id. */
export function clubKey(name) {
  let h = 2166136261;
  const s = String(name ?? '').trim();
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

/**
 * The fixture cards on a competition page.
 *
 * Every card is an `<li>` wrapping a link to /match/<12 hex>-<home>-ضد-<away>,
 * with the kick-off in a `<time dateTime=...>` and the score in the middle
 * column when the tie has been played. The sidebar links to other competitions
 * are outside this list, which is why the parse is anchored on the list item and
 * not on the link alone.
 */
export function parseCupPage(html) {
  const out = [];
  const liRe = /<li>\s*<a[^>]*href="\/match\/([0-9a-f]{12})-([^"]+)"([\s\S]*?)<\/li>/gi;
  let m;
  while ((m = liRe.exec(String(html ?? ''))) !== null) {
    const [, hex, slug, body] = m;
    const time = /<time[^>]*dateTime="([^"]+)"/i.exec(body)?.[1] ?? null;
    const names = [...body.matchAll(/class="line-clamp-2 leading-snug"[^>]*>([^<]+)</g)].map((x) => strip(x[1]));
    if (names.length < 2) continue;
    // The middle column carries the score once the tie is played ("2 - 1").
    const score = /(\d+)\s*-\s*(\d+)/.exec(strip(body));
    out.push({
      id: hex,
      home: names[0],
      away: names[1],
      kickoff: time,
      homeScore: score ? Number(score[1]) : null,
      awayScore: score ? Number(score[2]) : null,
      slug,
    });
  }
  // One fixture can appear twice on a page (upcoming block and a results block).
  const seen = new Set();
  return out.filter((f) => (seen.has(f.id) ? false : (seen.add(f.id), true)));
}

const STATUS_HOURS = 3;

/** One cup's fixtures, in the app's dataset shape. */
export function mapCup(cup, fixtures, now = Date.now()) {
  const leagueId = cup.id;
  const teams = {};
  const matches = [];
  const details = {};
  const touch = (name) => {
    const id = `ko-${leagueId}-${clubKey(name)}`;
    if (!teams[id]) {
      teams[id] = {
        id, leagueId, name: L(name, name),
        short: String(name).replace(/\s+/g, '').slice(0, 3) || 'CLB',
        city: L('', ''), colors: ['#2A3140', '#121722'],
        stadium: L('', ''), founded: 0, coach: L('', ''),
      };
    }
    return id;
  };
  for (const f of fixtures) {
    if (!f.kickoff || !f.home || !f.away) continue;
    const t = Date.parse(f.kickoff);
    if (!Number.isFinite(t)) continue;
    const homeId = touch(f.home);
    const awayId = touch(f.away);
    const played = f.homeScore !== null && f.awayScore !== null && t < now - STATUS_HOURS * 3600_000;
    const id = `ko-${leagueId}-${f.id}`;
    matches.push({
      id, leagueId, homeId, awayId,
      kickoff: new Date(t).toISOString(),
      status: played ? 'finished' : 'upcoming',
      homeScore: played ? f.homeScore : null,
      awayScore: played ? f.awayScore : null,
      round: L('', ''),
      venue: L('', ''),
    });
    details[id] = { events: [], stats: null, lineups: null, h2h: [], ratings: [] };
  }
  matches.sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff));
  const league = {
    id: leagueId, name: cup.name, country: cup.country, short: cup.short,
    color: cup.color ?? '#121722', colorAlt: cup.colorAlt ?? '#B7FF3C',
    type: 'cup', freeFeed: true,
  };
  return { league, teams, matches, details };
}

/** One cup, in the shape /api/league and the day feed consume. */
export async function koorayoumCupBody(cup, { fetchImpl = fetch, force = false } = {}) {
  const html = await fetchPage(cup.page, { fetchImpl, force });
  const fixtures = parseCupPage(html);
  if (!fixtures.length) throw new Error('koorayoum returned no fixtures for this cup');
  const part = mapCup(cup, fixtures);
  if (!part.matches.length) throw new Error('koorayoum fixtures had no usable kick-off');
  return {
    leagues: [part.league], teams: part.teams, matches: part.matches, details: part.details,
    standings: { [part.league.id]: [] }, scorers: { [part.league.id]: [] },
    players: {}, news: [], updatedAt: new Date().toISOString(), source: 'koorayoum',
  };
}
