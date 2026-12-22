/**
 * The joined round index, kept in the database.
 *
 * The index is built from a football-data season fetch, and a round name that
 * appears once must not disappear because a container was replaced: the free
 * host's filesystem is wiped on every deploy, and we deploy several times a
 * night. So the index lives in Postgres, keyed by competition, and every request
 * reads it from there when memory is empty.
 *
 * Nothing here is on the request path in a way a reader can feel: a read is one
 * indexed lookup on a small table, and the refresh that fills it runs behind the
 * request.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS feed_cache (
  key        TEXT PRIMARY KEY,
  body       JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

/**
 * A store bound to one connection string, or null when there is none. A missing
 * database is not an error: the join then keeps its index in memory only, which
 * is what it did before, and the payload says nothing different.
 */
export async function createStageStore(connectionString) {
  if (!connectionString) return null;
  // Loaded here, not at the top: a box without the driver (a local test run)
  // must still start, and a deployment without DATABASE_URL never reaches this.
  const { default: pg } = await import('pg');
  const { Pool } = pg;
  const pool = new Pool({
    connectionString,
    max: 2,
    ssl: /\bsslmode=disable\b/.test(connectionString) ? false : { rejectUnauthorized: false },
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
  let ready = null;
  const ensure = () => {
    if (!ready) ready = pool.query(SCHEMA).catch((e) => { ready = null; throw e; });
    return ready;
  };

  return {
    kind: 'postgres',
    async read(key) {
      try {
        await ensure();
        const res = await pool.query('SELECT body, updated_at FROM feed_cache WHERE key = $1', [key]);
        const row = res.rows[0];
        if (!row) return null;
        return { body: row.body, updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at };
      } catch {
        return null;
      }
    },
    async write(key, body) {
      try {
        await ensure();
        await pool.query(
          `INSERT INTO feed_cache (key, body, updated_at) VALUES ($1, $2, now())
           ON CONFLICT (key) DO UPDATE SET body = EXCLUDED.body, updated_at = now()`,
          [key, JSON.stringify(body)],
        );
        return true;
      } catch (e) {
        // A write that fails silently is a cache that looks present and is not.
        // The message goes to the log so a missing row can be explained instead
        // of guessed at.
        console.warn(`[store] write ${key} failed:`, String(e?.message ?? e));
        return false;
      }
    },
    close: () => pool.end(),
  };
}
