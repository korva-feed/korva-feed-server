/**
 * The same store, on Postgres.
 *
 * Why this file exists: on the Render free plan the filesystem is ephemeral, so
 * the SQLite store loses every thread on a redeploy, a restart or a spin-down.
 * This one keeps the comments, the reactions and the predictions in a hosted
 * database instead.
 *
 * It answers with the same method names and the same row shapes as
 * comments-store.mjs, with one difference that has to be respected by the
 * caller: every method returns a promise. A network database cannot answer
 * synchronously. The API layer awaits both stores, which costs nothing on the
 * SQLite side because awaiting a plain value is legal.
 *
 * Mapping from the SQLite text, for anyone reading the two side by side:
 *   ? placeholders            -> $1..$n
 *   INTEGER millisecond times -> bigint, returned as a string, converted here
 *   INSERT OR IGNORE          -> ON CONFLICT DO NOTHING
 *   PRAGMA journal_mode etc.  -> one Pool, sized small
 */
import crypto from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;

const newId = (prefix) => `${prefix}_${crypto.randomUUID().replace(/-/g, '')}`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id            TEXT PRIMARY KEY,
  phone         TEXT NOT NULL UNIQUE,
  name          TEXT NOT NULL,
  pass_hash     TEXT NOT NULL,
  pass_salt     TEXT NOT NULL,
  sec_q         TEXT NOT NULL,
  sec_a_hash    TEXT NOT NULL,
  sec_a_salt    TEXT NOT NULL,
  created_at    BIGINT NOT NULL,
  last_seen_at  BIGINT,
  status        TEXT NOT NULL DEFAULT 'active',
  muted_until   BIGINT,
  strikes       INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash    TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at    BIGINT NOT NULL,
  last_seen_at  BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS comments (
  id            TEXT PRIMARY KEY,
  match_id      TEXT NOT NULL,
  event_id      TEXT,
  account_id    TEXT NOT NULL REFERENCES accounts(id),
  name_snapshot TEXT NOT NULL,
  body          TEXT NOT NULL,
  created_at    BIGINT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'visible',
  hidden_reason TEXT,
  minute        INTEGER,
  event_type    TEXT,
  event_side    TEXT,
  event_player  TEXT,
  ip_hash       TEXT
);
CREATE INDEX IF NOT EXISTS comments_by_match ON comments(match_id, created_at);
CREATE INDEX IF NOT EXISTS comments_by_event ON comments(match_id, event_id, created_at);
CREATE INDEX IF NOT EXISTS comments_by_account ON comments(account_id, created_at);
CREATE TABLE IF NOT EXISTS reports (
  comment_id    TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  reporter_id   TEXT NOT NULL,
  created_at    BIGINT NOT NULL,
  PRIMARY KEY (comment_id, reporter_id)
);
CREATE TABLE IF NOT EXISTS reactions (
  comment_id    TEXT NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  account_id    TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('like', 'dislike')),
  created_at    BIGINT NOT NULL,
  PRIMARY KEY (comment_id, account_id)
);
CREATE INDEX IF NOT EXISTS reactions_by_comment ON reactions(comment_id);
CREATE TABLE IF NOT EXISTS predictions (
  match_id      TEXT NOT NULL,
  account_id    TEXT NOT NULL,
  home          INTEGER NOT NULL,
  away          INTEGER NOT NULL,
  kickoff_at    BIGINT,
  created_at    BIGINT NOT NULL,
  updated_at    BIGINT NOT NULL,
  PRIMARY KEY (match_id, account_id)
);
CREATE INDEX IF NOT EXISTS predictions_by_match ON predictions(match_id);
CREATE TABLE IF NOT EXISTS match_locks (
  match_id      TEXT PRIMARY KEY,
  kickoff_at    BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS mod_log (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  target        TEXT NOT NULL,
  actor         TEXT NOT NULL,
  note          TEXT,
  created_at    BIGINT NOT NULL
);
`;

/**
 * A comment with its counts and the reader's own reaction, as one statement.
 * Same shape as the SQLite projection; `$1` is the viewer id.
 */
const COMMENT_COLS = `c.*,
  (SELECT count(*) FROM reactions r WHERE r.comment_id = c.id AND r.kind = 'like') AS likes,
  (SELECT count(*) FROM reactions r WHERE r.comment_id = c.id AND r.kind = 'dislike') AS dislikes,
  (SELECT r.kind FROM reactions r WHERE r.comment_id = c.id AND r.account_id = $1) AS mine`;

/** bigint arrives as a string from pg; every timestamp in this store is a number. */
const num = (v) => (v === null || v === undefined ? null : Number(v));

const accountRow = (r) => (r ? { ...r, created_at: num(r.created_at), last_seen_at: num(r.last_seen_at), muted_until: num(r.muted_until), strikes: Number(r.strikes ?? 0) } : null);

const adminRow = (r) => ({
  ...r,
  created_at: num(r.created_at),
  minute: num(r.minute),
  reports: Number(r.reports ?? 0),
});

const commentRow = (r) => (r ? {
  ...r,
  created_at: num(r.created_at),
  likes: Number(r.likes ?? 0),
  dislikes: Number(r.dislikes ?? 0),
  mine: r.mine ?? null,
} : null);

export async function openPostgresStore(connectionString, { max = 5 } = {}) {
  const pool = new Pool({
    connectionString,
    max,
    // Supabase, Neon and Render Postgres all terminate TLS with a certificate
    // the driver will not verify by default. The connection is still encrypted.
    ssl: /\bsslmode=disable\b/.test(connectionString) ? false : { rejectUnauthorized: false },
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 15_000,
  });

  // One round trip at boot: fail loudly here rather than on the first comment.
  await pool.query('select 1');
  await pool.query(SCHEMA);

  const one = async (sql, params = []) => (await pool.query(sql, params)).rows[0] ?? null;
  const many = async (sql, params = []) => (await pool.query(sql, params)).rows;

  return {
    kind: 'postgres',
    path: '(postgres)',
    close: () => pool.end(),
    /** Readiness probe for the health route. */
    ping: async () => { await pool.query('select 1'); return true; },

    // -- accounts -------------------------------------------------------
    async accountByPhone(phone) { return accountRow(await one('SELECT * FROM accounts WHERE phone = $1', [phone])); },
    async accountById(id) { return accountRow(await one('SELECT * FROM accounts WHERE id = $1', [id])); },
    async createAccount(a) {
      const now = Date.now();
      const id = newId('acc');
      const row = await one(
        `INSERT INTO accounts (id, phone, name, pass_hash, pass_salt, sec_q, sec_a_hash, sec_a_salt, created_at, last_seen_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [id, a.phone, a.name, a.passHash, a.passSalt, a.secQ, a.secAHash, a.secASalt, now, now],
      );
      return accountRow(row);
    },
    async touchAccount(id) { await pool.query('UPDATE accounts SET last_seen_at = $1 WHERE id = $2', [Date.now(), id]); },
    async setAccountName(id, name) { await pool.query('UPDATE accounts SET name = $1 WHERE id = $2', [name, id]); },
    async setAccountPassword(id, passHash, passSalt) { await pool.query('UPDATE accounts SET pass_hash = $1, pass_salt = $2 WHERE id = $3', [passHash, passSalt, id]); },
    async setAccountStatus(id, status, mutedUntil = null) {
      const row = await one('UPDATE accounts SET status = $1, muted_until = $2 WHERE id = $3 RETURNING *', [status, mutedUntil, id]);
      return accountRow(row);
    },
    async bumpStrikes(id) { await pool.query('UPDATE accounts SET strikes = strikes + 1 WHERE id = $1', [id]); },

    // -- sessions -------------------------------------------------------
    async createSession(accountId, tokenHash) {
      const now = Date.now();
      await pool.query('INSERT INTO sessions (token_hash, account_id, created_at, last_seen_at) VALUES ($1,$2,$3,$4)', [tokenHash, accountId, now, now]);
    },
    async session(tokenHash) {
      const row = await one('SELECT * FROM sessions WHERE token_hash = $1', [tokenHash]);
      return row ? { ...row, created_at: num(row.created_at), last_seen_at: num(row.last_seen_at) } : null;
    },
    async touchSession(tokenHash) { await pool.query('UPDATE sessions SET last_seen_at = $1 WHERE token_hash = $2', [Date.now(), tokenHash]); },
    async deleteSession(tokenHash) { await pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]); },
    async deleteSessionsFor(accountId) { await pool.query('DELETE FROM sessions WHERE account_id = $1', [accountId]); },

    // -- comments -------------------------------------------------------
    async addComment(c) {
      const id = newId('cmt');
      const row = await one(
        `INSERT INTO comments (id, match_id, event_id, account_id, name_snapshot, body, created_at, status, minute, event_type, event_side, event_player, ip_hash)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'visible',$8,$9,$10,$11,$12) RETURNING *`,
        [id, c.matchId, c.eventId ?? null, c.accountId, c.name, c.body, Date.now(),
          c.minute ?? null, c.eventType ?? null, c.eventSide ?? null, c.eventPlayer ?? null, c.ipHash ?? null],
      );
      return commentRow(row);
    },
    async comment(id, viewerId = null) { return commentRow(await one(`SELECT ${COMMENT_COLS} FROM comments c WHERE c.id = $2`, [viewerId, id])); },
    async setCommentStatus(id, status, reason = null) {
      const row = await one('UPDATE comments SET status = $1, hidden_reason = $2 WHERE id = $3 RETURNING *', [status, reason, id]);
      return commentRow(row);
    },
    async duplicateWithin(accountId, body, ms) {
      const row = await one(`SELECT id FROM comments WHERE account_id = $1 AND body = $2 AND created_at > $3 AND status != 'deleted' LIMIT 1`,
        [accountId, body, Date.now() - ms]);
      return row ?? null;
    },
    async byEvent(matchId) {
      const rows = await many(`SELECT event_id, count(*) AS n FROM comments WHERE match_id = $1 AND status = 'visible' GROUP BY event_id`, [matchId]);
      return rows.map((r) => ({ event_id: r.event_id, n: Number(r.n) }));
    },
    async matchCount(matchId) {
      const row = await one(`SELECT count(*) AS n FROM comments WHERE match_id = $1 AND status = 'visible'`, [matchId]);
      return Number(row?.n ?? 0);
    },
    async feed({ matchId, eventId = null, since = 0, limit = 50, viewerId = null }) {
      const rows = eventId
        ? await many(`SELECT ${COMMENT_COLS} FROM comments c WHERE c.match_id = $2 AND c.event_id = $3 AND c.status = 'visible' AND c.created_at > $4 ORDER BY c.created_at ASC LIMIT $5`,
          [viewerId, matchId, eventId, since, limit])
        : await many(`SELECT ${COMMENT_COLS} FROM comments c WHERE c.match_id = $2 AND c.status = 'visible' AND c.created_at > $3 ORDER BY c.created_at ASC LIMIT $4`,
          [viewerId, matchId, since, limit]);
      const mine = viewerId
        ? await many(`SELECT ${COMMENT_COLS} FROM comments c WHERE c.match_id = $2 AND c.account_id = $3 AND c.status = 'hidden' AND c.created_at > $4 ORDER BY c.created_at ASC LIMIT $5`,
          [viewerId, matchId, viewerId, since, limit])
        : [];
      return [...rows, ...mine].map(commentRow).sort((a, b) => a.created_at - b.created_at);
    },

    // -- reports --------------------------------------------------------
    async addReport(commentId, reporterId) {
      const res = await pool.query('INSERT INTO reports (comment_id, reporter_id, created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [commentId, reporterId, Date.now()]);
      const row = await one('SELECT count(*) AS n FROM reports WHERE comment_id = $1', [commentId]);
      return { added: res.rowCount > 0, count: Number(row.n) };
    },
    async hasReported(commentId, reporterId) {
      return Boolean(await one('SELECT 1 AS hit FROM reports WHERE comment_id = $1 AND reporter_id = $2', [commentId, reporterId]));
    },
    async reportsFor(commentId) {
      const row = await one('SELECT count(*) AS n FROM reports WHERE comment_id = $1', [commentId]);
      return Number(row?.n ?? 0);
    },

    // -- reactions ------------------------------------------------------
    async setReaction(commentId, accountId, kind) {
      if (kind === null) {
        await pool.query('DELETE FROM reactions WHERE comment_id = $1 AND account_id = $2', [commentId, accountId]);
      } else {
        await pool.query(`INSERT INTO reactions (comment_id, account_id, kind, created_at) VALUES ($1,$2,$3,$4)
          ON CONFLICT (comment_id, account_id) DO UPDATE SET kind = excluded.kind, created_at = excluded.created_at`,
          [commentId, accountId, kind, Date.now()]);
      }
      const counts = await one(`SELECT
        (SELECT count(*) FROM reactions WHERE comment_id = $1 AND kind = 'like') AS likes,
        (SELECT count(*) FROM reactions WHERE comment_id = $1 AND kind = 'dislike') AS dislikes`, [commentId]);
      const mine = await one('SELECT kind FROM reactions WHERE comment_id = $1 AND account_id = $2', [commentId, accountId]);
      return { likes: Number(counts.likes), dislikes: Number(counts.dislikes), mine: mine?.kind ?? null };
    },
    async reactionOf(commentId, accountId) {
      const row = await one('SELECT kind FROM reactions WHERE comment_id = $1 AND account_id = $2', [commentId, accountId]);
      return row?.kind ?? null;
    },

    // -- predictions ----------------------------------------------------
    async savePrediction({ matchId, accountId, home, away, kickoffAt = null }) {
      const now = Date.now();
      const row = await one(
        `INSERT INTO predictions (match_id, account_id, home, away, kickoff_at, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$6)
         ON CONFLICT (match_id, account_id) DO UPDATE SET home = excluded.home, away = excluded.away, updated_at = excluded.updated_at
         RETURNING *`,
        [matchId, accountId, home, away, kickoffAt, now],
      );
      if (kickoffAt != null) await this.recordLock(matchId, kickoffAt);
      return row ? { ...row, created_at: num(row.created_at), updated_at: num(row.updated_at), kickoff_at: num(row.kickoff_at) } : null;
    },
    async prediction(matchId, accountId) {
      const row = await one('SELECT * FROM predictions WHERE match_id = $1 AND account_id = $2', [matchId, accountId]);
      return row ? { ...row, created_at: num(row.created_at), updated_at: num(row.updated_at), kickoff_at: num(row.kickoff_at) } : null;
    },
    async predictions(matchId) { return many('SELECT home, away FROM predictions WHERE match_id = $1', [matchId]); },
    async lockFor(matchId) { return num((await one('SELECT kickoff_at FROM match_locks WHERE match_id = $1', [matchId]))?.kickoff_at); },
    async recordLock(matchId, kickoffAt) {
      // LEAST keeps the earliest kickoff: a later claim cannot push the lock out.
      const row = await one(`INSERT INTO match_locks (match_id, kickoff_at) VALUES ($1,$2)
        ON CONFLICT (match_id) DO UPDATE SET kickoff_at = LEAST(match_locks.kickoff_at, excluded.kickoff_at)
        RETURNING kickoff_at`, [matchId, kickoffAt]);
      return num(row?.kickoff_at);
    },

    // -- admin ----------------------------------------------------------
    // The admin list is the one place a count is read off the row, and pg hands
    // counts back as strings: coerce them here so the API's `reports === 3` is a
    // number comparison and not a string one.
    async queue(limit = 100) {
      const rows = await many(`SELECT c.*, (SELECT count(*) FROM reports r WHERE r.comment_id = c.id) AS reports
        FROM comments c WHERE c.status = 'hidden' ORDER BY c.created_at DESC LIMIT $1`, [limit]);
      return rows.map(adminRow);
    },
    async recent(limit = 100) {
      const rows = await many(`SELECT c.*, (SELECT count(*) FROM reports r WHERE r.comment_id = c.id) AS reports
        FROM comments c WHERE c.status != 'deleted' ORDER BY c.created_at DESC LIMIT $1`, [limit]);
      return rows.map(adminRow);
    },
    async log(kind, target, actor, note = null) {
      await pool.query('INSERT INTO mod_log (id, kind, target, actor, note, created_at) VALUES ($1,$2,$3,$4,$5,$6)',
        [newId('mod'), kind, String(target), String(actor), note, Date.now()]);
    },
    async logTail(limit = 50) {
      const rows = await many('SELECT * FROM mod_log ORDER BY created_at DESC LIMIT $1', [limit]);
      return rows.map((r) => ({ ...r, created_at: num(r.created_at) }));
    },
  };
}
