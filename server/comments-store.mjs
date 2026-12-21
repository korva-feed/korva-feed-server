/**
 * Where the comments live.
 *
 * One SQLite file, opened with node:sqlite, which ships inside Node 22: no
 * dependency is added to a server that has none.
 *
 * Read this before choosing this store for anything that has to last: on the
 * Render free plan the filesystem is ephemeral. Render's own documentation says
 * changes to it ("local SQLite databases, etc.") are lost on every redeploy,
 * restart or spin-down, and a free service spins down after fifteen minutes
 * without traffic. So this file survives while the container is warm and is gone
 * after that. Everything above this module talks to these functions and nothing
 * else, so moving to a hosted Postgres later is a rewrite of this file only.
 */
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';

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
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER,
  status        TEXT NOT NULL DEFAULT 'active',
  muted_until   INTEGER,
  strikes       INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash    TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS comments (
  id            TEXT PRIMARY KEY,
  match_id      TEXT NOT NULL,
  event_id      TEXT,
  account_id    TEXT NOT NULL REFERENCES accounts(id),
  name_snapshot TEXT NOT NULL,
  body          TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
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
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (comment_id, reporter_id)
);
CREATE TABLE IF NOT EXISTS mod_log (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  target        TEXT NOT NULL,
  actor         TEXT NOT NULL,
  note          TEXT,
  created_at    INTEGER NOT NULL
);
`;

/**
 * Open (and if needed create) the store.
 *
 * @param {string} file  SQLite path. `:memory:` is honoured for tests.
 */
export function openStore(file = process.env.COMMENTS_DB ?? './data/comments.db') {
  const path = file === ':memory:' ? file : resolve(file);
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  // WAL keeps a reader polling for new comments from blocking the writer that
  // is posting one. Both are single statements, so there is no transaction to
  // lose; the mode is the difference between a poll and a post waiting on each
  // other on a match night.
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 4000');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA);

  const q = {
    accountByPhone: db.prepare('SELECT * FROM accounts WHERE phone = ?'),
    accountById: db.prepare('SELECT * FROM accounts WHERE id = ?'),
    insertAccount: db.prepare(`INSERT INTO accounts
      (id, phone, name, pass_hash, pass_salt, sec_q, sec_a_hash, sec_a_salt, created_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    touchAccount: db.prepare('UPDATE accounts SET last_seen_at = ? WHERE id = ?'),
    setAccountName: db.prepare('UPDATE accounts SET name = ? WHERE id = ?'),
    setAccountPassword: db.prepare('UPDATE accounts SET pass_hash = ?, pass_salt = ? WHERE id = ?'),
    setAccountStatus: db.prepare('UPDATE accounts SET status = ?, muted_until = ? WHERE id = ?'),
    bumpStrikes: db.prepare('UPDATE accounts SET strikes = strikes + 1 WHERE id = ?'),

    insertSession: db.prepare('INSERT INTO sessions (token_hash, account_id, created_at, last_seen_at) VALUES (?, ?, ?, ?)'),
    sessionByHash: db.prepare('SELECT * FROM sessions WHERE token_hash = ?'),
    touchSession: db.prepare('UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?'),
    deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    deleteSessionsFor: db.prepare('DELETE FROM sessions WHERE account_id = ?'),

    insertComment: db.prepare(`INSERT INTO comments
      (id, match_id, event_id, account_id, name_snapshot, body, created_at, status, minute, event_type, event_side, event_player, ip_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'visible', ?, ?, ?, ?, ?)`),
    commentById: db.prepare('SELECT * FROM comments WHERE id = ?'),
    setCommentStatus: db.prepare('UPDATE comments SET status = ?, hidden_reason = ? WHERE id = ?'),
    duplicate: db.prepare(`SELECT id FROM comments
      WHERE account_id = ? AND body = ? AND created_at > ? AND status != 'deleted' LIMIT 1`),
    countByEvent: db.prepare(`SELECT event_id, count(*) AS n FROM comments
      WHERE match_id = ? AND status = 'visible' GROUP BY event_id`),
    countMatch: db.prepare(`SELECT count(*) AS n FROM comments WHERE match_id = ? AND status = 'visible'`),
    recentByMatch: db.prepare(`SELECT * FROM comments
      WHERE match_id = ? AND status = 'visible' AND created_at > ?
      ORDER BY created_at ASC LIMIT ?`),
    recentByEvent: db.prepare(`SELECT * FROM comments
      WHERE match_id = ? AND event_id IS ? AND status = 'visible' AND created_at > ?
      ORDER BY created_at ASC LIMIT ?`),
    authorHidden: db.prepare(`SELECT * FROM comments
      WHERE match_id = ? AND account_id = ? AND status = 'hidden' AND created_at > ?
      ORDER BY created_at ASC LIMIT ?`),

    insertReport: db.prepare('INSERT OR IGNORE INTO reports (comment_id, reporter_id, created_at) VALUES (?, ?, ?)'),
    reportCount: db.prepare('SELECT count(*) AS n FROM reports WHERE comment_id = ?'),
    reportedSince: db.prepare('SELECT 1 AS hit FROM reports WHERE comment_id = ? AND reporter_id = ?'),

    queueHidden: db.prepare(`SELECT c.*, (SELECT count(*) FROM reports r WHERE r.comment_id = c.id) AS reports
      FROM comments c WHERE c.status = 'hidden' ORDER BY c.created_at DESC LIMIT ?`),
    queueRecent: db.prepare(`SELECT c.*, (SELECT count(*) FROM reports r WHERE r.comment_id = c.id) AS reports
      FROM comments c WHERE c.status != 'deleted' ORDER BY c.created_at DESC LIMIT ?`),

    log: db.prepare('INSERT INTO mod_log (id, kind, target, actor, note, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    logTail: db.prepare('SELECT * FROM mod_log ORDER BY created_at DESC LIMIT ?'),
  };

  return {
    db,
    path,
    close: () => db.close(),

    // -- accounts -------------------------------------------------------
    accountByPhone: (phone) => q.accountByPhone.get(phone) ?? null,
    accountById: (id) => q.accountById.get(id) ?? null,
    createAccount(a) {
      const now = Date.now();
      const id = newId('acc');
      q.insertAccount.run(id, a.phone, a.name, a.passHash, a.passSalt, a.secQ, a.secAHash, a.secASalt, now, now);
      return this.accountById(id);
    },
    touchAccount: (id) => q.touchAccount.run(Date.now(), id),
    setAccountName: (id, name) => q.setAccountName.run(name, id),
    setAccountPassword: (id, passHash, passSalt) => q.setAccountPassword.run(passHash, passSalt, id),
    setAccountStatus(id, status, mutedUntil = null) {
      q.setAccountStatus.run(status, mutedUntil, id);
      return this.accountById(id);
    },
    bumpStrikes: (id) => q.bumpStrikes.run(id),

    // -- sessions -------------------------------------------------------
    createSession(accountId, tokenHash) {
      const now = Date.now();
      q.insertSession.run(tokenHash, accountId, now, now);
    },
    session: (tokenHash) => q.sessionByHash.get(tokenHash) ?? null,
    touchSession: (tokenHash) => q.touchSession.run(Date.now(), tokenHash),
    deleteSession: (tokenHash) => q.deleteSession.run(tokenHash),
    deleteSessionsFor: (accountId) => q.deleteSessionsFor.run(accountId),

    // -- comments -------------------------------------------------------
    addComment(c) {
      const id = newId('cmt');
      q.insertComment.run(
        id, c.matchId, c.eventId ?? null, c.accountId, c.name, c.body, Date.now(),
        c.minute ?? null, c.eventType ?? null, c.eventSide ?? null, c.eventPlayer ?? null, c.ipHash ?? null,
      );
      return q.commentById.get(id);
    },
    comment: (id) => q.commentById.get(id) ?? null,
    setCommentStatus(id, status, reason = null) {
      q.setCommentStatus.run(status, reason, id);
      return q.commentById.get(id);
    },
    duplicateWithin: (accountId, body, ms) => q.duplicate.get(accountId, body, Date.now() - ms) ?? null,
    byEvent: (matchId) => q.countByEvent.all(matchId),
    matchCount: (matchId) => q.countMatch.get(matchId).n,
    /**
     * Comments newer than a cursor, oldest first.
     *
     * A hidden comment is left out for everyone except the account that wrote
     * it: the author needs to see that it was hidden and why, and nobody else
     * needs to see it at all.
     */
    feed({ matchId, eventId = null, since = 0, limit = 50, viewerId = null }) {
      const rows = eventId
        ? q.recentByEvent.all(matchId, eventId, since, limit)
        : q.recentByMatch.all(matchId, since, limit);
      if (!viewerId) return rows;
      const mine = q.authorHidden.all(matchId, viewerId, since, limit);
      return [...rows, ...mine].sort((a, b) => a.created_at - b.created_at);
    },

    // -- reports --------------------------------------------------------
    addReport(commentId, reporterId) {
      const r = q.insertReport.run(commentId, reporterId, Date.now());
      return { added: r.changes > 0, count: q.reportCount.get(commentId).n };
    },
    hasReported: (commentId, reporterId) => Boolean(q.reportedSince.get(commentId, reporterId)),
    reportsFor: (commentId) => q.reportCount.get(commentId).n,

    // -- admin ----------------------------------------------------------
    queue: (limit = 100) => q.queueHidden.all(limit),
    recent: (limit = 100) => q.queueRecent.all(limit),
    log(kind, target, actor, note = null) {
      q.log.run(newId('mod'), kind, String(target), String(actor), note, Date.now());
    },
    logTail: (limit = 50) => q.logTail.all(limit),
  };
}

/** The comment row as the app reads it. Never carries the phone or the hash. */
export function publicComment(row, { viewerId = null } = {}) {
  return {
    id: row.id,
    matchId: row.match_id,
    eventId: row.event_id ?? null,
    name: row.name_snapshot,
    body: row.body,
    createdAt: row.created_at,
    hidden: row.status === 'hidden',
    mine: viewerId ? row.account_id === viewerId : false,
    event: row.event_id
      ? { minute: row.minute ?? null, type: row.event_type ?? null, side: row.event_side ?? null, player: row.event_player ?? null }
      : null,
  };
}
