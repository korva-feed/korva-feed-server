/**
 * The comments API, mounted beside the feed routes in index.mjs.
 *
 * Every route here is ours: no vendor is called, so a comment section costs the
 * feed server nothing but its own bytes. The feed keeps its own shape and this
 * file keeps to /api/auth, /api/comments, /api/me and /api/admin.
 *
 * Two rules run through the whole file:
 *   1. The phone number never leaves the server. Not in a comment, not in a
 *      profile of someone else, not in the admin queue. The display name is the
 *      public fact.
 *   2. A refusal says why, in Arabic, with a number of seconds when there is one
 *      to wait. A silent rejection reads as a broken app.
 */
import crypto from 'node:crypto';
import {
  normalizePhone, maskPhone, validateName, validatePassword, validateBody,
  hashPassword, verifyPassword, normalizeAnswer, issueSession, accountFromToken,
  bearerToken, publicAccount, SECURITY_QUESTIONS,
} from './comments-auth.mjs';
import { filterBody } from './comments-filter.mjs';
import { createLimiter, LIMITS, STRIKES, clientIp } from './comments-limits.mjs';
import { publicComment } from './comments-store.mjs';

const MAX_BODY_BYTES = 8 * 1024;
const DUPLICATE_WINDOW_MS = 10 * 60_000;
const AUTO_HIDE_REPORTS = 3;

const sha = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const short = (v) => sha(v).slice(0, 16);

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (value) => { if (!done) { done = true; resolve(value); } };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { finish({ error: { code: 413, ar: 'الطلب كبير أوي' } }); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return finish({ value: {} });
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return finish({ error: { code: 400, ar: 'الطلب مش مفهوم' } });
        finish({ value: parsed });
      } catch {
        finish({ error: { code: 400, ar: 'الطلب مش مفهوم' } });
      }
    });
    req.on('error', () => finish({ error: { code: 400, ar: 'الطلب مش مفهوم' } }));
  });
}

const fail = (code, ar, extra = {}) => ({ code, body: { error: ar, ...extra } });
const tooMany = (retryAfter, ar = 'استنى شوية قبل ما تبعت تاني') => ({
  code: 429,
  body: { error: ar, retryable: true, retryAfterSeconds: retryAfter },
  headers: { 'retry-after': String(retryAfter) },
});

/** A temporary password for the admin's reset path: no look-alike characters. */
function temporaryPassword(len = 10) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = crypto.randomBytes(len);
  return [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}

export function createCommentsApi({ store, adminToken = process.env.ADMIN_TOKEN ?? '', ipSalt = process.env.IP_SALT ?? 'korva-comments' } = {}) {
  const limiter = createLimiter();
  const ipHashOf = (req) => short(`${clientIp(req)}:${ipSalt}`);

  const accountOf = (req) => accountFromToken(store, bearerToken(req));

  /** Banned and muted accounts are refused at the door, with a real reason. */
  const gateAccount = (account) => {
    if (account.status === 'banned') {
      return fail(403, 'الرقم ده محظور من التعليق', { banned: true });
    }
    if (account.muted_until && account.muted_until > Date.now()) {
      const secs = Math.ceil((account.muted_until - Date.now()) / 1000);
      return { code: 403, body: { error: 'الرقم ده موقوف مؤقتًا من التعليق', muted: true, retryAfterSeconds: secs }, headers: { 'retry-after': String(secs) } };
    }
    return null;
  };

  /** The ladder: one confirmed offence mutes, the third bans. Defaults, not policy. */
  const strike = (account, note) => {
    store.bumpStrikes(account.id);
    const fresh = store.accountById(account.id);
    const strikes = fresh.strikes;
    if (strikes >= STRIKES.banAfter) {
      store.setAccountStatus(account.id, 'banned', null);
      store.log('ban', account.phone, 'system', note);
      return { banned: true };
    }
    const ms = strikes === 1 ? STRIKES.confirmMuteMs : STRIKES.repeatMuteMs;
    store.setAccountStatus(account.id, 'muted', Date.now() + ms);
    store.log('mute', account.phone, 'system', `${note} (strike ${strikes})`);
    return { mutedMs: ms, strikes };
  };

  // -- routes ---------------------------------------------------------------

  async function signup(req) {
    const { value, error } = await readJson(req);
    if (error) return fail(error.code, error.ar);

    const ip = clientIp(req);
    const ipLimit = limiter.hit(`signup:ip:${ip}`, LIMITS.signupIp);
    if (!ipLimit.ok) return tooMany(ipLimit.retryAfter, 'محاولات كتير من الشبكة دي، استنى شوية');

    const name = validateName(value.name);
    if (!name.ok) return fail(400, name.ar, { field: 'name', code: name.code });

    const phone = normalizePhone(value.phone);
    if (!phone) return fail(400, 'اكتب رقم موبايل صح، مثال 01012345678', { field: 'phone', code: 'phone_invalid' });

    const password = validatePassword(value.password);
    if (!password.ok) return fail(400, password.ar, { field: 'password', code: password.code });

    const question = SECURITY_QUESTIONS.find((q) => q.id === value.question);
    if (!question) return fail(400, 'اختار سؤال أمان من القايمة', { field: 'question', code: 'question_invalid' });
    const answer = normalizeAnswer(value.answer);
    if (answer.length < 2) return fail(400, 'اكتب إجابة سؤال الأمان', { field: 'answer', code: 'answer_short' });

    if (store.accountByPhone(phone)) {
      return fail(409, 'الرقم ده متسجل قبل كده، سجل دخول أو استرجع الباسورد', { field: 'phone', code: 'phone_taken' });
    }

    const pass = hashPassword(String(value.password));
    const secA = hashPassword(answer);
    const account = store.createAccount({
      phone, name: name.value,
      passHash: pass.hash, passSalt: pass.salt,
      secQ: question.id, secAHash: secA.hash, secASalt: secA.salt,
    });
    const session = issueSession(store, account.id);
    store.log('signup', phone, 'user');
    return { code: 201, body: { token: session.token, expiresAt: session.expiresAt, user: publicAccount(account) } };
  }

  async function login(req) {
    const { value, error } = await readJson(req);
    if (error) return fail(error.code, error.ar);

    const ip = clientIp(req);
    const phone = normalizePhone(value.phone);
    const phoneKey = `login:phone:${phone ?? 'bad'}`;
    const ipKey = `login:ip:${ip}`;

    const phoneBlock = limiter.check(phoneKey, LIMITS.loginPhone);
    if (!phoneBlock.ok) return tooMany(phoneBlock.retryAfter, 'محاولات دخول كتير على الرقم ده، استنى ربع ساعة');
    const ipBlock = limiter.check(ipKey, LIMITS.loginIp);
    if (!ipBlock.ok) return tooMany(ipBlock.retryAfter, 'محاولات دخول كتير من الشبكة دي');

    const account = phone ? store.accountByPhone(phone) : null;
    const ok = account && verifyPassword(String(value.password ?? ''), account.pass_hash, account.pass_salt);
    if (!ok) {
      limiter.record(phoneKey, 900_000);
      limiter.record(ipKey, 3_600_000);
      // Same answer for "no such number" and "wrong password": the difference is
      // a list of which numbers have accounts.
      return fail(401, 'الرقم أو الباسورد غلط', { code: 'bad_credentials' });
    }

    limiter.reset(phoneKey);
    store.touchAccount(account.id);
    const session = issueSession(store, account.id);
    return { code: 200, body: { token: session.token, expiresAt: session.expiresAt, user: publicAccount(account) } };
  }

  async function recover(req) {
    const { value, error } = await readJson(req);
    if (error) return fail(error.code, error.ar);

    const phone = normalizePhone(value.phone);
    if (!phone) return fail(400, 'اكتب رقم موبايل صح', { field: 'phone', code: 'phone_invalid' });

    const limit = limiter.hit(`recover:${phone}`, LIMITS.recoverPhone);
    if (!limit.ok) return tooMany(limit.retryAfter, 'محاولات كتير، استنى شوية');

    const account = store.accountByPhone(phone);
    if (!account) return fail(404, 'مفيش حساب بالرقم ده', { code: 'no_account' });

    const password = validatePassword(value.newPassword);
    if (!password.ok) return fail(400, password.ar, { field: 'password', code: password.code });

    const answer = normalizeAnswer(value.answer);
    if (!answer || !verifyPassword(answer, account.sec_a_hash, account.sec_a_salt)) {
      return fail(401, 'الإجابة غلط', { code: 'bad_answer' });
    }

    const pass = hashPassword(String(value.newPassword));
    store.setAccountPassword(account.id, pass.hash, pass.salt);
    // A password change ends every other session: that is the point of it.
    store.deleteSessionsFor(account.id);
    store.log('password_reset', phone, 'user');
    const session = issueSession(store, account.id);
    return { code: 200, body: { token: session.token, expiresAt: session.expiresAt, user: publicAccount(account) } };
  }

  /** The question for a number, so the recover form can show it. */
  function questionFor(url) {
    const phone = normalizePhone(url.searchParams.get('phone'));
    if (!phone) return fail(400, 'اكتب رقم موبايل صح');
    const limit = limiter.check(`recover:q:${phone}`, [[20, 3_600_000]]);
    if (!limit.ok) return tooMany(limit.retryAfter);
    const account = store.accountByPhone(phone);
    if (!account) return fail(404, 'مفيش حساب بالرقم ده', { code: 'no_account' });
    return { code: 200, body: { question: SECURITY_QUESTIONS.find((q) => q.id === account.sec_q)?.ar ?? null } };
  }

  async function postComment(req) {
    const auth = accountOf(req);
    if (!auth) return fail(401, 'سجل دخول الأول', { code: 'auth_required' });
    const gated = gateAccount(auth.account);
    if (gated) return gated;

    const { value, error } = await readJson(req);
    if (error) return fail(error.code, error.ar);

    const matchId = String(value.matchId ?? '').trim();
    if (!/^[A-Za-z0-9_-]{2,48}$/.test(matchId)) return fail(400, 'الماتش مش معروف', { field: 'matchId', code: 'match_invalid' });
    const eventId = value.eventId == null || value.eventId === '' ? null : String(value.eventId).trim();
    if (eventId && !/^[A-Za-z0-9_-]{2,64}$/.test(eventId)) return fail(400, 'الحدث مش معروف', { field: 'eventId', code: 'event_invalid' });

    const body = validateBody(value.body);
    if (!body.ok) return fail(400, body.ar, { field: 'body', code: body.code });

    const ip = clientIp(req);
    const phoneLimit = limiter.hit(`c:phone:${auth.account.phone}`, LIMITS.commentPhone);
    if (!phoneLimit.ok) return tooMany(phoneLimit.retryAfter);
    const ipLimit = limiter.hit(`c:ip:${ip}`, LIMITS.commentIp);
    if (!ipLimit.ok) return tooMany(ipLimit.retryAfter, 'رسايل كتير من الشبكة دي، استنى دقيقة');
    const matchLimit = limiter.hit(`c:match:${matchId}`, LIMITS.commentMatch);
    if (!matchLimit.ok) return tooMany(matchLimit.retryAfter, 'التعليقات على الماتش ده كتير أوي دلوقتي');

    if (store.duplicateWithin(auth.account.id, body.value, DUPLICATE_WINDOW_MS)) {
      return fail(409, 'التعليق ده اتبعت خلاص', { code: 'duplicate' });
    }

    const filtered = filterBody(body.value);
    if (filtered.blocked) {
      limiter.record(`filter:${auth.account.id}`, 600_000);
      const refusals = limiter.count(`filter:${auth.account.id}`, 600_000);
      store.log('filter_refused', auth.account.id, 'system', filtered.term ?? null);
      if (refusals >= LIMITS.filterBurst[0][0]) {
        const until = Date.now() + STRIKES.filterMuteMs;
        store.setAccountStatus(auth.account.id, 'muted', until);
        store.bumpStrikes(auth.account.id);
        return fail(422, 'الكلام ده مش مسموح، والرقم اتعمله إيقاف ربع ساعة', { field: 'body', code: 'profanity', muted: true, retryAfterSeconds: Math.ceil(STRIKES.filterMuteMs / 1000) });
      }
      return fail(422, 'الكلام ده مش مسموح، عدل التعليق وجرب تاني', { field: 'body', code: 'profanity' });
    }

    const comment = store.addComment({
      matchId, eventId,
      accountId: auth.account.id,
      name: auth.account.name,
      body: filtered.body,
      minute: Number.isFinite(Number(value.minute)) ? Number(value.minute) : null,
      eventType: typeof value.eventType === 'string' ? value.eventType.slice(0, 24) : null,
      eventSide: typeof value.eventSide === 'string' ? value.eventSide.slice(0, 8) : null,
      eventPlayer: typeof value.eventPlayer === 'string' ? value.eventPlayer.slice(0, 60) : null,
      ipHash: ipHashOf(req),
    });

    return {
      code: 201,
      body: { comment: publicComment(comment, { viewerId: auth.account.id }), masked: filtered.masked },
    };
  }

  function listComments(req, url) {
    const matchId = String(url.searchParams.get('match') ?? '').trim();
    if (!/^[A-Za-z0-9_-]{2,48}$/.test(matchId)) return fail(400, 'الماتش مش معروف');
    const eventId = url.searchParams.get('event');
    const since = Number(url.searchParams.get('since') ?? 0);
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 50) || 50, 1), 200);

    const read = limiter.hit(`read:ip:${clientIp(req)}`, [[120, 60_000]]);
    if (!read.ok) return tooMany(read.retryAfter);

    const viewer = accountOf(req)?.account ?? null;
    const rows = store.feed({
      matchId,
      eventId: eventId === null ? null : String(eventId),
      since: Number.isFinite(since) ? since : 0,
      limit,
      viewerId: viewer?.id ?? null,
    });
    const comments = rows.map((r) => publicComment(r, { viewerId: viewer?.id ?? null }));
    const cursor = comments.length ? comments[comments.length - 1].createdAt : since;
    return { code: 200, body: { comments, cursor, count: comments.length } };
  }

  function summary(url) {
    const matchId = String(url.searchParams.get('match') ?? '').trim();
    if (!/^[A-Za-z0-9_-]{2,48}$/.test(matchId)) return fail(400, 'الماتش مش معروف');
    const byEvent = {};
    for (const row of store.byEvent(matchId)) byEvent[row.event_id ?? 'match'] = row.n;
    return { code: 200, body: { matchId, total: store.matchCount(matchId), byEvent } };
  }

  function report(req, commentId) {
    const auth = accountOf(req);
    if (!auth) return fail(401, 'سجل دخول الأول', { code: 'auth_required' });
    const gated = gateAccount(auth.account);
    if (gated) return gated;

    const limit = limiter.hit(`report:${auth.account.id}`, LIMITS.reportAccount);
    if (!limit.ok) return tooMany(limit.retryAfter, 'تبليغات كتير، استنى شوية');

    const comment = store.comment(commentId);
    if (!comment || comment.status === 'deleted') return fail(404, 'التعليق مش موجود');
    if (comment.account_id === auth.account.id) return fail(400, 'مش ممكن تبلغ عن تعليقك');

    const { added, count } = store.addReport(commentId, auth.account.id);
    let hidden = comment.status === 'hidden';
    if (added && count >= AUTO_HIDE_REPORTS && comment.status === 'visible') {
      store.setCommentStatus(commentId, 'hidden', 'reports');
      store.log('auto_hide', commentId, 'system', `${count} reports`);
      hidden = true;
    }
    return { code: 200, body: { reported: true, alreadyReported: !added, reports: count, hidden } };
  }

  // -- admin ----------------------------------------------------------------

  function adminAllowed(req) {
    if (!adminToken) return { code: 503, body: { error: 'لوحة الإدارة مش مفعّلة على السيرفر (ADMIN_TOKEN مش متظبط)' } };
    const given = String(req.headers['x-admin-token'] ?? '');
    const a = Buffer.from(sha(given), 'hex');
    const b = Buffer.from(sha(adminToken), 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return fail(403, 'مش مسموح');
    return null;
  }

  async function admin(req, url) {
    const denied = adminAllowed(req);
    if (denied) return denied;

    if (req.method === 'GET' && url.pathname === '/api/admin/queue') {
      const limit = Math.min(Number(url.searchParams.get('limit') ?? 100) || 100, 200);
      return { code: 200, body: { comments: store.queue(limit).map((r) => adminComment(r)) } };
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/recent') {
      const limit = Math.min(Number(url.searchParams.get('limit') ?? 50) || 50, 200);
      return { code: 200, body: { comments: store.recent(limit).map((r) => adminComment(r)) } };
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/log') {
      return { code: 200, body: { log: store.logTail(50) } };
    }

    const commentAction = /^\/api\/admin\/comment\/([A-Za-z0-9_]+)\/(hide|show|delete|ban)$/.exec(url.pathname);
    if (req.method === 'POST' && commentAction) {
      const [, id, action] = commentAction;
      const comment = store.comment(id);
      if (!comment) return fail(404, 'التعليق مش موجود');
      const author = store.accountById(comment.account_id);

      if (action === 'hide' || action === 'show') {
        const status = action === 'hide' ? 'hidden' : 'visible';
        store.setCommentStatus(id, status, action === 'hide' ? 'admin' : null);
        store.log(action, id, 'admin');
        // Hiding a comment by hand is a confirmed offence, so it counts.
        if (action === 'hide' && author) strike(author, `comment ${id} hidden by admin`);
        return { code: 200, body: { comment: adminComment(store.comment(id)) } };
      }
      if (action === 'delete') {
        store.setCommentStatus(id, 'deleted', 'admin');
        store.log('delete', id, 'admin');
        return { code: 200, body: { comment: adminComment(store.comment(id)) } };
      }
      // ban: one tap does both jobs, because a complaint is what he reacts to.
      store.setCommentStatus(id, 'hidden', 'admin-ban');
      store.log('ban', author?.phone ?? '?', 'admin', `comment ${id}`);
      if (author) store.setAccountStatus(author.id, 'banned', null);
      return { code: 200, body: { comment: adminComment(store.comment(id)), banned: author ? maskPhone(author.phone) : null } };
    }

    if (req.method === 'POST' && url.pathname === '/api/admin/account') {
      const { value, error } = await readJson(req);
      if (error) return fail(error.code, error.ar);
      const phone = normalizePhone(value.phone);
      if (!phone) return fail(400, 'رقم غلط');
      const account = store.accountByPhone(phone);
      if (!account) return fail(404, 'مفيش حساب بالرقم ده');
      const action = String(value.action ?? '');

      if (action === 'ban') {
        store.setAccountStatus(account.id, 'banned', null);
        store.log('ban', phone, 'admin');
        return { code: 200, body: { account: publicAccount(store.accountById(account.id)) } };
      }
      if (action === 'unban') {
        store.setAccountStatus(account.id, 'active', null);
        store.log('unban', phone, 'admin');
        return { code: 200, body: { account: publicAccount(store.accountById(account.id)) } };
      }
      if (action === 'mute') {
        const minutes = Math.min(Math.max(Number(value.minutes ?? 60) || 60, 1), 60 * 24 * 30);
        store.setAccountStatus(account.id, 'muted', Date.now() + minutes * 60_000);
        store.log('mute', phone, 'admin', `${minutes} min`);
        return { code: 200, body: { account: publicAccount(store.accountById(account.id)) } };
      }
      if (action === 'reset-password') {
        // The documented way back in when the answer is forgotten: Ahmed reads
        // this password to the person. It is returned once and never stored in
        // readable form.
        const temp = temporaryPassword();
        const pass = hashPassword(temp);
        store.setAccountPassword(account.id, pass.hash, pass.salt);
        store.deleteSessionsFor(account.id);
        store.log('admin_reset', phone, 'admin');
        return { code: 200, body: { temporaryPassword: temp, account: publicAccount(store.accountById(account.id)) } };
      }
      return fail(400, 'إجراء مش معروف');
    }

    return fail(404, 'not found');
  }

  function adminComment(row) {
    const author = store.accountById(row.account_id);
    return {
      id: row.id,
      matchId: row.match_id,
      eventId: row.event_id,
      name: row.name_snapshot,
      body: row.body,
      createdAt: row.created_at,
      status: row.status,
      hiddenReason: row.hidden_reason ?? null,
      reports: row.reports ?? store.reportsFor(row.id),
      // The admin gets the number itself: a masked one cannot be banned, and
      // this payload only leaves the server behind ADMIN_TOKEN.
      phone: author?.phone ?? null,
      phoneMasked: author ? maskPhone(author.phone) : null,
      authorStatus: author?.status ?? null,
      event: row.event_id ? { minute: row.minute, type: row.event_type, side: row.event_side, player: row.event_player } : null,
    };
  }

  // -- the router -----------------------------------------------------------

  async function handle(req, res, url) {
    const p = url.pathname;

    if (req.method === 'POST' && p === '/api/auth/signup') return signup(req);
    if (req.method === 'POST' && p === '/api/auth/login') return login(req);
    if (req.method === 'POST' && p === '/api/auth/recover') return recover(req);
    if (req.method === 'GET' && p === '/api/auth/question') return questionFor(url);
    if (req.method === 'POST' && p === '/api/auth/logout') {
      const auth = accountOf(req);
      if (auth) store.deleteSession(auth.tokenHash);
      return { code: 200, body: { ok: true } };
    }

    if (req.method === 'GET' && p === '/api/me') {
      const auth = accountOf(req);
      if (!auth) return fail(401, 'سجل دخول الأول', { code: 'auth_required' });
      return { code: 200, body: { user: publicAccount(auth.account) } };
    }

    if (req.method === 'POST' && p === '/api/comments') return postComment(req);
    if (req.method === 'GET' && p === '/api/comments') return listComments(req, url);
    if (req.method === 'GET' && p === '/api/comments/summary') return summary(url);

    const reportMatch = /^\/api\/comments\/([A-Za-z0-9_]+)\/report$/.exec(p);
    if (req.method === 'POST' && reportMatch) return report(req, reportMatch[1]);

    if (p.startsWith('/api/admin/')) return admin(req, url);

    return null;
  }

  return { handle, limiter, store };
}
