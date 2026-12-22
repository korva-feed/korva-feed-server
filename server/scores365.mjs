/**
 * Egyptian football from 365Scores' own web feed.
 *
 * The official scorer source we used publishes the top four, and the page that prints
 * the whole season refuses this server. 365Scores answers the same question as
 * structured JSON - name, club, position, goals, assists, penalties - and answers in
 * Arabic when asked for langId 27, which is the language this app is read in.
 *
 * One source per list: the caller publishes this list whole and never merges it with
 * another source's numbers.
 */
const BASE = 'https://webws.365scores.com/web';
const UA = 'korva-feed/1.0 (football feed; contact: info@pitchapi.dev)';

/** The Egyptian competitions this feed knows, by the app's own naming. */
export const SCORES365_EGYPT = {
  league: 552,
  cup: 553,
  superCup: 559,
};

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

/** One row's stat value by the feed's own type id. */
export function statValue(row, typeId) {
  const hit = (row?.stats ?? []).find((s) => Number(s?.typeId) === typeId);
  const n = Number(String(hit?.value ?? '').split('/')[0]);
  return Number.isFinite(n) ? n : null;
}

/** The rows of one named table, or an empty list. */
export function tableRows(body, name) {
  const tables = body?.stats?.athletesStats?.tables ?? [];
  const wanted = [].concat(name).map((n) => String(n).toLowerCase());
  const hit = tables.find((t) => wanted.includes(String(t?.name ?? '').toLowerCase()));
  return hit?.rows ?? [];
}

/**
 * The Goals table joined with the Assists table, in the app's own shape.
 *
 * The feed keeps each statistic in its own table and identifies a player by the
 * athlete id inside `entity`, so the assist count is read from the Assists table for
 * the same athlete - not from the Goals row, where the second number is penalties.
 */
export function map365Scorers(body) {
  const goals = tableRows(body, ['Goals', 'الأهداف']);
  const assists = new Map();
  for (const row of tableRows(body, ['Assists', 'صناعة'])) {
    const id = row?.entity?.id;
    if (id !== undefined) assists.set(id, statValue(row, 2));
  }
  const clubs = new Map((body?.competitors ?? []).map((c) => [c?.id, c?.name]));
  return goals.map((row, i) => {
    const entity = row?.entity ?? {};
    const club = clubs.get(entity?.competitorId) ?? '';
    return {
      playerId: `s365-p${entity?.id ?? i}`,
      name: { ar: entity?.name ?? '', en: entity?.name ?? '' },
      teamName: { ar: club, en: club },
      position: entity?.positionName ? { ar: entity.positionName, en: entity.positionName } : null,
      goals: statValue(row, 1),
      penalties: statValue(row, 10),
      assists: assists.get(entity?.id) ?? null,
      rank: i + 1,
      photoUrl: null,
    };
  });
}

export async function fetch365Scorers({ competitionId = SCORES365_EGYPT.league, langId = 27, fetchImpl = fetch } = {}) {
  const url = `${BASE}/stats/?competitions=${encodeURIComponent(competitionId)}&langId=${encodeURIComponent(langId)}`;
  const res = await fetchImpl(url, { headers: { 'user-agent': UA, accept: 'application/json' } });
  if (!res.ok) throw new Error(`365scores ${res.status}`);
  return map365Scorers(await res.json());
}

/** A small pause between reads, so a burst never looks like scraping. */
export async function fetch365ScorersPaced(options = {}) {
  await sleep(150);
  return fetch365Scorers(options);
}
