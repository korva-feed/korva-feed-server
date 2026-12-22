/**
 * How many of the big-five scorers have a portrait we may actually show.
 *
 * The question this answers is a number, not a feeling: of the rows on the
 * scorers screen, how many resolve to a Commons file we can credit, and how many
 * fall back to initials. It reads the same names the app draws - the live
 * scorers lists - and then asks the same lookup the player card and the scorers
 * row use, so the count is the app's count and not a proxy for it.
 *
 * It spends five football-data calls (one per league's scorers list), so run it
 * when the budget is free, not while the app is busy:
 *
 *   BASE=https://korva-feed-server.onrender.com node scripts/portrait-coverage.mjs
 *
 * A row with no photo is printed with the reason, so the list of names to chase
 * by hand is the output, not a surprise later.
 */
import { findScorerPhoto, fetchCredits, creditComplete } from '../server/scorer-photos.mjs';

const BASE = process.env.BASE ?? 'http://127.0.0.1:8787';
const LEAGUES = (process.env.LEAGUES ?? 'pl,pd,sa,bl1,fl1').split(',');
/** How many rows per league to test: the top ten is the bar. */
const TOP = Number(process.env.TOP ?? 10);

const cache = new Map();

async function scorersFor(league) {
  const res = await fetch(`${BASE}/api/league?id=${encodeURIComponent(league)}&x=${Date.now()}`);
  if (!res.ok) throw new Error(`${league}: HTTP ${res.status}`);
  const body = await res.json();
  const rows = Object.values(body.scorers ?? {})[0] ?? [];
  const teams = body.teams ?? {};
  return rows.slice(0, TOP).map((r) => ({
    name: r?.name?.en ?? '',
    club: teams[r?.teamId]?.name?.en ?? '',
    goals: r?.goals ?? 0,
  }));
}

const all = [];
for (const league of LEAGUES) {
  try {
    const rows = await scorersFor(league);
    for (const r of rows) all.push({ ...r, league });
    console.log(`${league}: ${rows.length} scorer rows`);
  } catch (e) {
    console.log(`${league}: could not read (${e.message})`);
  }
}

let covered = 0;
const missing = [];
const perLeague = {};
const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });
for (const row of all) {
  // Wikipedia answers 429 "You are making too many requests" when a list is read
  // too fast, and a 429 is indistinguishable from "no photo" in the count below.
  await pause(400);
  const photo = await findScorerPhoto({ name: row.name, club: row.club, cache });
  let ok = false;
  let why = 'no commons file';
  if (photo) {
    const credits = await fetchCredits([photo]);
    const credit = credits.get(photo.file) ?? null;
    ok = creditComplete(credit);
    if (!ok) why = 'file without a complete credit';
  }
  perLeague[row.league] = perLeague[row.league] ?? { covered: 0, total: 0 };
  perLeague[row.league].total += 1;
  if (ok) { covered += 1; perLeague[row.league].covered += 1; } else missing.push({ ...row, why });
}

console.log(`\nportraits we may show: ${covered} of ${all.length}`);
for (const [lg, n] of Object.entries(perLeague)) console.log(`  ${lg}: ${n.covered} of ${n.total}`);
if (missing.length) {
  console.log('without a usable portrait:');
  for (const m of missing.slice(0, 60)) {
    console.log(`  ${m.league}  ${m.name} (${m.club || 'no club'}) - ${m.why}`);
  }
}
