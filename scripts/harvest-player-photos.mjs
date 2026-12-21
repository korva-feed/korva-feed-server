/**
 * Build server/player-photos.json: a player id -> portrait table, harvested from
 * PitchAPI's own event feeds.
 *
 * Why this exists: a lineup payload carries no portrait, and the only free
 * lookups we have (TheSportsDB, Wikidata) are rate limited hard enough that a
 * formation view asking for twenty-two faces at once earns a 429 and returns
 * silhouettes. But PitchAPI puts a CDN portrait on every event player, keyed by
 * the same player id the lineup uses. One pass over a competition's finished
 * matches collects those portraits once, offline, and the server then answers
 * from a local table with no request at all.
 *
 * Run: PITCHAPI_KEY=... node scripts/harvest-player-photos.mjs
 * Writes server/player-photos.json. Safe to re-run: it merges with what is there.
 */
import fs from 'node:fs';
import path from 'node:path';

const KEY = process.env.PITCHAPI_KEY ?? '';
const BASE = 'https://api.pitchapi.dev/v1';
const OUT = path.join(process.cwd(), 'server', 'player-photos.json');
const COMPS = [
  { key: 'egy', id: 'l_46aZMC', max: Number(process.env.MAX_MATCHES ?? 45) },
  { key: 'ksa', id: 'l_0Lpz1f', max: Number(process.env.MAX_MATCHES ?? 45) },
];

if (!KEY) { console.error('no PITCHAPI_KEY'); process.exit(1); }

const get = async (p) => {
  const res = await fetch(`${BASE}${p}`, { headers: { 'X-API-KEY': KEY, accept: 'application/json' } });
  if (!res.ok) throw new Error(`${p} ${res.status}`);
  const body = await res.json();
  return body?.data ?? body;
};
const seasonOf = (iso) => {
  const d = new Date(iso);
  const y = d.getUTCFullYear();
  const s = d.getUTCMonth() >= 6 ? y : y - 1;
  return `${s}/${s + 1}`;
};

const table = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : {};
let added = 0;

for (const comp of COMPS) {
  const season = seasonOf(new Date().toISOString());
  let fixtures = [];
  try {
    fixtures = (await get(`/leagues/${comp.id}/matches?season=${encodeURIComponent(season)}&status=all`))?.matches ?? [];
  } catch (e) { console.error(comp.key, 'fixtures', e.message); continue; }
  const finished = fixtures
    .filter((f) => String(f.status ?? '') === 'finished')
    .sort((a, b) => String(b.time_utc ?? '').localeCompare(String(a.time_utc ?? '')))
    .slice(0, comp.max);
  console.error(`${comp.key}: ${fixtures.length} fixtures, harvesting ${finished.length}`);
  for (const f of finished) {
    let ev;
    try { ev = await get(`/matches/${f.id}/events`); } catch { continue; }
    for (const e of ev?.events ?? []) {
      for (const p of [e.player, e.sub_in_player]) {
        if (!p?.id || !p?.image_url || !p?.name) continue;
        if (!table[p.id]) added += 1;
        table[p.id] = { name: p.name, photo: p.image_url, league: comp.key };
      }
    }
  }
}

fs.writeFileSync(OUT, `${JSON.stringify(table, null, 0)}\n`);
console.error(`players in table: ${Object.keys(table).length} (new: ${added})`);
