// @ts-check
/**
 * Database access. One tiny interface over two engines:
 *  - DATABASE_URL set  -> real PostgreSQL through `pg` (production, Docker, Supabase, Neon, RDS)
 *  - no DATABASE_URL   -> embedded PostgreSQL (PGlite, WASM) stored in a folder; zero install
 * Both speak the same SQL, so every query in this project runs on either.
 */
import { readFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const SCHEMA_PATH = fileURLToPath(new URL('./schema.sql', import.meta.url));

/**
 * @typedef {object} Db
 * @property {(sql: string, params?: unknown[]) => Promise<any[]>} query
 * @property {(sql: string) => Promise<void>} exec   multi-statement SQL, no params
 * @property {<T>(fn: (tx: Db) => Promise<T>) => Promise<T>} transaction
 * @property {() => Promise<void>} close
 * @property {string} engine   "postgres" | "pglite" | "pglite-memory"
 */

/**
 * @param {{ databaseUrl?: string, pgliteDir?: string, memory?: boolean }} opts
 * @returns {Promise<Db>}
 */
export async function openDb({ databaseUrl = '', pgliteDir = './data/pglite', memory = false } = {}) {
  const db = databaseUrl ? await openPostgres(databaseUrl) : await openPglite(memory ? null : pgliteDir);
  await db.exec(await readFile(SCHEMA_PATH, 'utf8'));
  return db;
}

/** @param {string} url @returns {Promise<Db>} */
async function openPostgres(url) {
  const pg = (await import('pg')).default;
  // Return numbers, not strings, for bigint (count) and numeric (money): values stay < 2^53.
  pg.types.setTypeParser(20, (v) => Number(v));
  pg.types.setTypeParser(1700, (v) => Number(v));
  const ssl = /sslmode=(require|verify)/.test(url) || /supabase|neon\.tech|render\.com|amazonaws/.test(url)
    ? { rejectUnauthorized: false }
    : undefined;
  const pool = new pg.Pool({ connectionString: url, max: 5, ssl, connectionTimeoutMillis: 10_000 });
  await pool.query('select 1'); // fail fast with a clear error

  /** @param {{ query: Function }} client @returns {Db} */
  const wrap = (client) => ({
    engine: 'postgres',
    query: async (sql, params) => (await client.query(sql, params)).rows,
    exec: async (sql) => { await client.query(sql); },
    transaction: async () => { throw new Error('nested transactions are not supported'); },
    close: async () => {},
  });

  return {
    ...wrap(pool),
    transaction: async (fn) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn(wrap(client));
        await client.query('COMMIT');
        return out;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/** @param {string | null} dir @returns {Promise<Db>} */
async function openPglite(dir) {
  const { PGlite, types } = await import('@electric-sql/pglite');
  if (dir) await mkdir(path.resolve(dir), { recursive: true });
  const parsers = { [types.NUMERIC]: (/** @type {string} */ v) => Number(v), [types.INT8]: (/** @type {string} */ v) => Number(v) };
  const pg = dir ? new PGlite(path.resolve(dir), { parsers }) : new PGlite({ parsers });
  await pg.waitReady;

  /** @param {any} conn @returns {Db} */
  const wrap = (conn) => ({
    engine: dir ? 'pglite' : 'pglite-memory',
    query: async (sql, params) => (await conn.query(sql, params)).rows,
    exec: async (sql) => { await conn.exec(sql); },
    transaction: async () => { throw new Error('nested transactions are not supported'); },
    close: async () => {},
  });

  return {
    ...wrap(pg),
    transaction: (fn) => pg.transaction((tx) => fn(wrap(tx))),
    close: () => pg.close(),
  };
}
