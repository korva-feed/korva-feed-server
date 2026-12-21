#!/usr/bin/env node
/**
 * The proof that matters: a comment written by one process is still there when a
 * different process starts.
 *
 *   KORVA_DB_FILE=/downloads/korva-database-url.txt node scripts/prove-persistence.mjs
 *
 * It starts the server, signs up a test account, posts a comment, kills the
 * process outright (SIGKILL, not a graceful shutdown), starts a fresh one, and
 * reads the comment back. With SQLite the same script shows the comment gone,
 * which is why the hosted store exists.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const PORT = 8897;
const BASE = `http://127.0.0.1:${PORT}`;
const ADMIN = 'persistence-admin-token';
const DB_URL = process.env.DATABASE_URL
  ?? (process.env.KORVA_DB_FILE ? readFileSync(process.env.KORVA_DB_FILE, 'utf8').trim() : '');
const ROOT = new URL('..', import.meta.url).pathname;

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) { passed += 1; console.log(`PASS  ${name}`); }
  else { failed += 1; console.log(`FAIL  ${name}${detail ? `  -> ${detail}` : ''}`); }
};

const phone = '01099990201';
const password = 'korva-proof-1234';
const matchId = 'fd-560693';
const eventId = 'fd-g-560693-1';
const body = 'تعليق اختبار الاستمرارية بعد إعادة التشغيل';

const call = async (method, path, { body: payload, token } = {}) => {
  const headers = {};
  if (payload !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: payload === undefined ? undefined : JSON.stringify(payload) });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
};

const start = () => {
  const proc = spawn('node', ['server/index.mjs'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      COMMENTS_DB: '/tmp/korva-proof.db',
      ADMIN_TOKEN: ADMIN,
      FOOTBALL_DATA_KEY: '', PITCHAPI_KEY: '', GOAL_API_KEY: '',
      ...(DB_URL ? { DATABASE_URL: DB_URL } : {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout.on('data', () => {});
  proc.stderr.on('data', () => {});
  return proc;
};

const waitUp = async () => {
  for (let i = 0; i < 100; i += 1) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) return true; } catch { /* not yet */ }
    await sleep(150);
  }
  return false;
};

const kill = (proc) => new Promise((resolve) => {
  proc.on('exit', resolve);
  proc.kill('SIGKILL');
});

// A clean slate for this phone, so a re-run does not collide with itself.
if (DB_URL) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: DB_URL, ssl: { rejectUnauthorized: false }, max: 1 });
  await pool.query('DELETE FROM comments WHERE match_id = $1 AND account_id IN (SELECT id FROM accounts WHERE phone = $2)', [matchId, `+20${phone.slice(1)}`]).catch(() => {});
  await pool.query('DELETE FROM accounts WHERE phone = $1', [`+20${phone.slice(1)}`]).catch(() => {});
  await pool.end();
}

console.log(DB_URL ? 'store: postgres' : 'store: sqlite');

let proc = start();
check('first process answers /health', await waitUp());

const signup = await call('POST', '/api/auth/signup', { body: { name: 'اختبار الاستمرارية', phone, password, question: 'city', answer: 'القاهرة' } });
check('test account created', signup.status === 201, JSON.stringify(signup.json?.error));
const token = signup.json?.token;

const posted = await call('POST', '/api/comments', { token, body: { matchId, eventId, body, minute: 37, eventType: 'yellow', eventSide: 'home', eventPlayer: 'Kader Keïta' } });
check('comment posted', posted.status === 201, JSON.stringify(posted.json?.error));
const commentId = posted.json?.comment?.id;

// No graceful shutdown: this is the case a redeploy actually looks like.
await kill(proc);
console.log('first process killed with SIGKILL');

proc = start();
check('second process answers /health', await waitUp());

const after = await call('GET', `/api/comments?match=${matchId}&event=${eventId}`);
const found = after.json?.comments?.find((c) => c.id === commentId);
check('the comment survived the restart', !!found, JSON.stringify(after.json?.count));
check('its body, author and event snapshot are intact', found?.body === body && found?.name === 'اختبار الاستمرارية' && found?.event?.minute === 37, JSON.stringify(found));

const relogin = await call('POST', '/api/auth/login', { body: { phone, password } });
check('the account survived too', relogin.status === 200 && !!relogin.json?.token);

await kill(proc);
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
