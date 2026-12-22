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
// A name is never null in one language while it exists in the other: the app
// draws the Arabic cell first, and a null there is an empty name on screen.
const L = (ar, en) => ({ ar: ar ?? en ?? '', en: en ?? ar ?? '' });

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
      // This source names no round for a tie, so the fields are null rather
      // than a guess from the date.
      roundName: null,
      roundSort: null,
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

/**
 * The line-up and the ratings on a match page.
 *
 * Both live in server-rendered sections. The sheet reads "آرسنال (4-2-3-1)"
 * followed by eleven "1 دافيد رايا" pairs, then "البدلاء" and the bench; the
 * ratings block names the best player and then the top three of each side. The
 * pitch drawing above them is an SVG with no readable text, so the sheet is
 * read from the list, not from the picture.
 *
 * The source publishes only three ratings per side after full time, so a sheet
 * from here carries at most three badges and the rest stay blank. That is what
 * the source says, and it is better than inventing the other eight.
 */
const clean = (s) => String(s ?? '')
  .replace(/<svg[\s\S]*?<\/svg>/g, ' ')
  .replace(/<!-- -->/g, '')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ')
  .replace(/&amp;/g, '&')
  .replace(/\s+/g, ' ')
  .trim();

/** "1 دافيد رايا 6 جابرييل ..." -> [{number, name}] */
export function parsePlayerPairs(text) {
  const out = [];
  const re = /(?:^|\s)(\d{1,2})\s+([^\d]{2,40}?)(?=\s\d{1,2}\s|$)/g;
  let m;
  while ((m = re.exec(String(text ?? ''))) !== null) {
    const number = Number(m[1]);
    const name = m[2].trim().replace(/\s+/g, ' ');
    if (!name || !Number.isFinite(number)) continue;
    out.push({ number, name });
  }
  return out;
}

/** The lineup section of a match page -> two sides with starters, bench and formation. */
export function parseMatchLineups(html) {
  const h = String(html ?? '');
  const start = h.indexOf('aria-labelledby="lu-h"');
  if (start === -1) return [];
  const end = h.indexOf('</section>', start);
  const text = clean(h.slice(start, end === -1 ? start + 40000 : end));
  // Each side is introduced by its name followed by its formation in brackets.
  const marks = [...text.matchAll(/([^\s()]+(?:\s+[^\s()]+){0,4})\s*\((\d(?:-\d)+)\)/g)];
  if (marks.length < 2) return [];
  const sides = [];
  for (let i = 0; i < marks.length && sides.length < 2; i += 1) {
    const m = marks[i];
    const team = m[1].replace(/^تشكيلة\s+/, '').trim();
    const from = m.index + m[0].length;
    const to = i + 1 < marks.length ? marks[i + 1].index : text.length;
    const body = text.slice(from, to);
    const [starterPart, benchPart] = body.split('البدلاء');
    const starters = parsePlayerPairs(starterPart).slice(0, 11);
    const bench = parsePlayerPairs(benchPart ?? '');
    if (starters.length < 11) continue;
    sides.push({ team, formation: m[2], starters, bench });
  }
  return sides.map((s, i) => ({
    side: i === 0 ? 'home' : 'away',
    formation: s.formation,
    confirmed: true,
    starters: s.starters.map((p) => ({
      playerId: `ko-p-${clubKey(`${s.team}|${p.number}|${p.name}`)}`,
      number: p.number,
      name: { ar: p.name, en: p.name },
      position: '', positionId: null, role: null, x: null, y: null,
    })),
    bench: s.bench.map((p) => ({
      playerId: `ko-p-${clubKey(`${s.team}|${p.number}|${p.name}`)}`,
      number: p.number,
      name: { ar: p.name, en: p.name },
      position: '', positionId: null, role: null, x: null, y: null,
    })),
    placed: false,
  }));
}

/** "بييرو هينكابي 8.6 بين وايت 8.0" -> name/rating pairs, top three per side. */
export function parseMatchRatings(html) {
  const h = String(html ?? '');
  // The heading and its "(best: ...)" note are separate text nodes in the
  // markup, so the anchor is the heading alone and the note is read after it.
  let at = h.indexOf('تقييم اللاعبين', h.indexOf('</header>'));
  if (at === -1) at = h.indexOf('تقييم اللاعبين');
  if (at === -1) return [];
  const text = clean(h.slice(at, at + 4000));
  const pairs = [...text.matchAll(/([^\d()]{3,40}?)\s(\d{1,2}\.\d)\b/g)]
    .map((m) => ({
      name: m[1]
        .replace(/^\(?الأفضل:\s*/, '')
        .replace(/^[^\u0600-\u06FF]+/, '')
        .trim(),
      rating: Number(m[2]),
    }))
    .filter((r) => r.name && Number.isFinite(r.rating) && r.rating > 0 && r.rating <= 10);
  return pairs.slice(0, 12);
}

/**
 * One cup match from koorayoum, in the shape /api/match answers with.
 *
 * The fixture comes from the same parsed competition page the cup is listed
 * from, so its score and status agree with the list; the line-up comes from the
 * match page. The source publishes only the top three ratings per side, and a
 * badge on three of eleven is not a rating of the match, so no player carries
 * one: the card draws the Arabic names and the shirt numbers, which is what the
 * source actually knows.
 */
export async function koorayoumCupMatch(cup, matchId, { fetchImpl = fetch } = {}) {
  const prefix = `ko-${cup.id}-`;
  const hex = String(matchId).startsWith(prefix) ? String(matchId).slice(prefix.length) : null;
  if (!hex || !/^[0-9a-f]{12}$/i.test(hex)) throw new Error('not a koorayoum cup match id');
  const listHtml = await fetchPage(cup.page, { fetchImpl });
  const fixtures = parseCupPage(listHtml);
  const fixture = fixtures.find((f) => f.id === hex);
  if (!fixture) throw new Error('this fixture is not on the cup page any more');
  const part = mapCup(cup, [fixture]);
  const match = part.matches[0];
  if (!match) throw new Error('this fixture has no clubs on the source');
  let lineups = [];
  try {
    // The match page's real path carries the Arabic slug after the id; without
    // it the site answers a Next.js error page, so line-ups were never read even
    // when the page had them.
    const path = `/match/${hex}${fixture.slug ? `-${encodeURIComponent(fixture.slug)}` : ''}`;
    const html = await fetchPage(path, { fetchImpl });
    lineups = parseMatchLineups(html);
  } catch { lineups = []; }
  const hasLineups = lineups.length > 0;
  return {
    id: matchId,
    provider: 'koorayoum',
    leagueId: cup.id,
    competition: cup.name,
    season: null,
    fixture: match,
    teams: part.teams,
    detail: { events: [], stats: null, lineups: hasLineups ? lineups : null, h2h: [], ratings: [] },
    sections: {
      events: { available: false, reason: 'provider-no-timeline' },
      stats: { available: false, reason: 'provider-no-stats' },
      lineups: hasLineups ? { available: true, source: 'koorayoum' } : { available: false, reason: 'provider-no-lineups' },
      h2h: { available: false, reason: 'no-meetings' },
    },
    meta: {
      leagueId: cup.id, status: match.status, kickoff: match.kickoff,
      venue: '', referee: '', matchday: null,
    },
    notes: hasLineups
      ? ['koorayoum: Arabic names from the source; it publishes only the top three ratings, so no badges']
      : [],
    timelineSource: 'none',
    cached: false,
    updatedAt: new Date().toISOString(),
  };
}
