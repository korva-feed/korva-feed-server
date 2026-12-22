/**
 * Egyptian scorers from 365Scores' own web feed.
 *
 * The official source we serve publishes the top four, and the page that prints the
 * whole season refuses this server (403). 365Scores answers the same question as
 * structured JSON - name, club, position, goals, assists, penalties - and answers in
 * Arabic when asked for langId 27, which is the language this app is read in.
 *
 * Nothing here decides that its numbers are the ones to publish: the caller compares
 * them with the official list and the owner decides. This module only reads.
 */
const BASE = 'https://webws.365scores.com/web';
const UA = 'korva-feed/1.0 (football feed; contact: info@pitchapi.dev)';

/** The competitions this feed knows for Egypt, by the app's own naming. */
export const SCORES365_EGYPT = {
  league: 552,
  cup: 553,
  superCup: 559,
};

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** The Goals table's rows, in the app's own shape. */
export function map365Scorers(body) {
  const tables = body?.stats?.athletesStats?.tables ?? [];
  const goalsTable = tables.find((t) => /^(goals|الأهداف)$/i.test(String(t?.name ?? '')));
  if (!goalsTable) return [];
  const clubs = new Map((body?.competitors ?? []).map((c) => [c?.id, c?.name]));
  return (goalsTable.rows ?? []).map((row, i) => {
    const entity = row?.entity ?? {};
    const stat = (typeId) => {
      const hit = (row?.stats ?? []).find((s) => Number(s?.typeId) === typeId);
      const n = Number(hit?.value);
      return Number.isFinite(n) ? n : null;
    };
    return {
      // The feed's own athlete id, so the row is stable between reads.
      playerId: `s365-p${entity?.id ?? i}`,
      name: { ar: entity?.name ?? '', en: entity?.name ?? '' },
      teamName: { ar: clubs.get(entity?.competitorId) ?? '', en: clubs.get(entity?.competitorId) ?? '' },
      position: entity?.positionName ? { ar: entity.positionName, en: entity.positionName } : null,
      goals: stat(1),
      assists: stat(10),
      rank: i + 1,
      photoUrl: null,
    };
  });
}

export async function fetch365Scorers({ competitionId = SCORES365_EGYPT.league, langId = 27, fetchImpl = fetch } = {}) {
  const url = `${BASE}/stats/?competitions=${encodeURIComponent(competitionId)}&langId=${encodeURIComponent(langId)}`;
  const res = await fetchImpl(url, { headers: { 'user-agent': UA, accept: 'application/json' } });
  if (!res.ok) throw new Error(`365scores ${res.status}`);
  const body = await res.json();
  return map365Scorers(body);
}

/** A small pause between reads, so a burst never looks like scraping. */
export async function fetch365ScorersPaced(options = {}) {
  await sleep(150);
  return fetch365Scorers(options);
}
