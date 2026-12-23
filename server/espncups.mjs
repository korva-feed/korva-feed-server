/**
 * The domestic cups ESPN publishes, as competitions our app can open.
 *
 * Our own two providers serve no domestic cup: football-data's free tier has
 * the big five and the Champions League, and PitchAPI and GOAL cover the
 * Egyptian and Saudi leagues. ESPN's site API carries the FA Cup, the Copa del
 * Rey, the Coppa Italia and the Coupe de France with their fixtures and their
 * line-ups, no key and no signup, so they are served from here.
 *
 * What it is not: a documented, licensed API. It can change shape or vanish,
 * and it carries no licence to redistribute. So it is used the way the day
 * feed's ESPN timeline already is - read, cached, and dropped honestly when it
 * fails, never patched over with invented data. A cup whose source cannot be
 * read answers with an error and the app shows nothing, rather than an empty
 * shell that reads as "no matches".
 *
 * Shapes, measured live (see the cup spec):
 *   GET site.api.espn.com/apis/site/v2/sports/soccer/{slug}/scoreboard?dates=YYYY&limit=1000
 *     -> events[] { id, date, name, season.slug (THE ROUND), competitions[0] {
 *          status.type.state, competitors[] { homeAway, score, team {id, displayName, logo} },
 *          venue } }
 *     limit=1000 is required: the default is 100 and it is silent.
 *     dates= takes ONE calendar year, so a season crossing New Year is merged.
 *   GET .../summary?event={id}
 *     -> rosters[] { homeAway, team.displayName, formation,
 *                    roster[] { starter, jersey, position {abbreviation}, athlete {displayName} } }
 */

import { vendorSignal } from './timeout.mjs';
import { AR_CLUBS } from './club-names.mjs';
import { normName } from './norm.mjs';
import { roundLabel } from './cups.mjs';
import { roundFields } from './rounds.mjs';
import { venueLabel } from './venues.mjs';
import { mapKeyEvents } from './espn.mjs';

export const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports/soccer';
/** One page of a cup: ESPN's default is 100 and it does not say so. */
const PAGE = 1000;
/** A cup's fixtures change at most a few times a day; one read an hour is plenty. */
const CACHE_MS = 60 * 60_000;

// A name is never null in one language while it exists in the other: the app
// draws the Arabic cell first, and a null there is an empty name on screen.
const L = (ar, en) => ({ ar: ar ?? en ?? '', en: en ?? ar ?? '' });

const cache = new Map();

/** One calendar year of a cup's fixtures, cached, and an empty list on failure. */
async function fetchYear(slug, year, { fetchImpl = fetch, force = false } = {}) {
  const key = `${slug}|${year}`;
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < CACHE_MS) return hit.value;
  const url = `${ESPN_BASE}/${slug}/scoreboard?dates=${year}&limit=${PAGE}`;
  try {
    const res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: vendorSignal() });
    if (!res.ok) throw new Error(`espn ${res.status}`);
    const body = await res.json();
    const events = Array.isArray(body?.events) ? body.events : [];
    cache.set(key, { at: Date.now(), value: events });
    return events;
  } catch (e) {
    // A stale read beats no read: the fixtures of a cup do not change by the
    // minute, and a blip should not empty a screen that worked.
    if (hit) return hit.value;
    throw e;
  }
}

/** "2026-11-06T19:45Z" -> the season year ESPN files it under. */
function seasonYearOf(event) {
  const raw = event?.season?.year;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Every fixture of one cup, for the season it is playing now.
 *
 * A cup's season crosses New Year, so two calendar years are merged. ESPN does
 * not season-filter the answer for us, and a calendar year can hold the tail of
 * one season and the start of the next, so the season with the newest year
 * wins: that is the one being played.
 */
export async function fetchCupEvents(slug, { fetchImpl = fetch, force = false, now = Date.now() } = {}) {
  const year = new Date(now).getUTCFullYear();
  const years = [year, year + 1];
  const lists = await Promise.all(years.map((y) => fetchYear(slug, y, { fetchImpl, force })));
  const all = lists.flat();
  const byId = new Map();
  for (const e of all) if (e?.id && !byId.has(String(e.id))) byId.set(String(e.id), e);
  const events = [...byId.values()];
  const years_seen = [...new Set(events.map(seasonYearOf).filter((y) => y !== null))];
  if (!years_seen.length) return events;
  const newest = Math.max(...years_seen);
  return events.filter((e) => seasonYearOf(e) === newest);
}

const STATE = { pre: 'upcoming', in: 'live', post: 'finished' };

function sideOf(event) {
  const comps = event?.competitions?.[0]?.competitors ?? [];
  return {
    home: comps.find((c) => c?.homeAway === 'home') ?? null,
    away: comps.find((c) => c?.homeAway === 'away') ?? null,
  };
}

/**
 * A cup's fixtures -> the app's dataset shape.
 *
 * The round comes from the provider's own `season.slug` ("round-of-16",
 * "quarterfinals"), which is the field a cup is grouped by. Nothing is invented:
 * a fixture with no round is left without one and the app gives it its own
 * heading.
 */
export function mapCupEvents(cup, events) {
  const leagueId = cup.id;
  const teams = {};
  const matches = [];
  const details = {};

  /**
   * A competitor that is not a club yet.
   *
   * ESPN fills an undecided tie with records literally named "TBD Home" and
   * "TBD Away". Serving those as clubs put a fake team name on the screen, so a
   * placeholder becomes one shared record the app can print as "لم يُحدَّد بعد".
   * The fixture itself is kept: it is a real tie, only its clubs are unknown.
   */
  const PLACEHOLDER = /^(tbd|tba|tbc)\b|^tbd (home|away)$|^winner\b|^loser\b/i;
  const placeholder = () => {
    const id = `es-${leagueId}-tbd`;
    if (!teams[id]) {
      teams[id] = {
        id, leagueId, tbd: true,
        name: L('لم يُحدَّد بعد', 'TBD'),
        short: 'TBD', city: L('', ''), colors: ['#2A3140', '#121722'],
        stadium: L('', ''), founded: 0, coach: L('', ''),
      };
    }
    return id;
  };

  const touch = (competitor) => {
    const team = competitor?.team ?? {};
    const vendorId = String(team.id ?? '');
    const rawName = String(team.displayName ?? team.name ?? '').trim();
    if (!vendorId || !rawName || PLACEHOLDER.test(rawName)) return placeholder();
    const id = `es-${leagueId}-${vendorId}`;
    if (!teams[id]) {
      const name = rawName;
      teams[id] = {
        id, leagueId,
        name: L(AR_CLUBS[normName(name)] ?? name, name),
        short: String(team.abbreviation ?? team.shortDisplayName ?? name).replace(/[^A-Za-z]/g, '').slice(0, 3).toUpperCase() || 'CLB',
        city: L('', ''),
        colors: ['#2A3140', '#121722'],
        stadium: L('', ''),
        founded: 0, coach: L('', ''),
        ...(team.logo ? { crestUrl: String(team.logo) } : {}),
      };
    }
    return id;
  };

  for (const event of events) {
    const { home, away } = sideOf(event);
    if (!home || !away) continue;
    const homeId = touch(home);
    const awayId = touch(away);
    if (!homeId || !awayId) continue;
    const comp = event?.competitions?.[0] ?? {};
    const status = STATE[comp?.status?.type?.state] ?? 'upcoming';
    const score = (c) => {
      const n = Number(c?.score);
      return Number.isFinite(n) ? n : null;
    };
    const kickoff = new Date(event?.date ?? comp?.date ?? '');
    if (!Number.isFinite(kickoff.getTime())) continue;
    const round = roundLabel(event?.season?.slug) ?? null;
    const id = `es-${leagueId}-${event.id}`;
    matches.push({
      id, leagueId, homeId, awayId,
      kickoff: kickoff.toISOString(),
      status,
      homeScore: status === 'upcoming' ? null : score(home),
      awayScore: status === 'upcoming' ? null : score(away),
      round: round ?? L('', ''),
      ...(() => {
        const r = roundFields({ round: round ?? event?.season?.slug ?? null });
        return { roundName: r.roundName, roundSort: r.roundSort };
      })(),
      // The ground is the vendor's English label; the Arabic name comes from the
      // venue table, and a ground we do not know is left without one rather than
      // printing "Tanta Stadium" inside an Arabic card.
      venue: venueLabel(comp?.venue?.fullName ?? ''),
    });
    details[id] = { events: [], stats: null, lineups: null, h2h: [], ratings: [] };
  }

  matches.sort((a, b) => Date.parse(a.kickoff) - Date.parse(b.kickoff));
  const league = {
    id: leagueId, name: cup.name, country: cup.country, short: cup.short,
    color: cup.color ?? '#121722', colorAlt: cup.colorAlt ?? '#B7FF3C',
    type: 'cup', freeFeed: true,
    ...(cup.logoUrl ? { logoUrl: cup.logoUrl } : {}),
  };
  return { league, teams, matches, details };
}

/** One cup, in the shape /api/league and the day feed already consume. */
export async function espnCupBody(cup, { fetchImpl = fetch, force = false } = {}) {
  const events = await fetchCupEvents(cup.vendorId, { fetchImpl, force });
  if (!events.length) throw new Error('espn returned no fixtures for this cup');
  const part = mapCupEvents(cup, events);
  return {
    leagues: [part.league],
    teams: part.teams,
    matches: part.matches,
    details: part.details,
    standings: { [part.league.id]: [] },
    scorers: { [part.league.id]: [] },
    players: {}, news: [],
    updatedAt: new Date().toISOString(),
    source: 'espn',
  };
}

/** ESPN's position abbreviation -> the band the formation view draws by. */
const ROLE = {
  G: 'gk', GK: 'gk',
  D: 'def', CB: 'def', LB: 'def', RB: 'def', LWB: 'def', RWB: 'def', DF: 'def',
  M: 'mid', CM: 'mid', DM: 'mid', CDM: 'mid', CAM: 'mid', AM: 'mid', LM: 'mid', RM: 'mid', MF: 'mid',
  F: 'fwd', ST: 'fwd', CF: 'fwd', LW: 'fwd', RW: 'fwd', FW: 'fwd',
};

const ORDER = { gk: 0, def: 1, mid: 2, fwd: 3 };

/**
 * ESPN's line-ups for one fixture, in the shape the app's formation card takes.
 *
 * ESPN publishes no player rating at all, so no player gets one: the card draws
 * the shirt number and the face and leaves the badge off, which is the rule the
 * app already follows when a source has no ratings. The sheet has no pitch
 * coordinates either, so the starters are ordered goalkeeper first and the app
 * lays the formation out itself from the formation string.
 */
export async function fetchEspnCupLineups(slug, eventId, { fetchImpl = fetch } = {}) {
  const body = await fetchEspnCupSummaryBody(slug, eventId, { fetchImpl });
  return lineupsFrom(body);
}

async function fetchEspnCupSummaryBody(slug, eventId, { fetchImpl = fetch } = {}) {
  const url = `${ESPN_BASE}/${slug}/summary?event=${encodeURIComponent(eventId)}`;
  const res = await fetchImpl(url, { headers: { accept: 'application/json' }, signal: vendorSignal() });
  if (!res.ok) throw new Error(`espn summary ${res.status}`);
  return res.json();
}

/**
 * The line-ups and the timeline from one summary read.
 *
 * The summary we already fetch for the team sheet carries keyEvents in the same
 * response, and this path was throwing them away: every ESPN cup answered with an
 * empty events list and "provider-no-timeline", which was never true of the
 * source. One call now fills both, so a cup match gets the timeline the league
 * matches already get.
 */
export async function fetchEspnCupSummary(slug, eventId, { fetchImpl = fetch } = {}) {
  const body = await fetchEspnCupSummaryBody(slug, eventId, { fetchImpl });
  const lineups = lineupsFrom(body);
  const competitors = body?.header?.competitions?.[0]?.competitors ?? [];
  const byTeamId = new Map();
  for (const c of competitors) {
    const id = String(c?.id ?? c?.team?.id ?? '');
    const side = c?.homeAway === 'home' ? 'home' : c?.homeAway === 'away' ? 'away' : null;
    if (id && side) byTeamId.set(id, side);
  }
  const events = mapKeyEvents(body?.keyEvents ?? [], { sideOfTeamId: (id) => byTeamId.get(String(id ?? '')) ?? null });
  return { lineups, events };
}

function lineupsFrom(body) {
  const rosters = Array.isArray(body?.rosters) ? body.rosters : [];
  const lineups = [];
  for (const r of rosters) {
    const side = r?.homeAway === 'home' ? 'home' : r?.homeAway === 'away' ? 'away' : null;
    if (!side) continue;
    const roster = Array.isArray(r?.roster) ? r.roster : [];
    const player = (p) => {
      const name = String(p?.athlete?.displayName ?? '').trim();
      if (!name) return null;
      const role = ROLE[String(p?.position?.abbreviation ?? '').toUpperCase()] ?? null;
      return {
        playerId: `es-${p?.athlete?.id ?? name}`,
        number: Number.isFinite(Number(p?.jersey)) ? Number(p.jersey) : null,
        name: L(name, name),
        position: String(p?.position?.abbreviation ?? ''),
        positionId: null,
        role,
        x: null, y: null,
      };
    };
    const starters = roster.filter((p) => p?.starter === true).map(player).filter(Boolean)
      .sort((a, b) => (ORDER[a.role] ?? 4) - (ORDER[b.role] ?? 4));
    const bench = roster.filter((p) => p?.starter !== true).map(player).filter(Boolean);
    if (starters.length !== 11) continue;
    lineups.push({
      side,
      formation: String(r?.formation ?? ''),
      confirmed: true,
      starters,
      bench,
      // ESPN's sheet has no coordinates, so the app places the formation itself.
      placed: false,
    });
  }
  return lineups;
}

/**
 * One cup match, in the shape /api/match answers with.
 *
 * ESPN publishes line-ups for these competitions but no player rating, so the
 * sheet carries eleven starters and a bench with no `rating` on any of them: the
 * card draws the shirt number and the face and leaves the badge off. Its sheet
 * also has no pitch coordinates, so `placed` is false and the app lays the
 * formation out itself. The timeline comes from the same summary response as the
 * sheet, so a cup match carries goals and cards like a league match; when that
 * response has none, the events section says so rather than drawing an empty
 * timeline as if the match had none.
 */
export async function espnCupMatch(cup, matchId, { fetchImpl = fetch } = {}) {
  const prefix = `es-${cup.id}-`;
  const eventId = String(matchId).startsWith(prefix) ? String(matchId).slice(prefix.length) : null;
  if (!eventId) throw new Error('not an espn cup match id');
  const events = await fetchCupEvents(cup.vendorId, { fetchImpl });
  const event = events.find((e) => String(e?.id) === eventId);
  if (!event) throw new Error('this fixture is not in the cup any more');
  const part = mapCupEvents(cup, [event]);
  const match = part.matches[0];
  if (!match) throw new Error('this fixture has no clubs on the source');
  let lineups = [];
  let timeline = [];
  try {
    const summary = await fetchEspnCupSummary(cup.vendorId, eventId, { fetchImpl });
    lineups = summary.lineups;
    timeline = summary.events;
  } catch { lineups = []; timeline = []; }
  const hasLineups = lineups.length > 0;
  const hasTimeline = timeline.length > 0;
  return {
    id: matchId,
    provider: 'espn',
    leagueId: cup.id,
    competition: cup.name,
    season: null,
    fixture: match,
    teams: part.teams,
    detail: { events: timeline, stats: null, lineups: hasLineups ? lineups : null, h2h: [], ratings: [] },
    sections: {
      events: hasTimeline ? { available: true, source: 'espn' } : { available: false, reason: 'provider-no-timeline' },
      stats: { available: false, reason: 'provider-no-stats' },
      lineups: hasLineups
        ? { available: true, source: 'espn' }
        : { available: false, reason: 'provider-no-lineups' },
      h2h: { available: false, reason: 'no-meetings' },
    },
    meta: {
      leagueId: cup.id,
      status: match.status,
      kickoff: match.kickoff,
      venue: match.venue?.en ?? '',
      referee: '',
      matchday: null,
    },
    notes: hasLineups ? ['espn: no player ratings on this source'] : [],
    timelineSource: hasTimeline ? 'espn' : 'none',
    cached: false,
    updatedAt: new Date().toISOString(),
  };
}
