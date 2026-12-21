#!/usr/bin/env node
/**
 * The comments API, end to end, against a server on a spare port.
 *
 *   node scripts/test-comments.mjs
 *
 * No vendor keys are needed: nothing here calls a provider. The test starts the
 * real server (server/index.mjs) with its own database file, drives it over
 * HTTP, and prints one line per check. Exit code 0 means every line passed.
 */
import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const PORT = 8899;
const BASE = `http://127.0.0.1:${PORT}`;
const DB = '/tmp/korva-comments-test.db';
const ADMIN = 'test-admin-token-9f2';

/**
 * Run the same suite against Postgres when a database is offered.
 *
 * DATABASE_URL in the environment wins. KORVA_DB_FILE names a file holding the
 * connection string, so the value never has to be typed into a command line.
 * Either way the tables are emptied first: this suite creates fixed accounts,
 * and a second run against the same database would collide with the first.
 */
const DB_URL = process.env.DATABASE_URL
  ?? (process.env.KORVA_DB_FILE ? readFileSync(process.env.KORVA_DB_FILE, 'utf8').trim() : '');

if (DB_URL) {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: DB_URL, ssl: { rejectUnauthorized: false }, max: 1 });
  try {
    await pool.query('TRUNCATE accounts, sessions, comments, reports, reactions, predictions, match_locks, mod_log RESTART IDENTITY CASCADE');
    console.log('postgres: tables emptied for a clean run');
  } catch (e) {
    // The tables may not exist yet on a brand new database: the server creates them.
    console.log('postgres: nothing to empty yet (' + String(e.message).slice(0, 60) + ')');
  } finally {
    await pool.end();
  }
}

let passed = 0;
let failed = 0;
const check = (name, ok, detail = '') => {
  if (ok) { passed += 1; console.log(`PASS  ${name}`); }
  else { failed += 1; console.log(`FAIL  ${name}${detail ? `  -> ${detail}` : ''}`); }
};

const call = async (method, path, { body, token, admin } = {}) => {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  if (admin) headers['x-admin-token'] = admin;
  const res = await fetch(`${BASE}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null;
  try { json = await res.json(); } catch { json = null; }
  return { status: res.status, json, headers: res.headers };
};

for (const suffix of ['', '-wal', '-shm']) {
  try { rmSync(`${DB}${suffix}`, { force: true }); } catch { /* first run */ }
}

const server = spawn('node', ['server/index.mjs'], {
  cwd: new URL('..', import.meta.url).pathname,
  env: { ...process.env, PORT: String(PORT), COMMENTS_DB: DB, ADMIN_TOKEN: ADMIN, PITCHAPI_KEY: '', GOAL_API_KEY: '', FOOTBALL_DATA_KEY: '', ...(DB_URL ? { DATABASE_URL: DB_URL } : {}) },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
server.stdout.on('data', (d) => { serverLog += d.toString(); });
server.stderr.on('data', (d) => { serverLog += d.toString(); });

const stop = () => { try { server.kill('SIGKILL'); } catch { /* already gone */ } };

try {
  // Wait for the port, not for a guessed number of milliseconds.
  let up = false;
  for (let i = 0; i < 60; i += 1) {
    try { const r = await fetch(`${BASE}/health`); if (r.ok) { up = true; break; } } catch { /* not yet */ }
    await sleep(100);
  }
  check('server boots and answers /health', up);
  if (!up) throw new Error('server did not start');
  console.log(DB_URL ? 'running against postgres' : 'running against sqlite');

  const health = await call('GET', '/health');
  check('health still reports the feed', health.json?.ok === true);

  // -- signup ---------------------------------------------------------------
  const weak = await call('POST', '/api/auth/signup', { body: { name: 'أحمد', phone: '01012345678', password: '123', question: 'city', answer: 'القاهرة' } });
  check('short password refused in Arabic', weak.status === 400 && weak.json?.field === 'password' && /حروف/.test(weak.json.error), JSON.stringify(weak.json));

  const badPhone = await call('POST', '/api/auth/signup', { body: { name: 'أحمد', phone: '12345', password: 'korva1234', question: 'city', answer: 'القاهرة' } });
  check('bad phone refused', badPhone.status === 400 && badPhone.json?.field === 'phone', JSON.stringify(badPhone.json));

  const signup = await call('POST', '/api/auth/signup', { body: { name: 'أحمد فؤش', phone: '01012345678', password: 'korva1234', question: 'city', answer: 'القاهرة' } });
  check('signup with 01 number works', signup.status === 201 && !!signup.json?.token, JSON.stringify(signup.json));
  const token = signup.json.token;
  check('signup answers with a masked phone, never the number', signup.json?.user?.phoneMasked?.includes('*') === true && !JSON.stringify(signup.json.user).includes('+201012345678'), JSON.stringify(signup.json.user));

  const dupPhone = await call('POST', '/api/auth/signup', { body: { name: 'حد تاني', phone: '+201012345678', password: 'korva1234', question: 'city', answer: 'الجيزة' } });
  check('the same number in another shape is the same account', dupPhone.status === 409 && dupPhone.json?.code === 'phone_taken', JSON.stringify(dupPhone.json));

  const wrongPass = await call('POST', '/api/auth/login', { body: { phone: '01012345678', password: 'nope-nope' } });
  check('wrong password refused', wrongPass.status === 401, JSON.stringify(wrongPass.json));

  const login = await call('POST', '/api/auth/login', { body: { phone: '01012345678', password: 'korva1234' } });
  check('login works', login.status === 200 && !!login.json?.token);

  const me = await call('GET', '/api/me', { token });
  check('/api/me returns the name and the masked phone', me.json?.user?.name === 'أحمد فؤش' && me.json?.user?.phoneMasked?.includes('*'), JSON.stringify(me.json));

  const anon = await call('POST', '/api/comments', { body: { matchId: 'pa-m_1', body: 'بدون تسجيل' } });
  check('posting without a session is refused', anon.status === 401);

  // -- comments -------------------------------------------------------------
  const first = await call('POST', '/api/comments', {
    token,
    body: { matchId: 'fd-560693', eventId: 'fd-g-560693-0', body: 'جول عالمي يا رجالة', minute: 23, eventType: 'goal', eventSide: 'home', eventPlayer: 'محمد صلاح' },
  });
  check('comment on an event is stored', first.status === 201 && first.json?.comment?.eventId === 'fd-g-560693-0', JSON.stringify(first.json));
  check('comment carries the event snapshot', first.json?.comment?.event?.minute === 23 && first.json?.comment?.event?.player === 'محمد صلاح', JSON.stringify(first.json?.comment?.event));
  check('comment JSON never carries a phone', !JSON.stringify(first.json).includes('01012345678') && !JSON.stringify(first.json).includes('+20'));

  // The per-phone gap is four seconds by design, so each post below waits it
  // out rather than pretending the rule is not there.
  const gap = () => sleep(4200);

  await gap();
  const dup = await call('POST', '/api/comments', { token, body: { matchId: 'fd-560693', body: 'جول عالمي يا رجالة' } });
  check('the same text again inside ten minutes is refused', dup.status === 409 && dup.json?.code === 'duplicate', JSON.stringify(dup.json));

  await gap();
  const blocked = await call('POST', '/api/comments', { token, body: { matchId: 'fd-560693', body: 'انت شرموط' } });
  check('a blocked word is refused, visibly', blocked.status === 422 && blocked.json?.code === 'profanity', JSON.stringify(blocked.json));

  await gap();
  const obfuscated = await call('POST', '/api/comments', { token, body: { matchId: 'fd-560693', body: 'ش ر م و ط' } });
  check('spacing does not hide a blocked word', obfuscated.status === 422, JSON.stringify(obfuscated.json));

  await gap();
  const masked = await call('POST', '/api/comments', { token, body: { matchId: 'fd-560693', eventId: 'fd-g-560693-0', body: 'الحكم كلب' } });
  check('a soft word is stored with a mask, not refused', masked.status === 201 && /\*/.test(masked.json?.comment?.body ?? ''), JSON.stringify(masked.json));

  const list = await call('GET', '/api/comments?match=fd-560693');
  check('the thread lists both comments', list.json?.comments?.length === 2, JSON.stringify(list.json?.count));
  const summary = await call('GET', '/api/comments/summary?match=fd-560693');
  check('the per-event summary counts the event thread', summary.json?.byEvent?.['fd-g-560693-0'] === 2, JSON.stringify(summary.json));

  // -- rate limits ----------------------------------------------------------
  await gap();
  const burstA = await call('POST', '/api/comments', { token, body: { matchId: 'fd-560693', body: 'تعليق سريع واحد' } });
  const burstB = await call('POST', '/api/comments', { token, body: { matchId: 'fd-560693', body: 'تعليق سريع اتنين' } });
  check('a second comment inside four seconds is 429', burstA.status === 201 && burstB.status === 429, `${burstA.status}/${burstB.status}`);
  check('the 429 says how long to wait', Number(burstB.headers.get('retry-after')) > 0 && burstB.json?.retryAfterSeconds > 0, burstB.headers.get('retry-after'));

  // -- reports and auto-hide ------------------------------------------------
  const others = [];
  for (const [i, phone] of ['01099990001', '01099990002', '01099990003'].entries()) {
    const s = await call('POST', '/api/auth/signup', { body: { name: `مشجع ${i + 1}`, phone, password: 'korva1234', question: 'team', answer: 'الأهلي' } });
    others.push(s.json.token);
  }
  // -- reactions ------------------------------------------------------------
  const targetComment = first.json.comment.id;
  const like1 = await call('POST', `/api/comments/${targetComment}/reaction`, { token: others[0], body: { kind: 'like' } });
  check('a like is recorded and counted', like1.status === 200 && like1.json?.reactions?.likes === 1 && like1.json?.reactions?.mine === 'like', JSON.stringify(like1.json));

  const switchVote = await call('POST', `/api/comments/${targetComment}/reaction`, { token: others[0], body: { kind: 'dislike' } });
  check('switching like to dislike moves the one vote, it does not add a second', switchVote.json?.reactions?.likes === 0 && switchVote.json?.reactions?.dislikes === 1, JSON.stringify(switchVote.json));

  const second = await call('POST', `/api/comments/${targetComment}/reaction`, { token: others[1], body: { kind: 'like' } });
  check('a second account adds its own like', second.json?.reactions?.likes === 1 && second.json?.reactions?.dislikes === 1, JSON.stringify(second.json));

  const cleared = await call('POST', `/api/comments/${targetComment}/reaction`, { token: others[0], body: { kind: null } });
  check('tapping the same reaction again removes it', cleared.json?.reactions?.dislikes === 0 && cleared.json?.reactions?.mine === null, JSON.stringify(cleared.json));

  const withCounts = await call('GET', '/api/comments?match=fd-560693', { token: others[1] });
  const row = withCounts.json.comments.find((c) => c.id === targetComment);
  check('counts come back with the list, in one read', row?.reactions?.likes === 1 && row?.reactions?.dislikes === 0, JSON.stringify(row?.reactions));
  check('the list shows the caller their own reaction only', row?.reactions?.mine === 'like', JSON.stringify(row?.reactions));
  check('no reactor identity leaves the server', !JSON.stringify(withCounts.json).includes('acc_') && !JSON.stringify(withCounts.json).includes(others[0].slice(0, 12)), 'a token or account id appeared in the payload');

  const anonReact = await call('POST', `/api/comments/${targetComment}/reaction`, { body: { kind: 'like' } });
  check('reacting needs a session', anonReact.status === 401);
  const badKind = await call('POST', `/api/comments/${targetComment}/reaction`, { token: others[1], body: { kind: 'love' } });
  check('an unknown reaction is refused', badKind.status === 400, JSON.stringify(badKind.json));

  // -- predictions ----------------------------------------------------------
  const noSession = await call('POST', '/api/predictions', { body: { matchId: 'fd-560693', home: 2, away: 1 } });
  check('a prediction needs a session', noSession.status === 401);

  const badScore = await call('POST', '/api/predictions', { token: others[0], body: { matchId: 'fd-560693', home: -1, away: 200 } });
  check('an impossible score is refused', badScore.status === 400, JSON.stringify(badScore.json));

  const empty = await call('GET', '/api/predictions/summary?match=fd-999999');
  check('an empty match answers zeros, not a division by zero', empty.json?.total === 0 && empty.json?.homeWin?.pct === 0, JSON.stringify(empty.json));

  const future = new Date(Date.now() + 3 * 3600_000).toISOString();
  const p1 = await call('POST', '/api/predictions', { token: others[0], body: { matchId: 'fd-560693', home: 2, away: 1, kickoff: future } });
  const p2 = await call('POST', '/api/predictions', { token: others[1], body: { matchId: 'fd-560693', home: 1, away: 1 } });
  const p3 = await call('POST', '/api/predictions', { token: others[2], body: { matchId: 'fd-560693', home: 0, away: 2 } });
  check('a prediction is accepted before kickoff', p1.status === 200 && p1.json?.prediction?.home === 2, JSON.stringify(p1.json?.prediction));
  check('the split counts one home win, one draw, one away win', p3.json?.summary?.total === 3 && p3.json.summary.homeWin.count === 1 && p3.json.summary.draw.count === 1 && p3.json.summary.awayWin.count === 1, JSON.stringify(p3.json?.summary));
  const pcts = p3.json.summary;
  check('the percentages sum to 100 with rounding', pcts.homeWin.pct + pcts.draw.pct + pcts.awayWin.pct === 100, `${pcts.homeWin.pct}+${pcts.draw.pct}+${pcts.awayWin.pct}`);
  check('the caller sees their own pick and only their own', p3.json?.summary?.mine?.home === 0 && p3.json?.summary?.mine?.away === 2, JSON.stringify(p3.json?.summary?.mine));
  check('the summary carries no predictor identity', !JSON.stringify(p3.json).includes('acc_') && !JSON.stringify(p3.json).includes(others[0].slice(0, 10)));

  const edited = await call('POST', '/api/predictions', { token: others[0], body: { matchId: 'fd-560693', home: 3, away: 0 } });
  check('a prediction is editable before kickoff, and still one per account', edited.status === 200 && edited.json?.summary?.total === 3 && edited.json?.prediction?.home === 3, JSON.stringify(edited.json?.summary?.total));

  const past = new Date(Date.now() - 60_000).toISOString();
  const locked = await call('POST', '/api/predictions', { token: others[1], body: { matchId: 'fd-560693', home: 1, away: 0, kickoff: past } });
  check('a prediction is refused once the match has started', locked.status === 409 && locked.json?.code === 'locked', JSON.stringify(locked.json?.code));
  check('the refusal still carries the split so the page can render', locked.json?.summary?.total === 3, JSON.stringify(locked.json?.summary?.total));


  const targetId = first.json.comment.id;
  const r1 = await call('POST', `/api/comments/${targetId}/report`, { token: others[0] });
  const r2 = await call('POST', `/api/comments/${targetId}/report`, { token: others[1] });
  const r3 = await call('POST', `/api/comments/${targetId}/report`, { token: others[2] });
  check('one report each, counted', r1.json?.reports === 1 && r2.json?.reports === 2, `${r1.json?.reports}/${r2.json?.reports}`);
  check('three reports hide the comment', r3.json?.hidden === true && r3.json?.reports === 3, JSON.stringify(r3.json));

  const afterHide = await call('GET', '/api/comments?match=fd-560693');
  check('a hidden comment leaves the public thread', !afterHide.json.comments.some((c) => c.id === targetId));
  const ownView = await call('GET', '/api/comments?match=fd-560693', { token });
  check('the author still sees their own hidden comment', ownView.json.comments.some((c) => c.id === targetId && c.hidden === true));

  // -- admin ----------------------------------------------------------------
  const noAdmin = await call('GET', '/api/admin/queue');
  check('the admin API refuses without the token', noAdmin.status === 403);
  const queue = await call('GET', '/api/admin/queue', { admin: ADMIN });
  check('the queue shows the hidden comment with its report count', queue.json?.comments?.some((c) => c.id === targetId && c.reports === 3), JSON.stringify(queue.json?.comments?.length));
  check('the admin queue shows the number so Ahmed can act on it', queue.json.comments.every((c) => /^\+20\d{10}$/.test(String(c.phone ?? ''))), JSON.stringify(queue.json.comments.map((c) => c.phone)));

  const recent = await call('GET', '/api/admin/recent', { admin: ADMIN });
  check('the recent list is there for one-tap moderation', (recent.json?.comments?.length ?? 0) >= 3, JSON.stringify(recent.json?.comments?.map((c) => c.id)));

  const hide = await call('POST', `/api/admin/comment/${masked.json.comment.id}/hide`, { admin: ADMIN });
  check('admin can hide a comment', hide.status === 200 && hide.json?.comment?.status === 'hidden');
  const struck = await call('GET', '/api/me', { token });
  check('a confirmed offence mutes the account', struck.json?.user?.status === 'muted' && struck.json?.user?.mutedUntil > Date.now(), JSON.stringify(struck.json?.user));

  const banned = await call('POST', `/api/admin/comment/${masked.json.comment.id}/ban`, { admin: ADMIN });
  check('one tap bans the author and hides the comment', banned.status === 200 && /^\+20/.test(String(banned.json?.banned ?? '')) && banned.json?.comment?.status === 'hidden', JSON.stringify(banned.json));

  const bannedPost = await call('POST', '/api/comments', { token, body: { matchId: 'fd-560693', body: 'بعد الحظر' } });
  check('a banned number cannot post', bannedPost.status === 403 && bannedPost.json?.banned === true, JSON.stringify(bannedPost.json));

  // -- recovery -------------------------------------------------------------
  const q = await call('GET', '/api/auth/question?phone=01099990001');
  check('the recovery question is readable for a known number', /[?؟]/.test(q.json?.question ?? ''), JSON.stringify(q.json));
  const badAnswer = await call('POST', '/api/auth/recover', { body: { phone: '01099990001', answer: 'غلط', newPassword: 'newpass123' } });
  check('a wrong security answer is refused', badAnswer.status === 401, JSON.stringify(badAnswer.json));
  const goodAnswer = await call('POST', '/api/auth/recover', { body: { phone: '01099990001', answer: 'الأهلي', newPassword: 'newpass123' } });
  check('the right answer sets a new password', goodAnswer.status === 200 && !!goodAnswer.json?.token, JSON.stringify(goodAnswer.json));
  const oldPass = await call('POST', '/api/auth/login', { body: { phone: '01099990001', password: 'korva1234' } });
  check('the old password stops working', oldPass.status === 401);

  // -- the admin page -------------------------------------------------------
  // The console is not public any more: it answers 401 to a caller with no
  // token and serves the page only to one that holds it.
  const bare = await fetch(`${BASE}/admin`);
  check('the admin page refuses a caller with no token', bare.status === 401);
  const page = await fetch(`${BASE}/admin`, { headers: { 'x-admin-token': ADMIN } });
  const html = await page.text();
  check('the admin page is served', page.ok && html.includes('KORVA') && html.includes('dir="rtl"'));
  check('the admin page writes comment text as text, never as markup', html.includes('textContent') && !html.includes('innerHTML'));
} finally {
  stop();
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) {
  console.log('\n--- server log (tail) ---');
  console.log(serverLog.split('\n').slice(-25).join('\n'));
}
process.exit(failed ? 1 : 0);
