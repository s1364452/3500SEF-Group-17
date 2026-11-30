import mysql from 'mysql2/promise';
import { config } from './config.js';

let pool;

// Optional simulated clock (unix seconds). Only the demo seeder sets it, so that
// seeded history is spread over past days. When null, real time is used.
let clock = null;
export function setClock(date) {
  clock = date ? Math.floor(date.getTime() / 1000) : null;
}
/** Current time as seen by the application (respects the seed clock). */
export const now = () => (clock ? new Date(clock * 1000) : new Date());
export const today = () => now().toISOString().slice(0, 10);

export function getPool() {
  if (!pool) {
    pool = mysql.createPool({
      ...config.db,
      waitForConnections: true,
      connectionLimit: 10,
      decimalNumbers: true,
      timezone: 'Z',
      charset: 'utf8mb4',
    });
    // All DATETIME values are stored and read as UTC
    pool.on('connection', (conn) => conn.query("SET time_zone = '+00:00'"));
  }
  return pool;
}

async function withConn(fn) {
  const conn = await getPool().getConnection();
  const simulated = clock !== null;
  try {
    if (simulated) await conn.query('SET timestamp = ?', [clock]);
    return await fn(conn);
  } finally {
    if (simulated) await conn.query('SET timestamp = DEFAULT').catch(() => {});
    conn.release();
  }
}

export async function query(sql, params = []) {
  if (clock === null) {
    const [rows] = await getPool().query(sql, params);
    return rows;
  }
  return withConn(async (c) => (await c.query(sql, params))[0]);
}

export async function one(sql, params = []) {
  const rows = await query(sql, params);
  return rows[0] || null;
}

/** Run fn(conn) inside a transaction; commits on success, rolls back on error. */
export async function tx(fn) {
  return withConn(async (conn) => {
    try {
      await conn.beginTransaction();
      const result = await fn(conn);
      await conn.commit();
      return result;
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    }
  });
}

export async function closePool() {
  if (pool) {
    await pool.end();
    pool = undefined;
  }
}
