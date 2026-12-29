/**
 * egypl-api.azurewebsites.net: the Egyptian Pro League's own data service.
 *
 * The league's site is a thin client over this JSON API, so what it prints for
 * the scorer table is what this returns - the same list, in Arabic, with the
 * club and the goals the league itself counts. That makes it the best source
 * for the Arabic spelling of an Egyptian scorer, which is the one thing our
 * PitchAPI aggregation cannot produce: the vendor names players in Latin only.
 *
 * What it gives here: /Auth/1667/Scorrer, every scorer of the season with
 * `name` (Arabic), `teamName` (Arabic), `goals` and `played`.
 * What it does not give: assists, so the goals stay the league's number while
 * the assist count keeps coming from our own summed match lines.
 *
 * The service publishes no robots.txt (404) and the site publishes no terms
 * page; the footer links only to /about-us. Nothing here asserts permission -
 * that is a decision for the owner - but nothing forbids the read either, and
 * the list is asked for once every six hours rather than per request.
 *
 * The club id space is the league's own (numeric, e.g. 12724), which is not the
 * id our app uses, so rows carry the club by its Arabic name and no id: the
 * merge matches clubs on the name both sides agree on.
 */
import { vendorSignal } from './timeout.mjs';

const BASE = 'https://egypl-api.azurewebsites.net';
// The league's competition/season id, as its own site uses it.
const COMPETITION = 1667;
const CACHE_MS = 6 * 60 * 60_000;

/**
 * The one switch that stops every read from the league's service.
 *
 * If the league ever objects, or publishes terms that forbid this, one line turns it
 * off and the app goes back to the names and lists it had: `EGYPL_READ=off` in the
 * environment, or LEAGUE_READS = false here. Nothing else has to change - every caller
 * already treats a failed read as "use what we have".
 */
export const LEAGUE_READS = String(process.env.EGYPL_READ ?? '').trim().toLowerCase() !== 'off';

const cache = new Map();

async function getJson(path, { fetchImpl = fetch } = {}) {
  if (!LEAGUE_READS) throw new Error('league reads are off (EGYPL_READ=off)');
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.body;
  try {
    const res = await fetchImpl(`${BASE}${path}`, {
      headers: { accept: 'application/json', 'user-agent': 'KORVA/1.0 (+scorers)' },
      signal: vendorSignal(),
    });
    if (!res.ok) throw new Error(`egypl ${res.status} for ${path}`);
    const body = await res.json();
    cache.set(path, { at: Date.now(), body });
    return body;
  } catch (e) {
    // A stale list beats no list: the scorer tab must not empty because the
    // league's service blinked.
    if (hit) return hit.body;
    throw e;
  }
}

const text = (v) => (v == null ? null : String(v).trim() || null);

/**
 * The league's own scorer list, shaped the way the Egyptian merge reads an
 * official list: `{ name: { ar }, teamName: { ar }, goals, played }`.
 *
 * A row with no Arabic name, or a non-positive goal count, is dropped rather
 * than shipped with a blank: the whole point of this source is the name.
 */
export async function leagueScorers({ fetchImpl = fetch } = {}) {
  const raw = await getJson(`/Auth/${COMPETITION}/Scorrer`, { fetchImpl });
  const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.data) ? raw.data : [];
  const out = [];
  for (const r of rows) {
    const ar = text(r?.name);
    const goals = Number(r?.goals);
    if (!ar || !Number.isFinite(goals) || goals <= 0) continue;
    out.push({
      name: { ar, en: null },
      teamName: { ar: text(r?.teamName) },
      goals,
      played: Number.isFinite(Number(r?.played)) ? Number(r.played) : null,
    });
  }
  if (!out.length) throw new Error('egypl scorers: empty list');
  return out;
}
