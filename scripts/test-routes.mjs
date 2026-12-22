#!/usr/bin/env node
/**
 * Every route answers, or fails in a way a reader can understand.
 *
 *   node scripts/test-routes.mjs
 *
 * The bug this exists for: a guard was pasted into the wrong function, so
 * /api/league?id=pl answered 502 "stageCode is not defined" for every
 * football-data league. `node --check` passes that - an undeclared name is only
 * a problem when the line runs - and no test called the route.
 *
 * So: start the real server on a spare port, call each route once, and fail if a
 * response carries a ReferenceError or a TypeError. No vendor keys are needed
 * and none are used: a route that has no key answers 503 with a sentence, which
 * is a pass here, because the handler ran.
 */
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const PORT = 8898;
const BASE = `http://127.0.0.1:${PORT}`;

const ROUTES = [
  ['/api/league?id=pl', 'football-data league'],
  ['/api/league?provider=pitchapi&id=pa-l_4WFCIZ', 'pitchapi league'],
  ['/api/league?provider=goalapi&id=cmr77dwd000iurx06wwusub10', 'goalapi league'],
  ['/api/league?id=egy-cup', 'cup'],
  ['/api/day?date=2026-12-22', 'day'],
  ['/api/match?id=pa-l_4WFCIZ-m_1K4kuY&league=pa-l_4WFCIZ', 'match'],
  ['/api/player?id=pl-p82140&league=pl', 'player'],
  ['/api/player?id=pa-p_05Kbzt&league=cl', 'player with a prefixed id'],
  ['/api/news', 'news'],
  ['/api/leagues', 'catalogue'],
  ['/api/team?id=pl-61&league=pl', 'team'],
];

const server = spawn(process.execPath, ['server/index.mjs'], {
  env: { ...process.env, PORT: String(PORT), FOOTBALL_DATA_KEY: '', PITCHAPI_KEY: '', GOAL_API_KEY: '' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
server.stdout.on('data', (d) => { log += d.toString(); });
server.stderr.on('data', (d) => { log += d.toString(); });

const fail = [];
try {
  // Wait for the listener, not a fixed sleep.
  let up = false;
  for (let i = 0; i < 60; i += 1) {
    if (/feed server on/.test(log)) { up = true; break; }
    await sleep(250);
  }
  if (!up) throw new Error(`server did not start:\n${log.slice(0, 400)}`);

  for (const [path, label] of ROUTES) {
    let status = 0;
    let body = '';
    try {
      const res = await fetch(`${BASE}${path}`);
      status = res.status;
      body = await res.text();
    } catch (e) {
      fail.push(`${label} ${path}: request failed (${e.message})`);
      continue;
    }
    // The class of fault this test is for: a name that does not exist at run
    // time. It reaches the client as our own 5xx with the message in it.
    const broken = /is not defined|Cannot read properties of undefined|is not a function/.test(body);
    if (broken) {
      fail.push(`${label} ${path}: ${status} ${body.slice(0, 160)}`);
      console.log(`FAIL  ${label.padEnd(26)} ${status}  ${body.slice(0, 120)}`);
      continue;
    }
    let json = null;
    try { json = JSON.parse(body); } catch { /* a non-JSON body is its own failure */ }
    if (json === null) {
      fail.push(`${label} ${path}: ${status} body is not JSON (${body.slice(0, 80)})`);
      console.log(`FAIL  ${label.padEnd(26)} ${status}  not JSON`);
      continue;
    }
    console.log(`ok    ${label.padEnd(26)} ${status}`);
  }
} finally {
  server.kill('SIGTERM');
  await sleep(300);
}

if (fail.length) {
  console.log(`\n${fail.length} route(s) broken:`);
  for (const f of fail) console.log(`  ${f}`);
  process.exitCode = 1;
} else {
  console.log('\nevery route answered without a runtime error');
}
