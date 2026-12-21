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

export function createCommentsApi({ store, adminToken = process.env.ADMIN_TOKEN ?? '', ipSalt = process.env.IP_SALT ?? 'korva-comments', kickoffFor = null } = {}) {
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
  const strike = async (account, note) => {
    await store.bumpStrikes(account.id);
    const fresh = await store.accountById(account.id);
    const strikes = fresh.strikes;
    if (strikes >= STRIKES.banAfter) {
      await store.setAccountStatus(account.id, 'banned', null);
      await store.log('ban', account.phone, 'system', note);
      return { banned: true };
    }
    const ms = strikes === 1 ? STRIKES.confirmMuteMs : STRIKES.repeatMuteMs;
    await store.setAccountStatus(account.id, 'muted', Date.now() + ms);
    await store.log('mute', account.phone, 'system', `${note} (strike ${strikes})`);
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

    if (await store.accountByPhone(phone)) {
      return fail(409, 'الرقم ده متسجل قبل كده، سجل دخول أو استرجع الباسورد', { field: 'phone', code: 'phone_taken' });
    }

    const pass = hashPassword(String(value.password));
    const secA = hashPassword(answer);
    const account = await store.createAccount({
      phone, name: name.value,
      passHash: pass.hash, passSalt: pass.salt,
      secQ: question.id, secAHash: secA.hash, secASalt: secA.salt,
    });
    const session = await issueSession(store, account.id);
    await store.log('signup', phone, 'user');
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

    const account = phone ? await store.accountByPhone(phone) : null;
    const ok = account && verifyPassword(String(value.password ?? ''), account.pass_hash, account.pass_salt);
    if (!ok) {
      limiter.record(phoneKey, 900_000);
      limiter.record(ipKey, 3_600_000);
      // Same answer for "no such number" and "wrong password": the difference is
      // a list of which numbers have accounts.
      return fail(401, 'الرقم أو الباسورد غلط', { code: 'bad_credentials' });
    }

    limiter.reset(phoneKey);
    await store.touchAccount(account.id);
    const session = await issueSession(store, account.id);
    return { code: 200, body: { token: session.token, expiresAt: session.expiresAt, user: publicAccount(account) } };
  }

  async function recover(req) {
    const { value, error } = await readJson(req);
    if (error) return fail(error.code, error.ar);

    const phone = normalizePhone(value.phone);
    if (!phone) return fail(400, 'اكتب رقم موبايل صح', { field: 'phone', code: 'phone_invalid' });

    const limit = limiter.hit(`recover:${phone}`, LIMITS.recoverPhone);
    if (!limit.ok) return tooMany(limit.retryAfter, 'محاولات كتير، استنى شوية');

    const account = await store.accountByPhone(phone);
    if (!account) return fail(404, 'مفيش حساب بالرقم ده', { code: 'no_account' });

    const password = validatePassword(value.newPassword);
    if (!password.ok) return fail(400, password.ar, { field: 'password', code: password.code });

    const answer = normalizeAnswer(value.answer);
    if (!answer || !verifyPassword(answer, account.sec_a_hash, account.sec_a_salt)) {
      return fail(401, 'الإجابة غلط', { code: 'bad_answer' });
    }

    const pass = hashPassword(String(value.newPassword));
    await store.setAccountPassword(account.id, pass.hash, pass.salt);
    // A password change ends every other session: that is the point of it.
    await store.deleteSessionsFor(account.id);
    await store.log('password_reset', phone, 'user');
    const session = await issueSession(store, account.id);
    return { code: 200, body: { token: session.token, expiresAt: session.expiresAt, user: publicAccount(account) } };
  }

  /** The question for a number, so the recover form can show it. */
  async function questionFor(url) {
    const phone = normalizePhone(url.searchParams.get('phone'));
    if (!phone) return fail(400, 'اكتب رقم موبايل صح');
    const limit = limiter.check(`recover:q:${phone}`, [[20, 3_600_000]]);
    if (!limit.ok) return tooMany(limit.retryAfter);
    const account = await store.accountByPhone(phone);
    if (!account) return fail(404, 'مفيش حساب بالرقم ده', { code: 'no_account' });
    return { code: 200, body: { question: SECURITY_QUESTIONS.find((q) => q.id === account.sec_q)?.ar ?? null } };
  }

  async function postComment(req) {
    const auth = await accountOf(req);
    if (!auth) return fail(401, 'سجل دخول الأول', { code: 'auth_required' });
    const gated = await gateAccount(auth.account);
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

    if (await store.duplicateWithin(auth.account.id, body.value, DUPLICATE_WINDOW_MS)) {
      return fail(409, 'التعليق ده اتبعت خلاص', { code: 'duplicate' });
    }

    const filtered = filterBody(body.value);
    if (filtered.blocked) {
      limiter.record(`filter:${auth.account.id}`, 600_000);
      const refusals = limiter.count(`filter:${auth.account.id}`, 600_000);
      await store.log('filter_refused', auth.account.id, 'system', filtered.term ?? null);
      if (refusals >= LIMITS.filterBurst[0][0]) {
        const until = Date.now() + STRIKES.filterMuteMs;
        await store.setAccountStatus(auth.account.id, 'muted', until);
        await store.bumpStrikes(auth.account.id);
        return fail(422, 'الكلام ده مش مسموح، والرقم اتعمله إيقاف ربع ساعة', { field: 'body', code: 'profanity', muted: true, retryAfterSeconds: Math.ceil(STRIKES.filterMuteMs / 1000) });
      }
      return fail(422, 'الكلام ده مش مسموح، عدل التعليق وجرب تاني', { field: 'body', code: 'profanity' });
    }

    const comment = await store.addComment({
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

  async function listComments(req, url) {
    const matchId = String(url.searchParams.get('match') ?? '').trim();
    if (!/^[A-Za-z0-9_-]{2,48}$/.test(matchId)) return fail(400, 'الماتش مش معروف');
    const eventId = url.searchParams.get('event');
    const since = Number(url.searchParams.get('since') ?? 0);
    const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 50) || 50, 1), 200);

    const read = limiter.hit(`read:ip:${clientIp(req)}`, [[120, 60_000]]);
    if (!read.ok) return tooMany(read.retryAfter);

    const viewer = (await accountOf(req))?.account ?? null;
    const rows = await store.feed({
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

  async function summary(url) {
    const matchId = String(url.searchParams.get('match') ?? '').trim();
    if (!/^[A-Za-z0-9_-]{2,48}$/.test(matchId)) return fail(400, 'الماتش مش معروف');
    const byEvent = {};
    for (const row of await store.byEvent(matchId)) byEvent[row.event_id ?? 'match'] = row.n;
    return { code: 200, body: { matchId, total: await store.matchCount(matchId), byEvent } };
  }

  async function report(req, commentId) {
    const auth = await accountOf(req);
    if (!auth) return fail(401, 'سجل دخول الأول', { code: 'auth_required' });
    const gated = await gateAccount(auth.account);
    if (gated) return gated;

    const limit = limiter.hit(`report:${auth.account.id}`, LIMITS.reportAccount);
    if (!limit.ok) return tooMany(limit.retryAfter, 'تبليغات كتير، استنى شوية');

    const comment = await store.comment(commentId);
    if (!comment || comment.status === 'deleted') return fail(404, 'التعليق مش موجود');
    if (comment.account_id === auth.account.id) return fail(400, 'مش ممكن تبلغ عن تعليقك');

    const { added, count } = await store.addReport(commentId, auth.account.id);
    let hidden = comment.status === 'hidden';
    if (added && count >= AUTO_HIDE_REPORTS && comment.status === 'visible') {
      await store.setCommentStatus(commentId, 'hidden', 'reports');
      await store.log('auto_hide', commentId, 'system', `${count} reports`);
      hidden = true;
    }
    return { code: 200, body: { reported: true, alreadyReported: !added, reports: count, hidden } };
  }

  // -- reactions ------------------------------------------------------------

  /**
   * One reaction per account per comment: like, dislike, or nothing.
   *
   * Switching is a change, not a second vote, and tapping the same one again
   * removes it. The answer carries the counts and the caller's own reaction so
   * the row updates without a second request, and carries nobody else's name:
   * who disliked a comment is not a thing this server tells anyone.
   */
  async function react(req, commentId) {
    const auth = await accountOf(req);
    if (!auth) return fail(401, 'سجل دخول الأول', { code: 'auth_required' });
    if (auth.account.status === 'banned') return fail(403, 'الرقم ده محظور من التعليق', { banned: true });

    const limit = limiter.hit(`react:${auth.account.id}`, LIMITS.reactionAccount);
    if (!limit.ok) return tooMany(limit.retryAfter, 'تفاعلات كتير، استنى شوية');

    const { value, error } = await readJson(req);
    if (error) return fail(error.code, error.ar);
    const kind = value.kind === null || value.kind === undefined ? null : String(value.kind);
    if (kind !== null && kind !== 'like' && kind !== 'dislike') {
      return fail(400, 'تفاعل مش معروف', { field: 'kind', code: 'kind_invalid' });
    }

    const comment = await store.comment(commentId);
    // A hidden or deleted comment takes no votes: a reaction on something nobody
    // can read is a count waiting to be wrong.
    if (!comment || comment.status !== 'visible') return fail(404, 'التعليق مش موجود', { code: 'comment_gone' });

    const reactions = await store.setReaction(commentId, auth.account.id, kind);
    return { code: 200, body: { id: commentId, reactions } };
  }

  // -- predictions ----------------------------------------------------------

  /**
   * Percentages that always add to 100.
   *
   * Three equal shares of 100 cannot all be whole numbers, so the leftover
   * points go to the largest remainders, largest first. Without that the three
   * numbers read 33, 33, 33 and someone adds them up.
   */
  const splitPercent = (counts) => {
    const total = counts.home + counts.draw + counts.away;
    if (!total) return { homeWin: 0, draw: 0, awayWin: 0 };
    const raw = [counts.home / total * 100, counts.draw / total * 100, counts.away / total * 100];
    const whole = raw.map((v) => Math.floor(v));
    let rest = 100 - whole.reduce((a, b) => a + b, 0);
    const byRemainder = raw
      .map((v, i) => ({ i, frac: v - Math.floor(v) }))
      .sort((a, b) => b.frac - a.frac || a.i - b.i);
    for (let k = 0; rest > 0; k += 1, rest -= 1) whole[byRemainder[k % 3].i] += 1;
    return { homeWin: whole[0], draw: whole[1], awayWin: whole[2] };
  };

  /**
   * When the match starts, from the server's own copy of the feed first.
   *
   * The day cache and the match cache are what the app has already read, so the
   * kickoff usually comes from there. Only when neither holds the fixture does
   * the client's value get used, and even then the earliest one seen is kept.
   */
  const kickoffOf = async (matchId, fromClient) => {
    let fromServer = null;
    try {
      if (typeof kickoffFor === 'function') fromServer = kickoffFor(matchId) ?? null;
    } catch { fromServer = null; }
    const known = fromServer ?? await store.lockFor(matchId) ?? null;
    const clientMs = fromClient == null ? null : Date.parse(String(fromClient));
    const client = Number.isFinite(clientMs) ? clientMs : null;
    if (known && client) return Math.min(known, client);
    return known ?? client;
  };

  const predictionSummary = async (matchId, viewerId = null, kickoffAt = undefined) => {
    const rows = await store.predictions(matchId);
    const counts = { home: 0, draw: 0, away: 0 };
    for (const r of rows) {
      if (r.home > r.away) counts.home += 1;
      else if (r.home === r.away) counts.draw += 1;
      else counts.away += 1;
    }
    const pct = splitPercent(counts);
    const kickoff = kickoffAt === undefined ? await store.lockFor(matchId) : kickoffAt;
    const mineRow = viewerId ? await store.prediction(matchId, viewerId) : null;
    return {
      matchId,
      // The count goes out with the percentages, always, even when it is two:
      // a small sample is the client's to describe, not ours to hide.
      total: rows.length,
      homeWin: { count: counts.home, pct: pct.homeWin },
      draw: { count: counts.draw, pct: pct.draw },
      awayWin: { count: counts.away, pct: pct.awayWin },
      kickoff: kickoff ? new Date(kickoff).toISOString() : null,
      locked: kickoff ? Date.now() >= kickoff : false,
      // The caller's own pick, never anyone else's.
      mine: mineRow ? { home: mineRow.home, away: mineRow.away } : null,
    };
  };

  async function predict(req) {
    const auth = await accountOf(req);
    if (!auth) return fail(401, 'سجل دخول الأول', { code: 'auth_required' });
    if (auth.account.status === 'banned') return fail(403, 'الرقم ده محظور من التعليق', { banned: true });

    const limit = limiter.hit(`predict:${auth.account.id}`, LIMITS.predictAccount);
    if (!limit.ok) return tooMany(limit.retryAfter, 'توقعات كتير، استنى شوية');

    const { value, error } = await readJson(req);
    if (error) return fail(error.code, error.ar);

    const matchId = String(value.matchId ?? '').trim();
    if (!/^[A-Za-z0-9_-]{2,48}$/.test(matchId)) return fail(400, 'الماتش مش معروف', { field: 'matchId', code: 'match_invalid' });

    const goal = (v) => (Number.isInteger(Number(v)) && Number(v) >= 0 && Number(v) <= 99 ? Number(v) : null);
    const home = goal(value.home);
    const away = goal(value.away);
    if (home === null || away === null) return fail(400, 'اكتب نتيجة صحيحة من 0 لـ 99', { field: 'score', code: 'score_invalid' });

    const kickoffAt = await kickoffOf(matchId, value.kickoff);
    if (kickoffAt != null && Date.now() >= kickoffAt) {
      // Remember the kickoff even though nothing was stored: the page reads the
      // lock from here next time and stops offering a form that cannot work.
      await store.recordLock(matchId, kickoffAt);
      return fail(409, 'الماتش بدأ، التوقع اتقفل', {
        code: 'locked',
        kickoff: new Date(kickoffAt).toISOString(),
        summary: await predictionSummary(matchId, auth.account.id, kickoffAt),
      });
    }

    const saved = await store.savePrediction({ matchId, accountId: auth.account.id, home, away, kickoffAt });
    return {
      code: 200,
      body: {
        prediction: { home: saved.home, away: saved.away, updatedAt: saved.updated_at },
        summary: await predictionSummary(matchId, auth.account.id),
      },
    };
  }

  async function predictionsSummary(req, url) {
    const matchId = String(url.searchParams.get('match') ?? '').trim();
    if (!/^[A-Za-z0-9_-]{2,48}$/.test(matchId)) return fail(400, 'الماتش مش معروف');
    const read = limiter.hit(`read:ip:${clientIp(req)}`, [[120, 60_000]]);
    if (!read.ok) return tooMany(read.retryAfter);
    const viewer = (await accountOf(req))?.account ?? null;
    // Resolve the kickoff here too, so a finished match reads as closed before
    // anyone taps save rather than after.
    return { code: 200, body: await predictionSummary(matchId, viewer?.id ?? null, await kickoffOf(matchId, null)) };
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
      return { code: 200, body: { comments: await Promise.all((await store.queue(limit)).map((r) => adminComment(r))) } };
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/recent') {
      const limit = Math.min(Number(url.searchParams.get('limit') ?? 50) || 50, 200);
      return { code: 200, body: { comments: await Promise.all((await store.recent(limit)).map((r) => adminComment(r))) } };
    }
    if (req.method === 'GET' && url.pathname === '/api/admin/log') {
      return { code: 200, body: { log: await store.logTail(50) } };
    }

    const commentAction = /^\/api\/admin\/comment\/([A-Za-z0-9_]+)\/(hide|show|delete|ban)$/.exec(url.pathname);
    if (req.method === 'POST' && commentAction) {
      const [, id, action] = commentAction;
      const comment = await store.comment(id);
      if (!comment) return fail(404, 'التعليق مش موجود');
      const author = await store.accountById(comment.account_id);

      if (action === 'hide' || action === 'show') {
        const status = action === 'hide' ? 'hidden' : 'visible';
        await store.setCommentStatus(id, status, action === 'hide' ? 'admin' : null);
        await store.log(action, id, 'admin');
        // Hiding a comment by hand is a confirmed offence, so it counts.
        if (action === 'hide' && author) await strike(author, `comment ${id} hidden by admin`);
        return { code: 200, body: { comment: await adminComment(await store.comment(id)) } };
      }
      if (action === 'delete') {
        await store.setCommentStatus(id, 'deleted', 'admin');
        await store.log('delete', id, 'admin');
        return { code: 200, body: { comment: await adminComment(await store.comment(id)) } };
      }
      // ban: one tap does both jobs, because a complaint is what he reacts to.
      await store.setCommentStatus(id, 'hidden', 'admin-ban');
      await store.log('ban', author?.phone ?? '?', 'admin', `comment ${id}`);
      if (author) await store.setAccountStatus(author.id, 'banned', null);
      return { code: 200, body: { comment: await adminComment(await store.comment(id)), banned: author ? maskPhone(author.phone) : null } };
    }

    if (req.method === 'POST' && url.pathname === '/api/admin/account') {
      const { value, error } = await readJson(req);
      if (error) return fail(error.code, error.ar);
      const phone = normalizePhone(value.phone);
      if (!phone) return fail(400, 'رقم غلط');
      const account = await store.accountByPhone(phone);
      if (!account) return fail(404, 'مفيش حساب بالرقم ده');
      const action = String(value.action ?? '');

      if (action === 'ban') {
        await store.setAccountStatus(account.id, 'banned', null);
        await store.log('ban', phone, 'admin');
        return { code: 200, body: { account: publicAccount(await store.accountById(account.id)) } };
      }
      if (action === 'unban') {
        await store.setAccountStatus(account.id, 'active', null);
        await store.log('unban', phone, 'admin');
        return { code: 200, body: { account: publicAccount(await store.accountById(account.id)) } };
      }
      if (action === 'mute') {
        const minutes = Math.min(Math.max(Number(value.minutes ?? 60) || 60, 1), 60 * 24 * 30);
        await store.setAccountStatus(account.id, 'muted', Date.now() + minutes * 60_000);
        await store.log('mute', phone, 'admin', `${minutes} min`);
        return { code: 200, body: { account: publicAccount(await store.accountById(account.id)) } };
      }
      if (action === 'reset-password') {
        // The documented way back in when the answer is forgotten: Ahmed reads
        // this password to the person. It is returned once and never stored in
        // readable form.
        const temp = temporaryPassword();
        const pass = hashPassword(temp);
        await store.setAccountPassword(account.id, pass.hash, pass.salt);
        await store.deleteSessionsFor(account.id);
        await store.log('admin_reset', phone, 'admin');
        return { code: 200, body: { temporaryPassword: temp, account: publicAccount(await store.accountById(account.id)) } };
      }
      return fail(400, 'إجراء مش معروف');
    }

    return fail(404, 'not found');
  }

  async function adminComment(row) {
    const author = await store.accountById(row.account_id);
    return {
      id: row.id,
      matchId: row.match_id,
      eventId: row.event_id,
      name: row.name_snapshot,
      body: row.body,
      createdAt: row.created_at,
      status: row.status,
      hiddenReason: row.hidden_reason ?? null,
      reports: row.reports ?? await store.reportsFor(row.id),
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
      const auth = await accountOf(req);
      if (auth) await store.deleteSession(auth.tokenHash);
      return { code: 200, body: { ok: true } };
    }

    if (req.method === 'GET' && p === '/api/me') {
      const auth = await accountOf(req);
      if (!auth) return fail(401, 'سجل دخول الأول', { code: 'auth_required' });
      return { code: 200, body: { user: publicAccount(auth.account) } };
    }

    if (req.method === 'POST' && p === '/api/comments') return postComment(req);
    if (req.method === 'GET' && p === '/api/comments') return listComments(req, url);
    if (req.method === 'GET' && p === '/api/comments/summary') return summary(url);

    const reportMatch = /^\/api\/comments\/([A-Za-z0-9_]+)\/report$/.exec(p);
    if (req.method === 'POST' && reportMatch) return report(req, reportMatch[1]);

    const reactionMatch = /^\/api\/comments\/([A-Za-z0-9_]+)\/reaction$/.exec(p);
    if (req.method === 'POST' && reactionMatch) return react(req, reactionMatch[1]);

    if (req.method === 'POST' && p === '/api/predictions') return predict(req);
    if (req.method === 'GET' && p === '/api/predictions/summary') return predictionsSummary(req, url);

    if (p.startsWith('/api/admin/')) return admin(req, url);

    return null;
  }

  return { handle, limiter, store };
}
