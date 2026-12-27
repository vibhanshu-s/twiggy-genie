import "./env.js";

/**
 * Postgres everywhere: DATABASE_URL in production (e.g. Neon), embedded PGlite for local runs and tests.
 * PGLITE_DIR="memory" keeps the embedded database in memory.
 */
export type Row = Record<string, any>;
export type Query = (sql: string, params?: unknown[]) => Promise<Row[]>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY, email TEXT UNIQUE, password_hash TEXT, name TEXT,
  diet TEXT NOT NULL DEFAULT 'nonveg', allergens JSONB NOT NULL DEFAULT '[]', budget INTEGER NOT NULL DEFAULT 500,
  city TEXT NOT NULL DEFAULT 'Bengaluru', address TEXT, lat DOUBLE PRECISION, lng DOUBLE PRECISION);
CREATE TABLE IF NOT EXISTS tokens (
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), expires_at BIGINT NOT NULL);
ALTER TABLE users ADD COLUMN IF NOT EXISTS group_host INTEGER REFERENCES users(id);
CREATE INDEX IF NOT EXISTS users_by_group ON users (group_host);
CREATE TABLE IF NOT EXISTS groups (code TEXT PRIMARY KEY, host_id INTEGER NOT NULL UNIQUE REFERENCES users(id), created_at BIGINT NOT NULL);
CREATE TABLE IF NOT EXISTS cart_lines (
  owner_id INTEGER NOT NULL REFERENCES users(id), added_by INTEGER NOT NULL REFERENCES users(id),
  dish_id TEXT NOT NULL, qty INTEGER NOT NULL CHECK (qty > 0), PRIMARY KEY (owner_id, added_by, dish_id));
CREATE TABLE IF NOT EXISTS confirmations (
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), cart_hash TEXT NOT NULL, total INTEGER NOT NULL,
  expires_at BIGINT NOT NULL, used BOOLEAN NOT NULL DEFAULT FALSE);
ALTER TABLE confirmations ADD COLUMN IF NOT EXISTS high_value_requested BOOLEAN NOT NULL DEFAULT FALSE;
CREATE INDEX IF NOT EXISTS confirmations_by_user ON confirmations (user_id) WHERE NOT used;
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), restaurant_id TEXT NOT NULL, items JSONB NOT NULL,
  total INTEGER NOT NULL, eta_minutes INTEGER NOT NULL, prep_minutes INTEGER NOT NULL, address TEXT NOT NULL,
  placed_at BIGINT NOT NULL, cancelled_at BIGINT);
CREATE INDEX IF NOT EXISTS orders_by_user ON orders (user_id, placed_at DESC);
CREATE TABLE IF NOT EXISTS chat_sessions (user_id INTEGER PRIMARY KEY REFERENCES users(id), data JSONB NOT NULL);
CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, window_start BIGINT NOT NULL, hits INTEGER NOT NULL);
`;

type Backend = { q: Query; tx: <T>(fn: (q: Query) => Promise<T>) => Promise<T> };

async function connect(): Promise<Backend> {
  const url = process.env.DATABASE_URL;
  if (url) {
    const { default: pg } = await import("pg");
    pg.types.setTypeParser(20, Number); // BIGINT timestamps fit in a JS number
    const pool = new pg.Pool({ connectionString: url, max: 5 });
    // The lock stops two cold starts creating the same table at once.
    await pool.query(`BEGIN; SELECT pg_advisory_xact_lock(7421); ${SCHEMA} COMMIT;`);
    return {
      q: async (sql, params) => (await pool.query(sql, params)).rows,
      tx: async (fn) => {
        const c = await pool.connect();
        try {
          await c.query("BEGIN");
          const out = await fn(async (sql, params) => (await c.query(sql, params)).rows);
          await c.query("COMMIT");
          return out;
        } catch (e) { await c.query("ROLLBACK"); throw e; } finally { c.release(); }
      },
    };
  }
  if (process.env.VERCEL) throw new Error("DATABASE_URL is not set. Add a Postgres database to this project.");
  const { PGlite } = await import("@electric-sql/pglite");
  const dir = process.env.PGLITE_DIR ?? ".data";
  const lite = dir === "memory" ? new PGlite() : new PGlite(dir);
  await lite.exec(SCHEMA);
  return {
    q: async (sql, params) => (await lite.query<Row>(sql, params)).rows,
    tx: (fn) => lite.transaction((t) => fn(async (sql, params) => (await t.query<Row>(sql, params)).rows)) as any,
  };
}

let backend: Promise<Backend> | undefined;
const get = () => (backend ??= connect().catch((e) => { backend = undefined; throw e; }));
export const q: Query = async (sql, params) => (await get()).q(sql, params);
/** Runs fn in one transaction. Use only the query function it is given. */
export const tx = async <T>(fn: (q: Query) => Promise<T>): Promise<T> => (await get()).tx(fn);
