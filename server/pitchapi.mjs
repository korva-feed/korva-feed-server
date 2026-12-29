import { normName } from './norm.mjs';
import { AR_CLUBS } from './club-names.mjs';

import { unwrapList } from './unwrap.mjs';
import { vendorSignal } from './timeout.mjs';
import { roundLabel, matchdayLabel } from './cups.mjs';
import { roundFields } from './rounds.mjs';
import { isPlaceholderName } from './goalapi.mjs';
import { diagnoseMiss } from './stage-join.mjs';

/**
 * PitchAPI adapter (https://api.pitchapi.dev).
 *
 * The vendor key stays on this server: PITCHAPI_KEY from the environment.
 * It is never sent to the app and never written into the repo.
 *
 * Shape verified against a captured live response (docs/pitchapi-shape.json):
 *   GET /v1/leagues/{id}/matches?season=YYYY%2FYYYY&status=all|upcoming|finished
 *   match: { id, date, time_utc, status, home_team{id,name,image_url},
 *            away_team{...}, score_home, score_away }
 *   status: finished | not_started | postponed
 *
 * There is no standings endpoint in that shape, so tables are computed from
 * finished matches, the same way the OpenLigaDB adapter does it.
 *
 * Saudi is read from GOAL API (server/goalapi.mjs), not from here: PitchAPI
 * reports 504 Saudi fixtures for the season but only 306 distinct home-v-away
 * pairings, 54 of them marked postponed, so its Saudi list is duplicated and
 * unreliable. Both providers agree on Egypt (190 fixtures), so Egypt stays here.
 * If a Saudi path is ever re-enabled, dedupe by home+away+round before mapping.
 */

export const PITCH_BASE = 'https://api.pitchapi.dev/v1';

export const LEAGUES = [
  {
    key: 'egy', id: 'l_46aZMC', season: '2026/2027',
    name: { ar: 'الدوري المصري', en: 'Egyptian Premier League' },
    country: { ar: 'مصر', en: 'Egypt' },
    short: 'EGY', color: '#C8102E', colorAlt: '#111111',
  },
  {
    key: 'ksa', id: 'l_0Lpz1f', season: '2026/2027',
    name: { ar: 'دوري روشن السعودي', en: 'Saudi Pro League' },
    country: { ar: 'السعودية', en: 'Saudi Arabia' },
    short: 'KSA', color: '#00563F', colorAlt: '#FFFFFF',
  },
];

const L = (ar, en) => ({ ar, en });
const norm = normName;

/** Vendor English club name -> Arabic name. Anything missing falls back to English. */
/**
 * Keys are the *normalised* club name (see server/norm.mjs): lowercase, no
 * fc/sc/club/cf/saudi/the, no punctuation, single spaces. A key written any
 * other way can never match, so scripts/test-aliases.mjs fails on one instead of
 * letting it silently render English.
 */
export const AR_NAMES = {
  'olympic': 'الأوليمبي', 'olympic el qanah': 'أولمبيك القناة',
  // Egypt
  'al ahly': 'الأهلي', 'ahly': 'الأهلي', 'zamalek': 'الزمالك', 'pyramids': 'بيراميدز',
  'al masry': 'المصري', 'ceramica cleopatra': 'سيراميكا كليوباترا',
  'ceramica': 'سيراميكا كليوباترا', 'modern sport': 'مودرن سبورت', 'future': 'مودرن سبورت',
  'modern future': 'مودرن سبورت', 'al ittihad alexandria': 'الاتحاد السكندري',
  'ittihad alexandria': 'الاتحاد السكندري', 'smouha': 'سموحة', 'ismaily': 'الإسماعيلي',
  'el ismaily': 'الإسماعيلي', 'tala ea el gaish': 'طلائع الجيش', 'tala ea': 'طلائع الجيش',
  'talaea el gaish': 'طلائع الجيش', 'enppi': 'إنبي', 'national bank': 'البنك الأهلي',
  'national bank of egypt': 'البنك الأهلي', 'pharco': 'فاركو', 'al mokawloon': 'المقاولون العرب',
  'mokawloon': 'المقاولون العرب', 'baladeyet el mahalla': 'بلدية المحلة',
  'el gouna': 'الجونة', 'wadi degla': 'وادي دجلة',
  'zed': 'زد', 'abo qir semad': 'أبو قير للأسمدة', 'petrojet': 'بتروجت',
  'haras el hodoud': 'حرس الحدود', 'aswan': 'أسوان',
  // clubs the live 2026/27 feed returns under names the map did not cover
  'asyut petroleum': 'بترول أسيوط', 'suez petrojet': 'بتروجت',
  'al mokawloon al arab': 'المقاولون العرب', 'ghazl al mahalla': 'غزل المحلة',
  'al sharkeyah enppi': 'إنبي',
  'dakhleya': 'الداخلية', 'ghazl el mahalla': 'غزل المحلة', 'el sekka el hadid': 'السكة الحديد',
  'kahraba ismailia': 'كهرباء الإسماعيلية', 'tersana': 'الترسانة', 'el entag el harby': 'الإنتاج الحربي',
  // Saudi Arabia
  'al hilal': 'الهلال', 'al nassr': 'النصر', 'al ittihad': 'الاتحاد', 'al ahli': 'الأهلي',
  'al shabab': 'الشباب', 'al ettifaq': 'الاتفاق', 'al taawoun': 'التعاون', 'al fateh': 'الفتح',
  'al fayha': 'الفيحاء', 'al riyadh': 'الرياض', 'damac': 'ضمك', 'al khaleej': 'الخليج',
  'al wehda': 'الوحدة', 'al raed': 'الرائد', 'al okhdood': 'الأخدود', 'al hazem': 'الحزم',
  'abha': 'أبها', 'al diriyah': 'الدرعية', 'al najma': 'النجمة', 'al kholood': 'الخلود',
  'al qadsiah': 'القادسية', 'al orobah': 'العروبة', 'al tai': 'الطائي', 'al batin': 'الباطن',
  'al jabalain': 'الجبلاين', 'al ain': 'العين', 'al shoulla': 'الشعلة',
};

/** Clubs whose crest is already bundled in the app (assets/crests/*.png). */
/**
 * Keys are the *normalised* club name (see server/norm.mjs): lowercase, no
 * fc/sc/club/cf/saudi/the, no punctuation, single spaces. A key written any
 * other way can never match, so scripts/test-aliases.mjs fails on one instead of
 * letting it silently render English.
 */
export const CREST_KEYS = {
  'al ahly': 'ahly', 'ahly': 'ahly', 'zamalek': 'zam', 'pyramids': 'pyr',
  'al masry': 'mas', 'ceramica cleopatra': 'cer', 'ceramica': 'cer', 'modern sport': 'fut',
  'future': 'fut', 'modern future': 'fut', 'al ittihad alexandria': 'itt',
  'ittihad alexandria': 'itt', 'smouha': 'smo', 'ismaily': 'ism', 'el ismaily': 'ism',
};

const PALETTE = [
  ['#D2122E', '#FFFFFF'], ['#0B3D91', '#C9A227'], ['#00843D', '#FFFFFF'], ['#00563F', '#FFFFFF'],
  ['#F5A623', '#111111'], ['#1B3C8C', '#FFFFFF'], ['#0D47A1', '#FFFFFF'], ['#E4002B', '#111111'],
  ['#6A1B9A', '#FFFFFF'], ['#F9A825', '#111111'],
];

/** Dedupe a fixture list by home team + away team + round, keeping the first. */
export function dedupeFixtures(list) {
  const seen = new Set();
  const out = [];
  for (const m of list ?? []) {
    const key = `${m?.home_team?.id ?? m?.home_team?.name}|${m?.away_team?.id ?? m?.away_team?.name}|${m?.round ?? m?.matchday ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(m);
  }
  return out;
}

/**
 * The provider's status, in the app's three words - and the clock when the word is
 * one we do not know.
 *
 * The vendor's fixtures resource documents `finished | not_started | postponed` and
 * its live snapshot documents `not_started | started | finished`. We only understood
 * the spellings that happen to contain "live", so a match the vendor called `started`
 * was drawn as a pre-match screen while it was being played. A kick-off more than
 * three minutes in the past is in play whatever the word says; three hours past, it is
 * over. Postponed and cancelled are answers and are never overruled by the clock.
 */
export const mapStatus = (s, kickoff = null, now = Date.now()) => {
  const v = String(s || '').toLowerCase().trim();
  if (v === 'finished' || v === 'ft' || v === 'aet' || v === 'pen' || v === 'full_time' || v === 'ended') return 'finished';
  if (v === 'postponed' || v === 'cancelled' || v === 'canceled' || v === 'suspended' || v === 'abandoned') return 'postponed';
  if (v === 'live' || v === 'in_play' || v === 'inplay' || v === 'started' || v === 'playing'
    || v === '1h' || v === '2h' || v === 'ht' || v === 'halftime' || v === 'half_time'
    || v === 'et' || v === 'bt' || v === 'p') return 'live';
  // "Not started" is a word, and the vendor documents it. The clock fallback below is
  // for a word we do not understand, and it was catching this one too: a fixture the
  // vendor said had not started, three minutes past its scheduled kick-off, was mapped
  // as live - a مباشر row with no score and no minute, while the live snapshot and the
  // match page both said kick-off. A late kick-off is late, not in play; the live
  // snapshot turns the row live the moment the vendor reports it started.
  if (v === 'not_started' || v === 'not started' || v === 'upcoming' || v === 'scheduled'
    || v === 'timed' || v === 'pre_match' || v === 'tbd') return 'upcoming';
  // Nothing useful in the word: believe the clock rather than call a match in play
  // "not started", which is the one thing a live screen must never say.
  const t = Date.parse(kickoff ?? '');
  if (Number.isFinite(t)) {
    const elapsed = now - t;
    if (elapsed > 3 * 60 * 60_000) return 'finished';
    if (elapsed > 3 * 60_000) return 'live';
  }
  return 'upcoming';
};

const teamKey = (leagueKey, vendorId) => `pa-${leagueKey}-${vendorId}`;

/**
 * Turn one league's raw PitchAPI match list into the app's Dataset pieces.
 * Pure and side-effect free so it can be tested against a captured payload.
 */
export function mapLeague(leagueKey, rawMatches, now = Date.now(), defOverride = null, options = {}) {
  const def = defOverride ?? LEAGUES.find((l) => l.key === leagueKey);
  if (!def) throw new Error(`unknown league ${leagueKey}`);
  const leagueId = `pa-${def.key}`;
  const teams = {};
  const matches = [];
  const details = {};
  const table = new Map();
  let roundCount = 0;
  // Which round-shaped fields the provider actually sends. A cup cannot be
  // grouped without one, so when none of the names we read is present this is
  // how we find out what the payload really carries instead of guessing again.
  const roundishKeys = new Set();

  const touch = (t) => {
    const id = teamKey(def.key, t.id);
    if (!teams[id]) {
      const n = norm(t.name);
      const idx = Object.keys(teams).length;
      teams[id] = {
        id, leagueId,
        name: L(AR_NAMES[n] ?? AR_CLUBS[n] ?? t.name, t.name),
        short: (t.name || '').replace(/[^A-Za-z\u0600-\u06FF ]/g, '').split(/\s+/).filter(Boolean)
          .map((w) => w[0]).join('').slice(0, 3).toUpperCase(),
        city: def.country,
        colors: PALETTE[idx % PALETTE.length],
        stadium: L('', ''),
        founded: 0,
        coach: L('', ''),
        glyph: idx % 20,
        crestKey: CREST_KEYS[n],
        crestUrl: t.image_url || undefined,
      };
      table.set(id, { teamId: id, played: 0, won: 0, drawn: 0, lost: 0, gf: 0, ga: 0, points: 0, form: [] });
    }
    return id;
  };

  // Every key a fixture actually carries, so "the provider sends no round" can
  // be answered with what it does send instead of another guess.
  const fixtureKeys = new Set();
  let joined = 0;
  let unjoined = 0;
  const unjoinedSample = [];
  const list = Array.isArray(rawMatches) ? rawMatches : rawMatches ? [rawMatches] : [];
  for (const m of list) {
    if (!m || !m.home_team || !m.away_team) continue;
    // The same placeholder guard as the GOAL adapter: a club the source cannot
    // name is not drawn.
    if (isPlaceholderName(m.home_team?.name) || isPlaceholderName(m.away_team?.name)) continue;
    for (const k of Object.keys(m)) {
      fixtureKeys.add(k);
      if (/round|stage|group|matchday|week|phase|tour/i.test(k)) roundishKeys.add(k);
    }
    const homeId = touch(m.home_team);
    const awayId = touch(m.away_team);
    const kickoff = m.time_utc || `${m.date}T00:00:00Z`;
    const status = mapStatus(m.status, kickoff);
    const scored = status === 'finished' || status === 'live';
    const hs = scored && typeof m.score_home === 'number' ? m.score_home : null;
    const as = scored && typeof m.score_away === 'number' ? m.score_away : null;

    // The provider's own round, which is what a cup is grouped by: "Group A",
    // "Round of 16", or a matchday number. This used to be dropped, so a cup
    // arrived as one flat list with nothing to head it.
    const round = roundLabel(m.round ?? m.stage ?? m.group ?? m.stage_name)
      ?? matchdayLabel(m.matchday)
      ?? L('', '');
    // This provider sends no round at all, so a competition whose stages we can
    // read from football-data gets its heading from that join. Unmatched stays
    // null: a wrong heading is worse than none.
    let stageInfo = null;
    if (options.stageOf) {
      try {
        stageInfo = options.stageOf({
          kickoff: new Date(kickoff).toISOString(),
          homeName: teams[homeId]?.name?.en ?? m.home_team?.name ?? '',
          awayName: teams[awayId]?.name?.en ?? m.away_team?.name ?? '',
        });
      } catch { stageInfo = null; }
      if (stageInfo) joined += 1; else {
        unjoined += 1;
        if (unjoinedSample.length < (options.unjoinedCap ?? 3)) {
          const ko = new Date(kickoff).toISOString();
          const home = teams[homeId]?.name?.en ?? m.home_team?.name ?? '';
          const away = teams[awayId]?.name?.en ?? m.away_team?.name ?? '';
          unjoinedSample.push({
            ko: ko.slice(0, 10), home, away,
            ...(options.stageIndex ? { why: diagnoseMiss(options.stageIndex, { kickoff: ko, homeName: home, awayName: away }) } : {}),
          });
        }
      }
    }
    const roundInfo = stageInfo ? roundFields({ stage: stageInfo.stage, matchday: stageInfo.matchday }) : null;
    // `round` is the heading the screen draws; the join fills roundName. A
    // fixture the join named has to carry the same words in both, or the payload
    // reports it as named while the app still shows nothing under it.
    if (roundInfo?.roundName && !round.ar && !round.en) {
      round.ar = roundInfo.roundName.ar;
      round.en = roundInfo.roundName.en;
    }
    if (round.en || round.ar) roundCount += 1;
    matches.push({
      id: `pa-${def.key}-${m.id}`, leagueId, homeId, awayId,
      kickoff: new Date(kickoff).toISOString(), status,
      homeScore: hs, awayScore: as,
      round, venue: L('', ''),
      roundName: roundInfo?.roundName ?? null,
      roundSort: roundInfo?.roundSort ?? null,
    });
    details[`pa-${def.key}-${m.id}`] = { events: [], stats: null, lineups: null, h2h: [], ratings: [] };

    if (status === 'finished' && hs !== null && as !== null) {
      const h = table.get(homeId);
      const a = table.get(awayId);
      h.played += 1; a.played += 1;
      h.gf += hs; h.ga += as; a.gf += as; a.ga += hs;
      if (hs > as) { h.won += 1; h.points += 3; a.lost += 1; h.form.push('W'); a.form.push('L'); }
      else if (hs < as) { a.won += 1; a.points += 3; h.lost += 1; h.form.push('L'); a.form.push('W'); }
      else { h.drawn += 1; a.drawn += 1; h.points += 1; a.points += 1; h.form.push('D'); a.form.push('D'); }
    }
  }

  const standings = Array.from(table.values()).sort(
    (x, y) => y.points - x.points || (y.gf - y.ga) - (x.gf - x.ga) || y.gf - x.gf,
  );
  for (const row of standings) row.form = row.form.slice(-5);

  const league = {
    id: leagueId, name: def.name, country: def.country, short: def.short,
    color: def.color, colorAlt: def.colorAlt, freeFeed: true,
    // The catalogue carries the competition's own logo; without it the app can
    // only draw a letter badge next to real club crests.
    ...(def.logoUrl ? { logoUrl: def.logoUrl } : {}),
  };
  // How many fixtures carried a round of their own. A cup with none cannot be
  // grouped, and saying so is better than an empty `rounds` list that looks
  // like the competition has no rounds.
  const roundStats = {
    withRound: roundCount,
    of: matches.length,
    fields: [...roundishKeys],
    fixtureKeys: [...fixtureKeys].sort(),
    ...(options.stageOf ? { joined, unjoined, unjoinedSample, stageIndexSize: options.stageIndexSize ?? null } : {}),
    ...(options.stageDiag ? { stageDiag: options.stageDiag } : {}),
  };
  return { league, teams, matches, details, standings, roundStats };
}

/**
 * Is this fixture worth polling? Accepts a raw vendor fixture (status / time_utc)
 * or an already mapped match (status / kickoff); the cache holds raw fixtures.
 */
export function fixtureOpen(f, now = Date.now()) {
  const status = mapStatus(f?.status);
  if (status === 'finished' || status === 'postponed') return false;
  const raw = f?.time_utc ?? f?.kickoff ?? f?.date;
  const t = new Date(raw).getTime();
  if (!Number.isFinite(t)) return false;
  return t > now - 3 * 3600_000 && t < now + 6 * 3600_000;
}

/** True when the league has a match near the clock that is worth polling. */
export function hasOpenMatch(matches, now = Date.now()) {
  return (matches ?? []).some((m) => fixtureOpen(m, now));
}

/** Caching layer: fixtures once a day, live only while a match is open. */
export function createCache({ fetchLeague, now = () => Date.now() }) {
  const state = new Map(); // key -> { matches, fetchedAt, day }
  const LIVE_MS = 60_000;
  const DAY_MS = 24 * 3600_000;

  async function get(key, { force = false } = {}) {
    const s = state.get(key);
    const t = now();
    const day = new Date(t).toISOString().slice(0, 10);
    const stale = !s
      || s.day !== day
      || (hasOpenMatch(s.matches, t) ? t - s.fetchedAt > LIVE_MS : t - s.fetchedAt > DAY_MS);
    if (!stale && !force) return s.matches;
    try {
      const fresh = await fetchLeague(key);
      state.set(key, { matches: fresh, fetchedAt: t, day });
      return fresh;
    } catch (e) {
      if (s) return s.matches; // keep serving the last good fixtures
      throw e;
    }
  }
  return { get, _state: state };
}

/** Raw HTTP calls against the vendor. */
export async function fetchPitchLeague(key, apiKey, { season, status = 'all' } = {}) {
  const def = LEAGUES.find((l) => l.key === key);
  if (!def) throw new Error(`unknown league ${key}`);
  const url = `${PITCH_BASE}/leagues/${def.id}/matches?season=${encodeURIComponent(season ?? def.season)}&status=${status}`;
  const res = await fetch(url, { headers: { 'X-API-KEY': apiKey, accept: 'application/json' }, signal: vendorSignal() });
  if (!res.ok) throw new Error(`pitchapi ${res.status}`);
  const body = await res.json();
  const list = unwrapList(body, 'matches');
  if (!Array.isArray(list) || !list.length) throw new Error('pitchapi returned no matches');
  return list;
}

/** Any PitchAPI competition by vendor id, for leagues outside the fixed list. */
export async function fetchLeagueById(vendorId, apiKey, season = '2026/2027') {
  const call = async (s) => {
    const url = `${PITCH_BASE}/leagues/${encodeURIComponent(vendorId)}/matches?season=${encodeURIComponent(s)}&status=all`;
    const res = await fetch(url, { headers: { 'X-API-KEY': apiKey, accept: 'application/json' }, signal: vendorSignal() });
    return res;
  };
  let res = await call(season);
  // Half the world's leagues run a calendar year, and the vendor answers those
  // with "invalid season year" for a 2026/2027 request - which is why Bolivia's
  // Primera Division 400'd while LaLiga answered. Its own season list says which
  // shape it wants, so a refusal is retried with the plain year before giving up.
  if (res.status === 400 && /\//.test(season)) {
    res = await call(String(season).slice(0, 4));
  }
  if (!res.ok) throw new Error(`pitchapi ${res.status}`);
  const body = await res.json();
  const list = unwrapList(body, 'matches');
  if (!Array.isArray(list) || !list.length) throw new Error('pitchapi returned no matches');
  return list;
}

export async function buildPitchDataset(apiKey, { keys = ['egy'], cache } = {}) {
  if (!apiKey) throw new Error('server has no PITCHAPI_KEY configured');
  const c = cache ?? createCache({ fetchLeague: (k) => fetchPitchLeague(k, apiKey) });
  const out = { leagues: [], teams: {}, matches: [], details: {}, standings: {}, scorers: {}, players: {}, news: [] };
  const errors = [];
  for (const key of keys) {
    try {
      const raw = await c.get(key);
      const part = mapLeague(key, raw);
      out.leagues.push(part.league);
      Object.assign(out.teams, part.teams);
      out.matches.push(...part.matches);
      Object.assign(out.details, part.details);
      out.standings[part.league.id] = part.standings;
      out.scorers[part.league.id] = [];
    } catch (e) {
      errors.push(`${key}: ${e && e.message ? e.message : e}`);
    }
  }
  if (!out.leagues.length) throw new Error(errors.join('; ') || 'pitchapi returned nothing');
  return { ...out, updatedAt: new Date().toISOString(), source: 'pitchapi', errors };
}


/**
 * One player, from PitchAPI's own player endpoint.
 *
 * The ids the app holds from a line-up or a timeline event (`p_2o1R3c`) are
 * PitchAPI player ids, so this is the source that can open a page for them.
 */
/**
 * Every player's line for one match.
 *
 * This is the resource the Egyptian scorer table is summed from: one request per
 * finished match, each line carrying that player's goals and assists for the match.
 */
export async function fetchMatchPlayers(matchId, apiKey, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${PITCH_BASE}/matches/${encodeURIComponent(String(matchId))}/players`, {
    headers: { 'X-API-KEY': apiKey, accept: 'application/json' },
    signal: vendorSignal(),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`pitchapi players ${res.status}`);
  const body = await res.json();
  return body?.data ?? body ?? null;
}

export async function fetchPlayerById(playerId, apiKey, { fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${PITCH_BASE}/players/${encodeURIComponent(String(playerId))}`, {
    headers: { 'X-API-KEY': apiKey, accept: 'application/json' },
    signal: vendorSignal(),
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`pitchapi player ${res.status}`);
  const body = await res.json();
  return body?.data ?? body?.player ?? body ?? null;
}
