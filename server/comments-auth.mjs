/**
 * Accounts: a phone number, a password, and a display name.
 *
 * There is no verification code. That decision was made on cost, and it has a
 * consequence that the code must not paper over: the phone is a handle the
 * person typed, not a fact anyone proved. What the password does is make the
 * account theirs once it exists. Nothing here should ever treat the number as
 * ownership of the phone line.
 *
 * Passwords are hashed with scrypt from node:crypto, one salt per password,
 * and compared in constant time. No plaintext password is stored, logged, or
 * returned by any function in this file.
 */
import crypto from 'node:crypto';

/** scrypt at 2^14 is ~50ms here: slow enough to be a cost, fast enough to log in. */
const SCRYPT = { N: 16_384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_BYTES = 64;
const SESSION_DAYS = 30;

export const PASSWORD_MIN = 8;
export const PASSWORD_MAX = 200;

/** The questions offered at signup. Fixed, so recovery is one tap, not typing. */
export const SECURITY_QUESTIONS = [
  { id: 'school', ar: 'اسم مدرستك الابتدائية؟' },
  { id: 'city', ar: 'المدينة اللي اتولدت فيها؟' },
  { id: 'friend', ar: 'اسم أقرب صاحب ليك في الطفولة؟' },
  { id: 'team', ar: 'اسم أول فريق شجعت؟' },
  { id: 'street', ar: 'اسم الشارع اللي سكنت فيه زمان؟' },
];

function hash(secret, saltHex) {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : crypto.randomBytes(16);
  const key = crypto.scryptSync(secret, salt, KEY_BYTES, SCRYPT);
  return { hash: key.toString('hex'), salt: salt.toString('hex') };
}

function matches(secret, hashHex, saltHex) {
  if (!hashHex || !saltHex) return false;
  const key = crypto.scryptSync(secret, Buffer.from(saltHex, 'hex'), KEY_BYTES, SCRYPT);
  const known = Buffer.from(hashHex, 'hex');
  return known.length === key.length && crypto.timingSafeEqual(known, key);
}

export const hashPassword = (password) => hash(password);
export const verifyPassword = (password, hashHex, saltHex) => matches(password, hashHex, saltHex);

/** Answers are compared the way a person answers them: folded and spaced out. */
export function normalizeAnswer(answer) {
  return String(answer ?? '')
    .normalize('NFKC')
    .replace(/[\u0610-\u061A\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/[ىي]/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * An Egyptian number in any of the shapes people type, as +20 E.164.
 *
 *   01012345678 -> +201012345678
 *   +20 101 234 5678 -> +201012345678
 *   00201012345678 -> +201012345678
 *
 * A number from another country is accepted when it already carries its country
 * code, because a fan abroad is still a reader. Returns null for anything that
 * is not a plausible number, so a typo is refused at the door rather than
 * becoming an account nobody can be reached at.
 */
export function normalizePhone(input) {
  let raw = String(input ?? '').trim().replace(/[\s\-().]/g, '');
  if (!raw) return null;
  if (raw.startsWith('00')) raw = `+${raw.slice(2)}`;
  if (raw.startsWith('+')) {
    const digits = raw.slice(1);
    if (!/^\d{8,15}$/.test(digits)) return null;
    return `+${digits}`;
  }
  if (!/^\d{6,15}$/.test(raw)) return null;
  // Local Egyptian form: 01xxxxxxxxx
  if (raw.startsWith('01') && raw.length === 11) return `+20${raw.slice(1)}`;
  // 1xxxxxxxxx without the trunk zero
  if (raw.startsWith('1') && raw.length === 10) return `+20${raw}`;
  // 201xxxxxxxxx without the plus
  if (raw.startsWith('20') && raw.length === 12) return `+${raw}`;
  return null;
}

/** 010****7007: enough for the owner to recognise, not enough to hand out. */
export function maskPhone(phone) {
  const p = String(phone ?? '');
  if (p.length < 6) return '****';
  return `${p.slice(0, p.length - 8)}${'*'.repeat(4)}${p.slice(-4)}`;
}

export function validatePassword(password) {
  const p = String(password ?? '');
  if (p.length < PASSWORD_MIN) return { ok: false, code: 'password_short', ar: `الباسورد لازم ${PASSWORD_MIN} حروف على الأقل` };
  if (p.length > PASSWORD_MAX) return { ok: false, code: 'password_long', ar: 'الباسورد طويل أوي' };
  if (/^(\d)\1+$/.test(p)) return { ok: false, code: 'password_weak', ar: 'الباسورد ضعيف، خليه حروف وأرقام' };
  if (/^(12345678|123456789|password|qwertyui|11111111)$/i.test(p)) {
    return { ok: false, code: 'password_weak', ar: 'الباسورد ده معروف، اختار حاجة تانية' };
  }
  return { ok: true };
}

/** A display name that is a name, not a paragraph or a script tag. */
export function validateName(name) {
  const n = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (n.length < 2) return { ok: false, code: 'name_short', ar: 'اكتب اسمك (حرفين على الأقل)' };
  if (n.length > 30) return { ok: false, code: 'name_long', ar: 'الاسم طويل أوي، 30 حرف بالكتير' };
  if (!/^[\p{L}\p{N} _.\-']+$/u.test(n)) return { ok: false, code: 'name_chars', ar: 'الاسم فيه حروف مش مسموحة' };
  return { ok: true, value: n };
}

/** A comment body: short, readable, and free of the characters that break a list. */
export function validateBody(body) {
  const raw = String(body ?? '').replace(/\r\n/g, '\n');
  // Control characters would let a comment redraw the row it sits in.
  const clean = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  if (clean.length < 1) return { ok: false, code: 'body_empty', ar: 'اكتب تعليق الأول' };
  if (clean.length > 280) return { ok: false, code: 'body_long', ar: 'التعليق 280 حرف بالكتير' };
  if (clean.split('\n').length > 5) return { ok: false, code: 'body_lines', ar: 'التعليق طويل أوي، اختصره' };
  return { ok: true, value: clean };
}

const newToken = () => crypto.randomBytes(32).toString('base64url');
export const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

/** Issue a session and hand back the token. Only its hash is stored. */
export async function issueSession(store, accountId) {
  const token = newToken();
  await store.createSession(accountId, hashToken(token));
  return { token, expiresAt: Date.now() + SESSION_DAYS * 24 * 3_600_000 };
}

/** The account behind a Bearer token, or null. Touches the session's last use. */
export async function accountFromToken(store, token) {
  if (!token) return null;
  const tokenHash = hashToken(token);
  const session = await store.session(tokenHash);
  if (!session) return null;
  if (Date.now() - session.created_at > SESSION_DAYS * 24 * 3_600_000) {
    await store.deleteSession(tokenHash);
    return null;
  }
  const account = await store.accountById(session.account_id);
  if (!account) return null;
  await store.touchSession(tokenHash);
  return { account, tokenHash };
}

export function bearerToken(req) {
  const header = String(req.headers.authorization ?? '');
  const m = /^Bearer\s+(.+)$/i.exec(header);
  return m ? m[1].trim() : null;
}

/** What a client may know about the signed-in account. The phone stays masked. */
export function publicAccount(account) {
  return {
    id: account.id,
    name: account.name,
    phoneMasked: maskPhone(account.phone),
    status: account.status,
    mutedUntil: account.muted_until ?? null,
    question: SECURITY_QUESTIONS.find((q) => q.id === account.sec_q)?.ar ?? null,
    createdAt: account.created_at,
  };
}
