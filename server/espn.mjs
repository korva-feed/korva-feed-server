/**
 * ESPN's site API: the only free source we found that publishes a real match
 * timeline for the big five.
 *
 * What it is: the JSON behind ESPN's own soccer pages, no key, no signup. What
 * it is not: a documented, licensed API. It can change shape or disappear, and
 * it carries no licence to redistribute, so it is used for the timeline only,
 * everything else still comes from football-data.org, and every failure falls
 * back to the honest "the source publishes the score only" sentence rather than
 * to an error or a half timeline.
 *
 * Shapes, captured live (scripts/fixtures/espn-*):
 *   GET site.api.espn.com/apis/site/v2/sports/soccer/{league}/scoreboard?dates=YYYYMMDD
 *     -> events[] { id, name, competitions[0].competitors[] { homeAway, team{id,displayName}, score } }
 *   GET .../sports/soccer/{league}/summary?event={id}
 *     -> keyEvents[] { type{type:'goal'|'goal---header'|'yellow-card'|'red-card'|'substitution'},
 *                      clock{displayValue:"4'"}, team{id,displayName},
 *                      participants[{athlete{id,displayName}}], text, scoringPlay }
 *
 * Player names come from participants[].athlete.displayName, never from the
 * sentence: a regex over English prose breaks on own goals and hyphenated names.
 * The sentence is only a fallback when a record has no participant.
 */

import { vendorSignal } from './timeout.mjs';
export const ESPN_BASE = 'https://site.api.espn.com/apis/site/v2/sports/soccer';

/** Our competition id -> ESPN's league slug. */
export const ESPN_LEAGUES = {
  pl: 'eng.1', pd: 'esp.1', sa: 'ita.1', bl1: 'ger.1', fl1: 'fra.1',
};

// A name is never null in one language while it exists in the other: the app
// draws the Arabic cell first, and a null there is an empty name on screen.
const L = (ar, en) => ({ ar: ar ?? en ?? '', en: en ?? ar ?? '' });

/** "4'" / "45'+2'" / "90'" -> 4 / 45 / 90. */
export function minuteOf(clock) {
  const raw = String(clock?.displayValue ?? '').replace(/[^0-9+]/g, '');
  const first = raw.split('+')[0];
  const n = Number(first);
  return Number.isFinite(n) && first !== '' ? n : null;
}

/** ESPN's event type -> ours. Anything we do not recognise is dropped. */
export function typeOf(espnType) {
  const t = String(espnType ?? '').toLowerCase();
  if (t.startsWith('own-goal')) return 'own-goal';
  if (t.startsWith('penalty')) return 'penalty';
  if (t.startsWith('goal')) return 'goal';
  if (t === 'yellow-card' || t === 'yellowred-card' || t === 'second-yellow') return 'yellow';
  if (t === 'red-card') return 'red';
  if (t === 'substitution') return 'sub';
  return null;
}

const norm = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/\b(fc|cf|sc|ac|afc|club|de|the)\b/g, ' ').replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();

/** Does this ESPN competitor look like the club we hold? Token overlap, not equality. */
function looksLike(espnName, ourName) {
  const a = new Set(norm(espnName).split(' ').filter((w) => w.length > 2));
  const b = norm(ourName).split(' ').filter((w) => w.length > 2);
  return b.some((w) => a.has(w));
}

/** Pick the ESPN event for our fixture: same day, and the clubs have to look alike. */
export function pickEvent(scoreboard, { homeName, awayName }) {
  const events = scoreboard?.events ?? [];
  let best = null;
  let bestScore = 0;
  for (const e of events) {
    const comps = e?.competitions?.[0]?.competitors ?? [];
    const home = comps.find((c) => c.homeAway === 'home');
    const away = comps.find((c) => c.homeAway === 'away');
    if (!home || !away) continue;
    let score = 0;
    if (looksLike(home.team?.displayName, homeName)) score += 2;
    if (looksLike(away.team?.displayName, awayName)) score += 2;
    if (score > bestScore) { best = e; bestScore = score; }
  }
  // Both clubs have to match: one matching name is a coin toss, not an identity.
  return bestScore >= 4 ? best : null;
}

/**
 * keyEvents -> our MatchEvent[].
 *
 * `sideOfTeamId` decides home or away from ESPN's team id, which the scoreboard
 * gives us. Events without a team, or with a type we do not model, are dropped
 * rather than guessed at.
 */
export function mapKeyEvents(keyEvents, { sideOfTeamId }) {
  const out = [];
  for (const e of keyEvents ?? []) {
    const type = typeOf(e?.type?.type ?? e?.type?.text);
    if (!type) continue;
    const side = sideOfTeamId(e?.team?.id);
    if (!side) continue;
    const minute = minuteOf(e?.clock);
    const participants = (e?.participants ?? []).map((p) => p?.athlete?.displayName).filter(Boolean);
    const player = participants[0];
    if (!player) continue; // no structured name: do not parse the sentence for one
    const item = {
      id: `espn-${e?.id ?? `${minute}-${type}`}`,
      minute,
      type,
      side,
      player: L(player, player),
    };
    if (type === 'sub' && participants[1]) {
      // ESPN lists the player coming on first, the one going off second.
      item.detail = L(`خرج: ${participants[1]}`, `Off: ${participants[1]}`);
    }
    if ((type === 'goal' || type === 'penalty') && participants[1]) {
      item.assist = L(participants[1], participants[1]);
    }
    out.push(item);
  }
  return out.sort((a, b) => (a.minute ?? 999) - (b.minute ?? 999));
}

/**
 * The eleven statistics the stats tab shows, from the same summary response as
 * the timeline.
 *
 * ESPN carries 28 per team; we take the ones a reader actually asks for. A row
 * only exists when both clubs have a real number for it - a missing row is left
 * out rather than filled with a zero, and if too few rows survive the whole card
 * is withheld so the screen can say the source does not carry statistics.
 */
export const STAT_FIELDS = {
  possession: 'possessionPct',
  shots: 'totalShots',
  shotsOnTarget: 'shotsOnTarget',
  corners: 'wonCorners',
  fouls: 'foulsCommitted',
  offsides: 'offsides',
  yellow: 'yellowCards',
  red: 'redCards',
  passes: 'totalPasses',
  saves: 'saves',
};

export function mapBoxscore(boxscore, { sideOfTeamId }) {
  const teams = boxscore?.teams ?? [];
  const bySide = { home: null, away: null };
  for (const t of teams) {
    const side = sideOfTeamId(t?.team?.id);
    if (side === 'home' || side === 'away') bySide[side] = t;
  }
  if (!bySide.home || !bySide.away) return null;
  const value = (t, name) => {
    const stat = (t?.statistics ?? []).find((s) => s?.name === name);
    const n = Number(stat?.displayValue);
    return Number.isFinite(n) ? n : null;
  };
  const rows = {};
  for (const [key, field] of Object.entries(STAT_FIELDS)) {
    let home = value(bySide.home, field);
    let away = value(bySide.away, field);
    if (home === null || away === null) continue;
    rows[key] = [home, away];
  }

  // Pass accuracy is computed from the two pass counts the card also shows, not
  // from ESPN's passPct: that field is rounded to two decimals (0.70 for 243 of
  // 331, which is really 73.4%), so using it would print a number that
  // contradicts the row directly above it. Falls back to passPct when the
  // counts are missing.
  const accurate = (t) => value(t, 'accuratePasses');
  const total = (t) => value(t, 'totalPasses');
  const pct = (t) => {
    const a = accurate(t);
    const b = total(t);
    if (a !== null && b !== null && b > 0) return Math.round((a / b) * 1000) / 10;
    const raw = value(t, 'passPct');
    if (raw === null) return null;
    return Math.round((raw <= 1 ? raw * 100 : raw) * 10) / 10;
  };
  const homePct = pct(bySide.home);
  const awayPct = pct(bySide.away);
  if (homePct !== null && awayPct !== null) rows.passAccuracy = [homePct, awayPct];
  // Half a card is not a card: below six rows the screen says the source has
  // none, which is true and better than three lonely numbers.
  return Object.keys(rows).length >= 6 ? rows : null;
}

/**
 * Timeline cache. A finished match's events never change, so they are kept for
 * the life of the process; a live match is re-read at most once a minute. One
 * fetch per match view, no polling: ESPN publishes no rate limit and we are a
 * guest on it.
 */
export function createEspnCache({ now = () => Date.now(), liveTtlMs = 60_000 } = {}) {
  const store = new Map();
  return {
    async get(key, loader, { finished = false, force = false } = {}) {
      const hit = store.get(key);
      if (hit && !force && (hit.permanent || now() - hit.at < liveTtlMs)) return hit.value;
      const value = await loader();
      store.set(key, { at: now(), value, permanent: finished });
      return value;
    },
    clear() { store.clear(); },
  };
}

const headers = { accept: 'application/json', 'user-agent': 'KORVA/1.0 (match timeline)' };

/** The day's scoreboard for a competition. */
export async function fetchScoreboard({ code, date, fetchImpl = fetch }) {
  const ymd = String(date ?? '').replace(/-/g, '').slice(0, 8);
  const res = await fetchImpl(`${ESPN_BASE}/${code}/scoreboard?dates=${ymd}`, { headers, signal: vendorSignal() });
  if (!res.ok) throw new Error(`espn scoreboard ${res.status}`);
  return res.json();
}

/**
 * What ESPN's soccer index lists, so a question about a competition we do not map can be
 * answered from the index rather than from a guessed code.
 */
export async function fetchSoccerIndex({ fetchImpl = fetch } = {}) {
  // ESPN does not answer the bare soccer path; the index lives one level up, and the
  // leagues list is a second way in. The first that answers is the answer.
  const urls = [
    'https://site.api.espn.com/apis/site/v2/sports',
    `${ESPN_BASE}/leagues`,
    ESPN_BASE,
  ];
  const tried = [];
  for (const url of urls) {
    try {
      const res = await fetchImpl(url, { headers, signal: vendorSignal() });
      if (!res.ok) { tried.push(`${url} ${res.status}`); continue; }
      const body = await res.json();
      if (body) return { url, body };
    } catch (e) {
      tried.push(`${url} ${String(e?.message ?? e)}`);
    }
  }
  throw new Error(`espn index: ${tried.join('; ')}`);
}

export async function fetchSummary({ code, eventId, fetchImpl = fetch }) {
  const res = await fetchImpl(`${ESPN_BASE}/${code}/summary?event=${eventId}`, { headers, signal: vendorSignal() });
  if (!res.ok) throw new Error(`espn summary ${res.status}`);
  return res.json();
}

/**
 * The whole path: our fixture -> ESPN event -> our events.
 *
 * Returns { events, source, espnEventId } or throws; the caller decides what a
 * throw means (it always means the honest sentence, never an error card).
 */
/**
 * ESPN's head-to-head block -> our h2h rows.
 *
 * `seasonseries` is the series between these two clubs: a list of previous
 * meetings, newest first, each with the two competitors and their scores. Only
 * finished meetings are used, and a row with no score is dropped rather than
 * shown as 0-0.
 */
export function mapHeadToHead(summary) {
  const series = Array.isArray(summary?.seasonseries) ? summary.seasonseries : [];
  const rows = [];
  for (const block of series) {
    for (const e of block?.events ?? []) {
      const state = e?.statusType?.state ?? e?.status?.type?.state;
      if (state && state !== 'post') continue;
      // ESPN puts the two sides straight on the series event for some
      // competitions and inside a competitions[] wrapper for others.
      const comps = e?.competitions?.[0]?.competitors ?? e?.competitors ?? [];
      const home = comps.find((c) => c?.homeAway === 'home');
      const away = comps.find((c) => c?.homeAway === 'away');
      if (!home || !away) continue;
      const hs = Number(home.score);
      const as = Number(away.score);
      if (!Number.isFinite(hs) || !Number.isFinite(as)) continue;
      rows.push({
        date: e.date ?? null,
        homeName: home.team?.displayName ?? '',
        awayName: away.team?.displayName ?? '',
        homeScore: hs,
        awayScore: as,
      });
    }
  }
  return rows;
}

export async function buildEspnTimeline({
  leagueId, kickoff, homeName, awayName, fetchImpl = fetch, cache = createEspnCache(), finished = false,
} = {}) {
  const code = ESPN_LEAGUES[leagueId];
  if (!code) return { events: [], source: 'none' };
  const key = `${code}:${String(kickoff).slice(0, 10)}:${norm(homeName)}:${norm(awayName)}`;
  return cache.get(key, async () => {
    const board = await fetchScoreboard({ code, date: kickoff, fetchImpl });
    const event = pickEvent(board, { homeName, awayName });
    if (!event) return { events: [], source: 'none' };
    const comps = event.competitions?.[0]?.competitors ?? [];
    const ids = new Map(comps.map((c) => [String(c.team?.id), c.homeAway]));
    const summary = await fetchSummary({ code, eventId: event.id, fetchImpl });
    const sideOf = (id) => ids.get(String(id)) ?? null;
    const events = mapKeyEvents(summary?.keyEvents ?? [], { sideOfTeamId: sideOf });
    const stats = mapBoxscore(summary?.boxscore, { sideOfTeamId: sideOf });
    // ESPN carries the two clubs' previous meetings in the same payload, so a
    // match whose own provider publishes no head-to-head still has one.
    const headToHead = mapHeadToHead(summary);
    // ESPN's own score, with the names of the two sides it belongs to, so a
    // caller whose home team is the other club can put it the right way round.
    // A live match needs it: the day feed lags behind the timeline, and a header
    // that disagrees with the goals drawn under it is a bug a reader sees.
    const sideOf2 = (want) => comps.find((c) => c.homeAway === want) ?? null;
    const espnHome = sideOf2('home');
    const espnAway = sideOf2('away');
    const score = espnHome && espnAway && espnHome.score != null && espnAway.score != null
      ? {
        homeName: espnHome.team?.displayName ?? null,
        awayName: espnAway.team?.displayName ?? null,
        home: Number(espnHome.score),
        away: Number(espnAway.score),
      }
      : null;
    // Where the match is in time, from the same scoreboard row. A live match
    // built from a stale fixture list otherwise shows "upcoming" with no score
    // while its own timeline is drawing goals.
    const st = event.status ?? {};
    // "45'+3'" is the clock in first-half stoppage time. Stripping every non-digit
    // turned it into 453, and the screen printed 453' on every match at the end of a
    // half. The minute is the base; the added minutes are stoppage, not a new number.
    const clockRaw = String(st.displayClock ?? '').replace(/[^0-9+]/g, '');
    const clockMin = Number(clockRaw.split('+')[0]);
    const status = {
      state: st.type?.state ?? null,
      completed: Boolean(st.type?.completed),
      minute: Number.isFinite(clockMin) && clockMin > 0 ? clockMin : null,
    };
    return { events, stats, headToHead, score, status, source: 'espn', espnEventId: event.id };
  }, { finished });
}
