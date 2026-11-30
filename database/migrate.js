// Applies SQL files in database/migrations in order, recording each in schema_migrations.
// Usage: node database/migrate.js            (uses DB_NAME, or DB_NAME_TEST when NODE_ENV=test)
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { config } from '../config/config.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations');

export async function ensureDatabase() {
  const { database, ...conn } = config.db;
  const c = await mysql.createConnection(conn);
  try {
    await c.query(`CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  } catch (err) {
    // The app user may lack CREATE DATABASE rights; the database may already exist.
    if (err.code !== 'ER_DBACCESS_DENIED_ERROR') throw err;
  } finally {
    await c.end();
  }
}

export async function migrate({ quiet = false } = {}) {
  await ensureDatabase();
  const c = await mysql.createConnection({ ...config.db, multipleStatements: true });
  try {
    await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename VARCHAR(190) PRIMARY KEY,
      applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB`);
    const [done] = await c.query('SELECT filename FROM schema_migrations');
    const applied = new Set(done.map((r) => r.filename));
    const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
    let count = 0;
    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = await fs.readFile(path.join(dir, file), 'utf8');
      if (!quiet) console.log(`  applying ${file}`);
      await c.query(sql);
      await c.query('INSERT INTO schema_migrations (filename) VALUES (?)', [file]);
      count++;
    }
    if (!quiet) console.log(count ? `Migrations complete (${count} applied) on "${config.db.database}".` : `Database "${config.db.database}" is up to date.`);
  } finally {
    await c.end();
  }
}

/** Drops every table in the configured database (used by reset). */
export async function dropAll() {
  await ensureDatabase();
  const c = await mysql.createConnection(config.db);
  try {
    const [tables] = await c.query(
      'SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ?',
      [config.db.database],
    );
    await c.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const { t } of tables) await c.query(`DROP TABLE IF EXISTS \`${t}\``);
    await c.query('SET FOREIGN_KEY_CHECKS = 1');
  } finally {
    await c.end();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  migrate().catch((err) => {
    console.error('Migration failed:', err.message);
    process.exit(1);
  });
}
