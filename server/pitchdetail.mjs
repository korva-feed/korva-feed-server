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
import { applyArabicPlayerNames } from './player-names-ar.mjs';
import { readFileSync } from 'node:fs';

/**
 * The harvested portrait table (scripts/harvest-player-photos.mjs): player id ->
 * { name, photo }. Read once at boot, so a lineup lookup is a map read with no
 * request at all. This is what makes the formation view's faces free.
 */
let PLAYER_PHOTOS = null;
function playerPhotos() {
  if (PLAYER_PHOTOS) return PLAYER_PHOTOS;
  PLAYER_PHOTOS = new Map();
  try {
    const file = new URL('./player-photos.json', import.meta.url);
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    for (const [id, row] of Object.entries(raw)) {
      if (id && row?.photo) PLAYER_PHOTOS.set(id, row.photo);
    }
  } catch { /* no table is no photos, not a broken boot */ }
  return PLAYER_PHOTOS;
}

export const PITCH_BASE = 'https://api.pitchapi.dev/v1';

// A name is never null in one language while it exists in the other: the app
// draws the Arabic cell first, and a null there is an empty name on screen.
const L = (ar, en) => ({ ar: ar ?? en ?? '', en: en ?? ar ?? '' });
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
    if (ev?.period) item.period = ev.period;
    if (ev?.player?.id) item.playerId = ev.player.id;
    // The vendor hands every event player a CDN portrait. It is the only photo
    // source we have for a big-five or Egyptian player, and the formation view
    // joins on it, so it rides along on the event too.
    if (ev?.player?.image_url) {
      item.photoUrl = ev.player.image_url;
      // The vendor's own portrait: no third-party licence rides with it, so the
      // credit fields are null and the source says where it came from.
      item.photoSource = 'pitchapi';
      item.photoCredit = null;
      item.photoCreditRequired = false;
    }
    if (type === 'sub' && ev?.sub_in_player?.name) {
      // PitchAPI lists the player going off in `player` and the one coming on
      // in `sub_in_player`, the opposite of the app's convention.
      item.player = L(ev.sub_in_player.name, ev.sub_in_player.name);
      item.playerId = ev.sub_in_player.id ?? item.playerId;
      if (ev?.sub_in_player?.image_url) {
        item.photoUrl = ev.sub_in_player.image_url;
        item.photoSource = 'pitchapi';
        item.photoCredit = null;
      }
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
/**
 * PitchAPI's position_id, as the group it belongs to.
 *
 * The vendor sends an opaque number and no name. Reading the ids off two
 * confirmed sheets (Arsenal and Coventry, the same shape on both sides) gives
 * four bands: 11 is the goalkeeper, 32-38 the back line, 73-77 the middle,
 * 103-107 the front three. The bands below are that reading, not a guess at a
 * vocabulary we cannot see, and `positionId` is passed through raw beside it so
 * nothing depends on the grouping being right.
 */
const ARABIC_SCRIPT = /[\u0600-\u06FF]/;

/** The vendor's single name string, in the app's two-slot shape. */
function vendorName(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { ar: '', en: '', script: 'latin' };
  if (ARABIC_SCRIPT.test(text)) return { ar: text, en: text, script: 'arabic' };
  return { ar: null, en: text, script: 'latin' };
}

/** The four bands in the two languages the app draws. */
const ROLE_WORDS = {
  gk: { ar: 'حراسة المرمى', en: 'Goalkeeper' },
  def: { ar: 'خط الدفاع', en: 'Defender' },
  mid: { ar: 'خط الوسط', en: 'Midfielder' },
  fwd: { ar: 'الهجوم', en: 'Forward' },
};
const AR_ROLE = Object.fromEntries(Object.entries(ROLE_WORDS).map(([k, v]) => [k, v.ar]));

/** A position id as the app draws it, or null for an id the bands do not cover. */
export function positionNameFor(positionId) {
  const group = positionGroup(positionId);
  return group ? { ...ROLE_WORDS[group] } : null;
}

export function positionGroup(positionId) {
  const id = num(positionId);
  if (id === null) return null;
  if (id < 20) return 'gk';
  if (id < 60) return 'def';
  if (id < 100) return 'mid';
  return 'fwd';
}

/**
 * A substitute's position, which the vendor does not actually send.
 *
 * Bench rows arrive with position_id 0, 1, 2, 3 - the slot on the bench, not a place on
 * the pitch - and those ids land inside the keeper band, so every substitute was drawn
 * as a ninth goalkeeper. Nothing below the first real band id is a position, so a bench
 * row keeps its number and its name and says nothing about where it plays.
 */
const MIN_REAL_POSITION_ID = 10;

export function mapPitchSide(side, which) {
  if (!side || side.confirmed !== true) return null;
  const players = (list, isBench = false) => (list ?? []).map((p) => {
    const rawId = num(p?.position_id);
    const positionId = isBench && !(rawId !== null && rawId >= MIN_REAL_POSITION_ID) ? null : rawId;
    return {
    playerId: p?.player_id ?? '',
    number: num(p?.shirt_number) ?? null,
    // The vendor sends one string, and for most Egyptian squads it is Latin in both
    // slots. Copying it into `ar` made a Latin name look like an Arabic one that had
    // loaded; a name we cannot put in Arabic now leaves `ar` empty and says which
    // script it is, and the app draws it as a deliberate Latin row.
    name: vendorName(p?.name),
    // The vendor's own code, the band it falls in, and that band in Arabic. The
    // vendor's ids carry no finer meaning than the four bands, so a squad row says
    // "خط الدفاع" rather than inventing "ظهير أيمن" from an id we cannot read.
    position: AR_ROLE[positionGroup(positionId)] ?? null,
    positionName: positionNameFor(positionId),
    positionId,
    role: positionGroup(positionId),
    // Where the vendor places the player on its own pitch, 0..1 from its own
    // goal line, so the app can draw the shape instead of inferring one.
    x: typeof p?.pitch_x === 'number' ? p.pitch_x : null,
    y: typeof p?.pitch_y === 'number' ? p.pitch_y : null,
    // The vendor's own portrait, when the lineup row carries one. It was only
    // ever read off the events payload, so a starter who took no part in an
    // event lost the face the vendor had already sent us.
    ...((p?.image_url ?? p?.photo_url ?? p?.photoUrl)
      ? {
        photoUrl: p.image_url ?? p.photo_url ?? p.photoUrl,
        photoSource: 'pitchapi',
        photoCredit: null,
        photoCreditRequired: false,
      }
      : {}),
    ...(p?.is_captain ? { captain: true } : {}),
    };
  }).filter((p) => p.playerId);
  const starters = players(side.starters);
  if (starters.length !== 11) return null;
  return {
    side: which,
    formation: String(side.formation ?? ''),
    // Explicit, so the app can gate on the lineup itself instead of inferring
    // it from the section. Only confirmed sheets reach here.
    confirmed: true,
    starters,
    bench: players(side.subs, true),
    // A coach's name comes Latin from the vendor, like most players' names, so it takes
    // the same two-slot shape and the same marker.
    ...(side.coach?.name ? { coach: { ...vendorName(side.coach.name) } } : {}),
    // Said plainly for the app: this sheet can be drawn on a pitch, because
    // every starter came with the vendor's coordinates.
    placed: starters.every((p) => p.x !== null && p.y !== null),
  };
}

/**
 * Faces for the formation view.
 *
 * The lineups payload carries no portrait and the events payload only covers the
 * players involved in an event, so a typical eleven opens with two faces and nine
 * silhouettes. This fills the rest from the same lookup the scorers card already
 * uses: TheSportsDB and Wikidata, matched on the player's name AND his club, with
 * the guards in scorer-photos.mjs doing the work - a SportsDB hit needs every
 * club word to agree, and a Wikipedia entity has to be a footballer whose club
 * list or opening paragraph names this club.
 *
 * A wrong face is worse than a silhouette, so a miss stays a miss: the decision
 * is cached per player and club for a week, misses included, so the cost is one
 * lookup per player rather than one per match.
 *
 * It runs with a small budget and a few in flight, because a match screen must
 * not wait on eleven web lookups. Whatever has not resolved when the budget runs
 * out is left as a silhouette for this read and picked up the next time the
 * player appears.
 */
/**
 * Photos for the eleven, from the vendor's own portraits only.
 *
 * Two sources, both PitchAPI: the harvested table (scripts/harvest-player-photos.mjs)
 * and the event payload, which is merged before this runs. There is deliberately
 * no network lookup here. The only thing such a lookup could still return is a
 * Wikimedia Commons face, and a Commons file needs its author and licence shown
 * beside the image; the pitch has no line to put it on, and a face shown without
 * its credit is not a face we may show. A player with no portrait keeps the
 * silhouette the app already draws.
 */
export function fillLineupPhotos(lineups) {
  if (!Array.isArray(lineups) || !lineups.length) return lineups;
  const table = playerPhotos();
  if (!table.size) return lineups;
  for (const side of lineups) {
    for (const p of [...(side.starters ?? []), ...(side.bench ?? [])]) {
      if (p.photoUrl || !p.playerId) continue;
      const known = table.get(p.playerId);
      if (known) {
        p.photoUrl = known;
        p.photoSource = 'pitchapi';
        p.photoCredit = null;
        p.photoCreditRequired = false;
      }
    }
  }
  return lineups;
}

export function mapPitchLineups(raw) {
  const sides = [mapPitchSide(raw?.home, 'home'), mapPitchSide(raw?.away, 'away')].filter(Boolean);
  return sides.length ? sides : null;
}

/**
 * The vendor's live snapshot for one match.
 *
 * The ordinary match resource serves stored data: during a match it can still say
 * "not started" while the ball is being played, which is exactly what a live screen
 * must never say. This endpoint is the one that knows: the clock, the running score,
 * the events, the team sheets and the statistics, with `age_seconds` and `stale` so a
 * screen can tell a fresh snapshot from a repeated one.
 *
 * Polled no faster than every ten seconds, which is the vendor's own floor and the
 * cache here enforces it: two readers in the same ten seconds cost one request.
 */
const liveSnapshots = new Map();
export async function fetchPitchLive({ matchId, key, fetchImpl = fetch, now = () => Date.now(), minIntervalMs = 10_000 } = {}) {
  const id = String(matchId ?? '').trim();
  if (!id) throw new Error('pitchapi live: missing match id');
  const held = liveSnapshots.get(id);
  const t = now();
  if (held && t - held.at < minIntervalMs) return held.body;
  const res = await fetchImpl(`${PITCH_BASE}/matches/${encodeURIComponent(id)}/live`, {
    headers: { 'X-API-KEY': key, accept: 'application/json' },
    signal: vendorSignal(),
  });
  if (!res.ok) throw new Error(`pitchapi live ${res.status}`);
  const raw = await res.json();
  const body = raw?.data ?? raw;
  liveSnapshots.set(id, { at: t, body });
  return body;
}

/** The live snapshot we already hold for a match, without asking the vendor for one. */
export function peekPitchLive(matchId, { now = () => Date.now(), maxAgeMs = 3 * 60_000 } = {}) {
  const held = liveSnapshots.get(String(matchId ?? '').trim());
  if (!held) return null;
  if (now() - held.at > maxAgeMs) return null;
  return held.body;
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
 * Assists per player, from /v1/matches/{id}/players.
 *
 * That resource answers with one line per player who featured, and each line is
 * a list of stat groups: `top_stats` for everyone (minutes, goals, assists, xG,
 * xA), plus attack, defense and duels for outfielders. We do not need the other
 * groups and we do not want to depend on the exact nesting, so this reads the
 * payload for any object that carries a player id and, somewhere inside it, a
 * stat keyed `assists`. A player with no line did not feature, which is a zero,
 * not a missing number; a payload with no assists key at all returns null so the
 * caller can say the number is unknown rather than print a zero it invented.
 */
function assistsOf(node) {
  let found = null;
  const seen = new Set();
  const walk = (n) => {
    if (found !== null || !n || typeof n !== 'object' || seen.has(n)) return;
    seen.add(n);
    if (Array.isArray(n)) { n.forEach(walk); return; }
    // Three shapes are in play and all three are read: a stat entry keyed
    // 'assists', an object with an `assists` property of its own (a group or a
    // row that carries the number directly), and the same under `total`.
    if (typeof n.assists === 'number' || (typeof n.assists === 'string' && n.assists.trim() !== '' && Number.isFinite(Number(n.assists)))) {
      found = Number(n.assists);
      return;
    }
    const label = String(n.key ?? n.name ?? n.stat ?? '').toLowerCase();
    if (label === 'assists') {
      // The number may sit on the entry, or one level down inside a value
      // object carrying its own raw/display pair. Both are read; the entry's own
      // label is matched case-insensitively because the display label is
      // capitalised and the key is not.
      // The provider's shape, seen on a real Saudi fixture: each stat is an
      // object keyed by its display label, carrying the machine `key` and a
      // `stat` object of its own - {type:'integer', value:N}. The number is
      // inside `stat`, not on the entry.
      const statObj = n.stat && typeof n.stat === 'object' ? n.stat : null;
      const direct = num(n.value ?? n.raw ?? n.total ?? n.display_value ?? n.displayValue
        ?? statObj?.value ?? statObj?.total ?? statObj?.raw);
      if (direct !== null) { found = direct; return; }
      const inner = (node2, depth = 0) => {
        if (found !== null || depth > 4 || !node2 || typeof node2 !== 'object') return;
        if (Array.isArray(node2)) { node2.forEach((x) => inner(x, depth + 1)); return; }
        for (const v of Object.values(node2)) {
          const asNum = typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? num(v) : null;
          if (asNum !== null && String(v).length < 6) { found = asNum; return; }
          inner(v, depth + 1);
        }
      };
      inner(n.value ?? n.raw ?? n.total ?? n.display_value ?? n.displayValue);
      if (found !== null) return;
    }
    for (const v of Object.values(n)) walk(v);
  };
  walk(node);
  return found;
}

export function mapPitchPlayerAssists(raw) {
  if (!raw) return null;
  const map = new Map();
  const seen = new Set();
  let rows = 0;
  const walk = (n) => {
    if (!n || typeof n !== 'object' || seen.has(n)) return;
    seen.add(n);
    if (Array.isArray(n)) { n.forEach(walk); return; }
    const id = n.player_id ?? n.playerId ?? n.player?.id ?? null;
    if (typeof id === 'string' && id.startsWith('p_')) {
      rows += 1;
      const a = assistsOf(n);
      if (a !== null && !map.has(id)) map.set(id, a);
    }
    for (const v of Object.values(n)) walk(v);
  };
  walk(raw);
  if (!rows) return null;
  return map;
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
  const [eventsRaw, statsRaw, lineupsRaw, matchRaw, playersRaw] = cache
    ? await cache.get(matchId, () => Promise.all([load('events'), load('stats'), load('lineups'), load(''), load('players')]), { finished })
    : await Promise.all([load('events'), load('stats'), load('lineups'), load(''), load('players')]);

  // The lineups payload is also where the two club ids come from, so the
  // timeline can be split by side. Without it, events with no side are dropped
  // rather than guessed.
  const homeTeamId = lineupsRaw?.home_team?.id ?? null;
  const awayTeamId = lineupsRaw?.away_team?.id ?? null;
  let events = mapPitchEvents(eventsRaw, { homeTeamId, awayTeamId });
  const stats = mapPitchStats(statsRaw);
  let lineups = mapPitchLineups(lineupsRaw);

  /**
   * Photos for the formation view.
   *
   * The lineups payload carries no player image, but the events payload carries
   * one for every player involved in an event, keyed by the same player_id. So a
   * starter who scored, was booked or came on gets their photo, and the rest keep
   * no photo rather than a made-up one. The app already falls back to a shirt
   * number when photoUrl is absent.
   */
  if (lineups && events.length) {
    const photos = new Map();
    for (const e of events) {
      const id = e.playerId ?? e.player_id;
      const url = e.photoUrl ?? e.photo_url;
      if (id && url && !photos.has(id)) photos.set(id, url);
    }
    if (photos.size) {
      const withPhotos = (list) => list.map((p) => (photos.has(p.playerId)
        ? { ...p, photoUrl: photos.get(p.playerId), photoSource: 'pitchapi', photoCredit: null, photoCreditRequired: false }
        : p));
      lineups = lineups.map((side) => ({ ...side, starters: withPhotos(side.starters), bench: withPhotos(side.bench) }));
    }
  }
  // Arabic names from the offline table, where it has one.
  applyArabicPlayerNames({ lineups, events });

  // The rest of the eleven, from the scorer-photo lookup, matched on name and club.
  if (lineups) {
    lineups = fillLineupPhotos(lineups);
  }

  /**
   * Goals and assists per player, for the boot badge on the formation.
   *
   * Goals are counted from the timeline the screen already draws, so the badge
   * and the timeline can never disagree. Assists come from the provider's own
   * per-player line, keyed by the same player_id the lineups carry; a player
   * with no line did not feature, so their assists are 0 rather than unknown.
   * When the call failed, assists stay null and the app can leave the badge off
   * instead of printing a zero it made up.
   */
  const assistMap = mapPitchPlayerAssists(playersRaw);
  if (lineups) {
    const goalsBy = new Map();
    for (const e of events) {
      if ((e.type === 'goal' || e.type === 'penalty') && e.playerId) {
        goalsBy.set(e.playerId, (goalsBy.get(e.playerId) ?? 0) + 1);
      }
    }
    const withContributions = (list) => list.map((p) => ({
      ...p,
      contributions: {
        goals: goalsBy.get(p.playerId) ?? 0,
        assists: assistMap ? (assistMap.get(p.playerId) ?? 0) : null,
      },
    }));
    lineups = lineups.map((side) => ({
      ...side,
      starters: withContributions(side.starters),
      bench: withContributions(side.bench),
    }));
    if (playersRaw && !assistMap) notes.push('pitchapi players payload carried no player rows');
    if (playersRaw && assistMap && !assistMap.size) notes.push('pitchapi players payload carried no assists key');
  }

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

  /**
   * The break lines, so an Egyptian or European timeline reads like the others.
   *
   * PitchAPI publishes no half-time score on any resource we can reach: the
   * match resource carries score_home and score_away only, and the fixtures list
   * the same two fields. What it does publish is each event's period, so the
   * half-time line is counted from the goals in the first half of the timeline
   * the app is already drawing, and it is marked `derived` so nobody mistakes it
   * for a score the provider stated. It is only added when the timeline's goals
   * add up to the final score, which is the same condition the guard above
   * enforces: then the first-half count is exactly the goals in the first half
   * of this timeline. The full-time line restates the provider's own score.
   */
  const markers = [];
  if (finishedMatch && finalHome !== null && finalAway !== null && !reconciled) {
    const scored = (side, period) => events.filter((e) => (e.type === 'goal' || e.type === 'penalty' || e.type === 'own-goal') && e.side === side && e.period === period).length;
    const htHome = scored('home', 'FirstHalf');
    const htAway = scored('away', 'FirstHalf');
    markers.push({
      id: `pa-ht-${matchRaw?.id ?? matchId}`, minute: 45, sortKey: 45.95, type: 'ht', side: 'home', derived: true,
      player: L(`نهاية الشوط الأول ${htHome}-${htAway}`, `Half time ${htHome}-${htAway}`),
    });
    markers.push({
      id: `pa-ft-${matchRaw?.id ?? matchId}`, minute: 90, sortKey: 90.95, type: 'ft', side: 'home',
      player: L(`نهاية الماتش ${finalHome}-${finalAway}`, `Full time ${finalHome}-${finalAway}`),
    });
    events = [...events, ...markers].sort((a, b) => (a.sortKey ?? a.minute ?? 999) - (b.sortKey ?? b.minute ?? 999));
  }

  return {
    markers,
    match: matchRaw
      ? {
        id: matchRaw.id,
        leagueId: matchRaw.league?.id ?? null,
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
      contributions: lineups
        ? (assistMap
          ? { available: true, source: 'pitchapi' }
          : { available: false, reason: playersRaw ? 'provider-no-assists' : 'provider-error' })
        : { available: false, reason: 'no-lineups' },
    },
  };
}

/**
 * The five European competitions we serve from football-data, as PitchAPI ids.
 *
 * Read from PitchAPI's own /v1/leagues list (country_code ENG, ESP, ITA, GER,
 * FRA) on 21 December 2026, not guessed from the name: four competitions share
 * the name "Premier League" and three share "Serie A", so a name match would
 * pick the wrong one.
 */
export const PITCH_COMPETITIONS = {
  pl: 'l_4WFCIZ',
  pd: 'l_0ErfuF',
  sa: 'l_0ALvwF',
  bl1: 'l_1Isor4',
  fl1: 'l_3FJFUl',
};

const STOPWORDS = new Set(['fc', 'cf', 'sc', 'ac', 'afc', 'club', 'the', 'de', 'do', 'of']);

/** Tokens of a club name, normalised: no accents, no punctuation, no club words. */
export function nameTokens(name) {
  return String(name ?? '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    // A one-letter token is noise in a club name, not a name: La Liga's
    // "Deportivo La Coruna" is "Deportivo A Coruna" to PitchAPI, and the stray
    // article was enough to stop the twin lookup and cost the match its lineups
    // and its ratings.
    .filter((t) => t.length > 1 && !STOPWORDS.has(t));
}

/**
 * How likely two club names are the same club, 0 to 1.
 *
 * Exact token sets score 1. One name containing the other's tokens scores 0.8
 * ("Wolves" against "Wolverhampton Wanderers" does not reach that, and a twin
 * is better missed than wrong). Shared-token overlap scores lower, and the
 * caller only accepts a clear winner.
 */
export function nameScore(a, b) {
  const x = nameTokens(a);
  const y = nameTokens(b);
  if (!x.length || !y.length) return 0;
  const sx = x.join(' ');
  const sy = y.join(' ');
  if (sx === sy) return 1;
  const small = x.length <= y.length ? x : y;
  const big = x.length <= y.length ? y : x;
  if (small.every((t) => big.includes(t))) return 0.8;
  const shared = x.filter((t) => y.includes(t)).length;
  return shared ? (2 * shared) / (x.length + y.length) * 0.6 : 0;
}

/** "2026-08-22T17:00:00Z" -> "2026-08-22". */
const dayOf = (iso) => String(iso ?? '').slice(0, 10);

/**
 * The PitchAPI match that is the same fixture as this football-data one: the
 * same UTC day and both clubs matched by name, with a clear winner. Anything
 * less and there is no twin, because a wrong twin would print another match's
 * goals under this score.
 */
export function findTwin(matches, { kickoff, homeName, awayName, minScore = 0.8 } = {}) {
  const day = dayOf(kickoff);
  if (!day) return null;
  const candidates = [];
  for (const m of matches ?? []) {
    if (dayOf(m?.date) !== day && dayOf(m?.time_utc) !== day) continue;
    const home = nameScore(homeName, m?.home_team?.name);
    const away = nameScore(awayName, m?.away_team?.name);
    if (home < minScore || away < minScore) continue;
    candidates.push({ match: m, score: home + away });
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.score - a.score);
  // Two fixtures on the same day that both match this well means the names are
  // too generic to tell apart, and a guess would be a different match.
  if (candidates.length > 1 && candidates[0].score - candidates[1].score < 0.2) return null;
  return candidates[0].match;
}

/** The competition's season fixtures, cached half an hour: one request per league. */
export function createPitchSeasonCache({ ttlMs = 30 * 60_000, now = () => Date.now() } = {}) {
  const store = new Map();
  return {
    async get(leagueId, season, loader) {
      const key = `${leagueId}:${season}`;
      const hit = store.get(key);
      if (hit && now() - hit.at < ttlMs) return hit.value;
      const value = await loader();
      store.set(key, { at: now(), value });
      return value;
    },
    clear() { store.clear(); },
  };
}

/** Resolve a football-data fixture to its PitchAPI twin, or null. */
export async function resolvePitchTwin({ code, kickoff, homeName, awayName, season, key, cache, fetchImpl = fetch }) {
  // football-data speaks "PL", "BL1"; our keys are lowercase.
  const leagueId = PITCH_COMPETITIONS[String(code ?? '').toLowerCase()];
  if (!leagueId || !key || !season || !kickoff) return null;
  const path = `/leagues/${leagueId}/matches?season=${encodeURIComponent(season)}&status=all`;
  const raw = cache
    ? await cache.get(leagueId, season, () => pitchGet(path, { key, fetchImpl }))
    : await pitchGet(path, { key, fetchImpl });
  return findTwin(raw?.matches ?? [], { kickoff, homeName, awayName });
}

/**
 * One competition's season fixtures, from the cache the twin lookup already
 * fills. Used for each team's last five results on a PitchAPI match.
 */
export async function fetchPitchFixtures({ leagueId, season, key, cache, fetchImpl = fetch }) {
  if (!leagueId || !key || !season) return [];
  const path = `/leagues/${encodeURIComponent(leagueId)}/matches?season=${encodeURIComponent(season)}&status=all`;
  const raw = cache
    ? await cache.get(leagueId, season, () => pitchGet(path, { key, fetchImpl }))
    : await pitchGet(path, { key, fetchImpl });
  return raw?.matches ?? [];
}

/** "2026-08-22T17:00:00Z" or "2026-08-22" -> the PitchAPI season string. */
export function seasonOf(iso) {
  const d = new Date(String(iso ?? ''));
  if (Number.isNaN(d.getTime())) return null;
  const y = d.getUTCFullYear();
  const start = d.getUTCMonth() >= 6 ? y : y - 1;
  return `${start}/${start + 1}`;
}

/**
 * A team's last `limit` finished matches, newest first, in the shape the app's
 * form strip already reads. Fewer than five played sends what exists rather than
 * padding the list.
 */
export function pitchForm(matches, { teamId, arabicName = (n) => n, limit = 5, competition = { ar: 'الدوري', en: 'League' } } = {}) {
  return (matches ?? [])
    .filter((m) => String(m?.status ?? '') === 'finished')
    .filter((m) => m?.home_team?.id === teamId || m?.away_team?.id === teamId)
    .sort((a, b) => String(b?.time_utc ?? b?.date ?? '').localeCompare(String(a?.time_utc ?? a?.date ?? '')))
    .slice(0, limit)
    .map((m) => {
      const home = m.home_team.id === teamId;
      const mine = Number(home ? m.score_home : m.score_away);
      const theirs = Number(home ? m.score_away : m.score_home);
      const opponent = home ? m.away_team : m.home_team;
      const scored = Number.isFinite(mine) && Number.isFinite(theirs);
      return {
        date: m.time_utc ?? m.date ?? null,
        result: scored ? (mine > theirs ? 'W' : mine < theirs ? 'L' : 'D') : null,
        score: scored ? `${mine}-${theirs}` : null,
        opponent: { ar: arabicName(opponent?.name ?? ''), en: opponent?.name ?? '' },
        competition,
        home,
      };
    });
}

/**
 * Head-to-head across every competition the two clubs have met in, from
 * PitchAPI's own h2h resource: a total, wins for each side, draws, and the
 * recent meetings.
 *
 * The meetings carry no competition name, so the app is told the aggregate and
 * the scores and nothing it would have to invent.
 */
export async function fetchPitchH2H({ matchId, key, cache, fetchImpl = fetch, finished = false } = {}) {
  if (!key || !matchId) return null;
  const raw = cache
    ? await cache.get(`h2h:${matchId}`, () => pitchGet(`/matches/${encodeURIComponent(matchId)}/h2h`, { key, fetchImpl }), { finished })
    : await pitchGet(`/matches/${encodeURIComponent(matchId)}/h2h`, { key, fetchImpl });
  if (!raw) return null;
  const now = Date.now();
  // Only played meetings: PitchAPI's recent list also carries the scheduled
  // return fixture, and a future match with no result must never appear as a
  // 0-0 in a rivalry list or count in the aggregate.
  const recent = (raw.recent_matches ?? [])
    .filter((m) => m?.finished !== false)
    .filter((m) => Number.isFinite(Number(m?.score_home)) && Number.isFinite(Number(m?.score_away)))
    .filter((m) => {
      const t = new Date(m?.time_utc ?? 0).getTime();
      return Number.isFinite(t) && t < now;
    })
    .map((m) => ({
      date: m?.time_utc ?? null,
      homeId: m?.home?.id ?? null,
      awayId: m?.away?.id ?? null,
      homeName: m?.home?.name ?? '',
      awayName: m?.away?.name ?? '',
      homeScore: Number(m.score_home),
      awayScore: Number(m.score_away),
      finished: true,
    }));

  // The aggregate is counted from the rows we actually send, so the headline can
  // never disagree with the list under it.
  const homeTeamId = raw.home_team?.id ?? null;
  const aggregate = { played: 0, homeWins: 0, awayWins: 0, draws: 0 };
  for (const m of recent) {
    aggregate.played += 1;
    if (m.homeScore === m.awayScore) aggregate.draws += 1;
    else {
      const winnerId = m.homeScore > m.awayScore ? m.homeId : m.awayId;
      if (homeTeamId && winnerId === homeTeamId) aggregate.homeWins += 1;
      else aggregate.awayWins += 1;
    }
  }
  return { aggregate, recent };
}
