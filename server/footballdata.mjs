/**
 * football-data.org: the big five plus the Champions League.
 *
 * The free tier allows 10 requests a minute for the whole account, which makes
 * the shape of this module load-bearing:
 *
 *  - One request per competition, two in flight at a time. Six at once burst
 *    over the cap, every competition threw, and the day quietly lost the big
 *    five for the rest of the minute.
 *  - No standings call. That was a second request per competition and the day
 *    view never used it; standings are being built as their own endpoint.
 *  - Failures are collected and returned in `errors`. Swallowing them produced
 *    a 200 with six leagues, zero matches and `errors: null`, which reads as
 *    "nothing is on today" instead of "the feed is rate limited".
 *  - The result is cached whether it succeeded or failed, so polling the
 *    endpoint cannot rebuild inside the same exhausted minute.
 */

import { mapLimit } from './dayfeed.mjs';
import { AR_CLUBS } from './club-names.mjs';
import { normName } from './norm.mjs';
import { fdGate, fdNoteRateLimit } from './fd-gate.mjs';
import { rememberFdFixture } from './fd-hints.mjs';
import { vendorSignal } from './timeout.mjs';

export const FD_BASE = 'https://api.football-data.org/v4';

export const CODES = { pl: 'PL', pd: 'PD', sa: 'SA', bl1: 'BL1', fl1: 'FL1', cl: 'CL' };

export const NAMES = {
  pl: { ar: 'الدوري الإنجليزي الممتاز', en: 'Premier League' },
  pd: { ar: 'الدوري الإسباني', en: 'La Liga' },
  sa: { ar: 'الدوري الإيطالي', en: 'Serie A' },
  bl1: { ar: 'الدوري الألماني', en: 'Bundesliga' },
  fl1: { ar: 'الدوري الفرنسي', en: 'Ligue 1' },
  cl: { ar: 'دوري أبطال أوروبا', en: 'Champions League' },
};

/** Every competition needs its country: the app header shows one. */
export const COUNTRIES = {
  pl: { ar: 'إنجلترا', en: 'England' },
  pd: { ar: 'إسبانيا', en: 'Spain' },
  sa: { ar: 'إيطاليا', en: 'Italy' },
  bl1: { ar: 'ألمانيا', en: 'Germany' },
  fl1: { ar: 'فرنسا', en: 'France' },
  cl: { ar: 'أوروبا', en: 'Europe' },
};

const L = (ar, en) => ({ ar, en });

export const fdStatus = (s) =>
  s === 'IN_PLAY' ? 'live' : s === 'PAUSED' ? 'ht' : s === 'FINISHED' ? 'finished'
  : s === 'POSTPONED' || s === 'SUSPENDED' ? 'postponed' : 'upcoming';

async function get(path, key, fetchImpl, gate, scope) {
  // The same budget the standings endpoint spends from: see server/fd-gate.mjs.
  // The scope is the competition, so a refusal the vendor made about one
  // competition is remembered for that competition and not for the account.
  if (gate) await gate(scope);
  const res = await fetchImpl(`${FD_BASE}${path}`, { headers: { 'X-Auth-Token': key }, signal: vendorSignal() });
  if (res.status === 429) {
    const retryAfter = Number(res.headers?.get?.('retry-after')) || 60;
    fdNoteRateLimit(scope, retryAfter);
    const err = new Error(`football-data 429: retry in ${retryAfter}s`);
    err.status = 429;
    err.retryable = true;
    err.retryAfterSeconds = retryAfter;
    throw err;
  }
  if (!res.ok) throw new Error(`football-data ${res.status}`);
  return res.json();
}

/**
 * The big-five dataset.
 *
 * `concurrency` is 2 by default: six competitions at two in flight keeps a
 * build at six requests, comfortably inside 10/minute even when a second build
 * follows in the same minute.
 */
export async function buildDataset({
  key, now = Date.now(), concurrency = 2, fetchImpl = fetch, daysBack = 3, daysForward = 7,
  gate = fdGate,
} = {}) {
  const from = new Date(now - daysBack * 864e5).toISOString().slice(0, 10);
  const to = new Date(now + daysForward * 864e5).toISOString().slice(0, 10);

  const out = { leagues: [], teams: {}, matches: [], details: {}, standings: {}, scorers: {}, players: {}, news: [] };
  const errors = [];

  // The competition list is fixed, so it is built first and in order: a
  // competition that fails still appears in `leagues`, with its failure in
  // `errors`, rather than vanishing.
  for (const [id, code] of Object.entries(CODES)) {
    out.leagues.push({
      id, name: NAMES[id], country: COUNTRIES[id], short: code,
      color: '#121722', colorAlt: '#B7FF3C', freeFeed: true,
    });
    out.scorers[id] = [];
  }

  await mapLimit(Object.entries(CODES), concurrency, async ([id, code]) => {
    try {
      const ms = await get(`/competitions/${code}/matches?dateFrom=${from}&dateTo=${to}`, key, fetchImpl, gate, id);
      for (const m of ms.matches ?? []) {
        const homeId = `${id}-${m.homeTeam.id}`;
        const awayId = `${id}-${m.awayTeam.id}`;
        for (const [tid, t] of [[homeId, m.homeTeam], [awayId, m.awayTeam]]) {
          out.teams[tid] = {
            id: tid, leagueId: id, name: L(AR_CLUBS[normName(t.name)] ?? t.name, t.name),
            short: t.tla ?? t.name.slice(0, 3), city: L('', ''), colors: ['#2A3140', '#121722'],
            stadium: L(m.venue ?? '', m.venue ?? ''), founded: 0, coach: L('', ''),
            // The provider hands every team its crest URL in the same response;
            // dropping it is what made a day row render a letter instead of a
            // badge. The app bundles the ones it knows and uses this for the rest.
            crestUrl: t.crest ?? undefined,
          };
        }
        const st = fdStatus(m.status);
        // Kept so a match football-data refuses later can still be looked up on
        // another provider by competition, kick-off and the two club names.
        rememberFdFixture({
          id: `fd-${m.id}`, leagueId: id, homeId, awayId, kickoff: m.utcDate,
          homeName: m.homeTeam?.name ?? '', awayName: m.awayTeam?.name ?? '',
          homeShort: m.homeTeam?.tla ?? '', awayShort: m.awayTeam?.tla ?? '',
          homeCrest: m.homeTeam?.crest ?? '', awayCrest: m.awayTeam?.crest ?? '',
          venue: m.venue ?? '',
        });
        const match = {
          id: `fd-${m.id}`, leagueId: id, homeId, awayId, kickoff: m.utcDate, status: st,
          minute: m.minute ?? undefined,
          homeScore: st === 'upcoming' ? null : m.score.fullTime.home,
          awayScore: st === 'upcoming' ? null : m.score.fullTime.away,
          round: L(`الجولة ${m.matchday ?? ''}`, `Matchday ${m.matchday ?? ''}`),
          venue: L(m.venue ?? '', m.venue ?? ''),
        };
        out.matches.push(match);
        out.details[match.id] = { events: [], stats: null, lineups: null, h2h: [], ratings: [] };
      }
    } catch (e) {
      errors.push(`${id}: ${e && e.message ? e.message : e}`);
    }
  });

  return {
    ...out,
    errors,
    updatedAt: new Date(now).toISOString(),
    source: 'football-data.org',
  };
}

/**
 * One build per window, failures included. A failed build is cached like a good
 * one: rebuilding immediately is what turned one rate-limit burst into four
 * minutes of empty days.
 */
export function createFootballCache({ ttlMs = 60_000, now = () => Date.now() } = {}) {
  let state = { at: 0, body: null };
  async function get(loader, { force = false } = {}) {
    if (state.body && !force && now() - state.at < ttlMs) return state.body;
    try {
      const body = await loader();
      state = { at: now(), body };
      return body;
    } catch (e) {
      if (state.body) return { ...state.body, stale: true, error: String(e && e.message ? e.message : e) };
      throw e;
    }
  }
  return { get, _state: () => state };
}
