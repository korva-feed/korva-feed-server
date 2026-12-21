/**
 * PitchAPI match detail: the events timeline, the statistics card and the
 * lineups, for every competition PitchAPI covers.
 *
 * Why this module exists: PitchAPI's free key reaches three endpoints we never
 * called - /v1/matches/{id}/events, /stats and /lineups - and they answer for
 * the Egyptian Premier League and for the big five. Before this, an Egyptian
 * match said "the source carries no events" while the source was carrying
 * three goals with scorer and minute.
 *
 * Shapes, captured live (21 December 2026):
 *   GET /v1/matches/{id}/events
 *     -> {data:{match_id, events:[{event_type:'goal'|'yellowcard'|'redcard'|'substitution',
 *          minute, minute_added, period, team_id, player:{id,name,position_id,image_url},
 *          sub_in_player:{...}, is_own_goal, is_penalty}]}}
 *   GET /v1/matches/{id}/stats
 *     -> {data:{periods:[{period:'All', groups:[{group_name, items:[{title,key,home,away,format_type}]}]}]}}
 *     A value is a number or a string like "401 (84%)" or "16 (53%)".
 *   GET /v1/matches/{id}/lineups
 *     -> {data:{home:{formation,confirmed,coach:{name},starters:[{player_id,name,shirt_number,
 *          position_id,is_captain,pitch_x,pitch_y}],subs:[...]}, away:{...}}}
 *
 * Three rules:
 *  1. A lineup is only passed through when PitchAPI marks it confirmed. A sheet
 *     published before kickoff can be a prediction, and a predicted eleven
 *     drawn as the real one is the kind of plausible wrong thing we do not ship.
 *  2. Minute and added time stay separate fields, so the app can print 45+3.
 *     Nothing is folded into a single number.
 *  3. A missing row is left out, never filled with a zero.
 */
import { vendorSignal } from './timeout.mjs';

export const PITCH_BASE = 'https://api.pitchapi.dev/v1';

const L = (ar, en) => ({ ar, en });
const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

/** "pa-egy-m_4eeLsT" -> "m_4eeLsT"; anything else -> null. */
export function parsePitchMatchId(id) {
  const m = /^pa-.+-(m_[A-Za-z0-9]+)$/.exec(String(id ?? '').trim());
  return m ? m[1] : null;
}

/** PitchAPI's event_type -> the app's event type, with the flags it carries. */
export function eventTypeOf(ev) {
  const type = String(ev?.event_type ?? '').toLowerCase();
  if (type === 'goal') {
    if (ev?.is_own_goal) return 'own-goal';
    if (ev?.is_penalty) return 'penalty';
    return 'goal';
  }
  if (type === 'yellowcard' || type === 'yellow_card') return 'yellow';
  if (type === 'redcard' || type === 'red_card') return 'red';
  if (type === 'substitution') return 'sub';
  return null;
}

/**
 * PitchAPI events -> the app's timeline. `side` comes from team_id against the
 * two clubs in the lineup payload; an event whose team matches neither is
 * dropped rather than guessed onto a side.
 */
export function mapPitchEvents(raw, { homeTeamId, awayTeamId } = {}) {
  const out = [];
  for (const [i, ev] of (raw?.events ?? []).entries()) {
    const type = eventTypeOf(ev);
    if (!type) continue;
    const side = ev?.team_id && ev.team_id === homeTeamId ? 'home' : ev?.team_id && ev.team_id === awayTeamId ? 'away' : null;
    if (!side) continue;
    const minute = num(ev?.minute);
    const added = num(ev?.minute_added);
    const playerName = ev?.player?.name ?? '';
    const item = {
      id: `pa-e-${raw?.match_id ?? ''}-${i}`,
      minute,
      // Added time is its own field: the app prints 45+3 from it. The sortKey
      // keeps a 45+3 event after a 45th-minute one and before the half-time
      // line, which is why it is a fraction and not a second minute.
      ...(added ? { added } : {}),
      ...(minute === null ? {} : { sortKey: minute + Math.min(added ?? 0, 20) / 100 }),
      type,
      side,
      player: L(playerName, playerName),
    };
    if (ev?.player?.id) item.playerId = ev.player.id;
    if (type === 'sub' && ev?.sub_in_player?.name) {
      // PitchAPI lists the player going off in `player` and the one coming on
      // in `sub_in_player`, the opposite of the app's convention.
      item.player = L(ev.sub_in_player.name, ev.sub_in_player.name);
      item.playerId = ev.sub_in_player.id ?? item.playerId;
      item.detail = L(`خرج: ${playerName}`, `Off: ${playerName}`);
    }
    out.push(item);
  }
  return out.sort((a, b) => (a.sortKey ?? a.minute ?? 999) - (b.sortKey ?? b.minute ?? 999));
}

/** "401 (84%)" -> 401; "1.07" -> 1.07; null stays null. */
export function firstNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const m = /-?\d+(?:\.\d+)?/.exec(String(value ?? ''));
  return m ? Number(m[0]) : null;
}

/** Every statistics item across the "All" periods, keyed by its lowercased key. */
export function statIndex(raw) {
  const index = new Map();
  for (const period of raw?.periods ?? []) {
    if (String(period?.period ?? '') !== 'All') continue;
    for (const group of period?.groups ?? []) {
      for (const item of group?.items ?? []) {
        const key = String(item?.key ?? '').toLowerCase();
        if (!key || index.has(key)) continue;
        index.set(key, item);
      }
    }
  }
  return index;
}

/** The eleven rows the stats card shows, in the app's own keys. */
export const STAT_ROWS = [
  ['possession', 'ballpossesion'],
  ['shots', 'total_shots'],
  ['shotsOnTarget', 'shotsontarget'],
  ['corners', 'corners'],
  ['fouls', 'fouls'],
  ['offsides', 'offsides'],
  ['yellow', 'yellow_cards'],
  ['red', 'red_cards'],
  ['passes', 'passes'],
  ['xg', 'expected_goals'],
];

export function mapPitchStats(raw) {
  const index = statIndex(raw);
  const rows = {};
  for (const [appKey, vendorKey] of STAT_ROWS) {
    const item = index.get(vendorKey);
    if (!item) continue;
    const home = firstNumber(item.home);
    const away = firstNumber(item.away);
    if (home === null || away === null) continue;
    rows[appKey] = [home, away];
  }
  // Pass accuracy is computed from the two pass counts the card already shows,
  // not read from a rounded percentage, so the row cannot contradict the one
  // above it.
  const accurate = index.get('accurate_passes');
  const passes = index.get('passes');
  if (accurate && passes) {
    const a = [firstNumber(accurate.home), firstNumber(accurate.away)];
    const t = [firstNumber(passes.home), firstNumber(passes.away)];
    if (a[0] !== null && a[1] !== null && t[0] > 0 && t[1] > 0) {
      rows.passAccuracy = [Math.round((a[0] / t[0]) * 1000) / 10, Math.round((a[1] / t[1]) * 1000) / 10];
    }
  }
  // Half a card is not a card.
  return Object.keys(rows).length >= 6 ? rows : null;
}

/** One side's lineup, and only when PitchAPI marks it confirmed. */
export function mapPitchSide(side, which) {
  if (!side || side.confirmed !== true) return null;
  const players = (list) => (list ?? []).map((p) => ({
    playerId: p?.player_id ?? '',
    number: num(p?.shirt_number) ?? null,
    name: L(p?.name ?? '', p?.name ?? ''),
    // PitchAPI gives an opaque numeric position_id and no name for it, so the
    // position is left empty rather than mapped by guesswork.
    position: '',
    ...(p?.is_captain ? { captain: true } : {}),
  })).filter((p) => p.playerId);
  const starters = players(side.starters);
  if (starters.length !== 11) return null;
  return {
    side: which,
    formation: String(side.formation ?? ''),
    starters,
    bench: players(side.subs),
    ...(side.coach?.name ? { coach: L(side.coach.name, side.coach.name) } : {}),
  };
}

export function mapPitchLineups(raw) {
  const sides = [mapPitchSide(raw?.home, 'home'), mapPitchSide(raw?.away, 'away')].filter(Boolean);
  return sides.length ? sides : null;
}

async function pitchGet(path, { key, fetchImpl = fetch }) {
  const res = await fetchImpl(`${PITCH_BASE}${path}`, {
    headers: { 'X-API-KEY': key, accept: 'application/json' },
    signal: vendorSignal(),
  });
  if (!res.ok) throw new Error(`pitchapi ${res.status}`);
  const body = await res.json();
  return body?.data ?? body;
}

/**
 * Per-match cache. A finished match's events, statistics and lineups never
 * change, so they are kept for six hours; a live match is re-read once a
 * minute. Three requests per match is nothing against 15,000 a day, but a
 * caching mistake is the only thing here that could actually cost quota.
 */
export function createPitchDetailCache({ now = () => Date.now(), liveTtlMs = 60_000, finishedTtlMs = 6 * 60 * 60_000 } = {}) {
  const store = new Map();
  return {
    async get(key, loader, { finished = false, force = false } = {}) {
      const hit = store.get(key);
      const ttl = hit?.finished ? finishedTtlMs : liveTtlMs;
      if (hit && !force && now() - hit.at < ttl) return hit.value;
      const value = await loader();
      store.set(key, { at: now(), value, finished });
      return value;
    },
    clear() { store.clear(); },
  };
}

/**
 * One match's events, statistics and lineups from PitchAPI.
 *
 * The three calls run together; one failing does not lose the other two, so a
 * match with events and no lineups still shows its timeline.
 */
export async function fetchPitchDetail({ matchId, key, cache, fetchImpl = fetch, finished = false } = {}) {
  if (!key) throw new Error('server has no PITCHAPI_KEY configured');
  const notes = [];
  const load = async (part) => {
    try {
      return await pitchGet(`/matches/${encodeURIComponent(matchId)}${part ? `/${part}` : ''}`, { key, fetchImpl });
    } catch (e) {
      notes.push(`pitchapi ${part} unavailable: ${String(e?.message ?? e)}`);
      return null;
    }
  };

  // The match resource rides along: it is where the score, the status and the
  // venue come from, and the score is what the reconciliation guard needs.
  const [eventsRaw, statsRaw, lineupsRaw, matchRaw] = cache
    ? await cache.get(matchId, () => Promise.all([load('events'), load('stats'), load('lineups'), load('')]), { finished })
    : await Promise.all([load('events'), load('stats'), load('lineups'), load('')]);

  // The lineups payload is also where the two club ids come from, so the
  // timeline can be split by side. Without it, events with no side are dropped
  // rather than guessed.
  const homeTeamId = lineupsRaw?.home_team?.id ?? null;
  const awayTeamId = lineupsRaw?.away_team?.id ?? null;
  let events = mapPitchEvents(eventsRaw, { homeTeamId, awayTeamId });
  const stats = mapPitchStats(statsRaw);
  const lineups = mapPitchLineups(lineupsRaw);

  /**
   * The guard, the same one the ESPN path keeps: the score is the number we
   * trust, and a timeline whose goals do not add up to it is wrong somewhere.
   * The side that does not add up loses its goal events and the reason is
   * recorded, because a screen that contradicts its own header is worse than a
   * shorter timeline.
   */
  const finalHome = num(matchRaw?.score_home);
  const finalAway = num(matchRaw?.score_away);
  const finishedMatch = String(matchRaw?.status ?? '') === 'finished';
  let reconciled = null;
  if (events.length && finishedMatch && finalHome !== null && finalAway !== null) {
    const counted = (side) => events.filter((e) => (e.type === 'goal' || e.type === 'penalty' || e.type === 'own-goal') && e.side === side).length;
    const home = counted('home');
    const away = counted('away');
    if (home !== finalHome || away !== finalAway) {
      const bad = new Set();
      if (home !== finalHome) bad.add('home');
      if (away !== finalAway) bad.add('away');
      const before = events.length;
      events = events.filter((e) => !((e.type === 'goal' || e.type === 'penalty' || e.type === 'own-goal') && bad.has(e.side)));
      reconciled = { finalHome, finalAway, counted: { home, away }, dropped: before - events.length };
      notes.push(`timeline did not add up (${home}-${away} against ${finalHome}-${finalAway}); dropped ${before - events.length} goal events`);
    }
  }

  return {
    match: matchRaw
      ? {
        id: matchRaw.id,
        status: matchRaw.status,
        kickoff: matchRaw.time_utc ?? matchRaw.date ?? null,
        scoreHome: finalHome,
        scoreAway: finalAway,
        round: matchRaw.round_name ?? '',
        venue: matchRaw.stadium ?? '',
        referee: matchRaw.referee ?? '',
        homeTeam: matchRaw.home_team ?? null,
        awayTeam: matchRaw.away_team ?? null,
      }
      : null,
    reconciled,
    events,
    stats,
    lineups,
    notes,
    sections: {
      events: events.length
        ? { available: true, source: 'pitchapi' }
        : eventsRaw
          ? { available: false, reason: 'provider-no-events' }
          : { available: false, reason: 'provider-error' },
      stats: stats
        ? { available: true, source: 'pitchapi' }
        : statsRaw
          ? { available: false, reason: 'provider-no-stats' }
          : { available: false, reason: 'provider-error' },
      lineups: lineups
        ? { available: true, source: 'pitchapi' }
        : lineupsRaw
          ? { available: false, reason: 'lineups-unconfirmed' }
          : { available: false, reason: 'provider-error' },
    },
  };
}
