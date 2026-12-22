/**
 * A competition's top scorers from ESPN's own leaders.
 *
 * ESPN answers the season leaders as a list of categories - goals, assists,
 * shots, cards - and each entry points at the athlete and the team by URL rather
 * than naming them. So one call becomes one call plus two per player; twenty
 * players is forty small requests, which is why the caller stores the result.
 *
 * Read this way it carries what the app needs and what football-data's scorer
 * object does not: the club the player is scoring for, and the assists.
 */

const CORE = 'https://sports.core.api.espn.com/v2/sports/soccer/leagues';

/** The athlete id inside an ESPN ref, so the two categories can be joined. */
function idOf(ref, kind) {
  const m = new RegExp(`/${kind}/(\\d+)`).exec(String(ref ?? ''));
  return m ? m[1] : null;
}

async function jget(url, fetchImpl) {
  const res = await fetchImpl(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`espn ${res.status}`);
  return res.json();
}

export async function fetchEspnScorers({ slug, season, limit = 20, fetchImpl = fetch } = {}) {
  if (!slug || !season) return null;
  const body = await jget(`${CORE}/${slug}/seasons/${season}/types/1/leaders?lang=en&region=us`, fetchImpl);
  const category = (name) => (body?.categories ?? []).find((c) => c?.name === name)?.leaders ?? [];
  const goals = category('goalsLeaders');
  if (!goals.length) return null;
  const assists = new Map();
  for (const a of category('assistsLeaders')) {
    const id = idOf(a?.athlete?.$ref, 'athletes');
    if (id) assists.set(id, Number(a.value) || 0);
  }

  const rows = [];
  for (const g of goals.slice(0, limit)) {
    const athleteId = idOf(g?.athlete?.$ref, 'athletes');
    if (!athleteId) continue;
    try {
      const [athlete, team] = await Promise.all([
        jget(g.athlete.$ref, fetchImpl),
        g?.team?.$ref ? jget(g.team.$ref, fetchImpl).catch(() => null) : Promise.resolve(null),
      ]);
      const name = athlete?.displayName ?? athlete?.fullName ?? '';
      if (!name) continue;
      rows.push({
        espnAthleteId: athleteId,
        name,
        teamName: team?.displayName ?? '',
        goals: Number(g.value) || 0,
        assists: assists.get(athleteId) ?? 0,
      });
    } catch {
      // A player whose ref does not answer is left out rather than shown with a
      // guessed name; the list keeps the rows it could read.
    }
  }
  return rows.length ? rows : null;
}
