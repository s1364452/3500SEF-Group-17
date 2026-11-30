// Wipes the database, re-applies all migrations and loads the demo data.
// Usage: npm run db:reset   (NODE_ENV=test resets the test database instead)
import { fileURLToPath } from 'node:url';
import { dropAll, migrate } from './migrate.js';
import { seed } from './seed.js';
import { closePool } from '../config/db.js';
import { config } from '../config/config.js';

export async function reset({ quiet = false } = {}) {
  if (!quiet) console.log(`Resetting database "${config.db.database}" on ${config.db.host}:${config.db.port} ...`);
  await dropAll();
  await migrate({ quiet });
  await seed({ quiet });
  if (!quiet) console.log('Demo database is ready.');
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  reset()
    .then(() => closePool())
    .catch(async (err) => {
      console.error('Reset failed:', err.message);
      if (err.code === 'ECONNREFUSED') console.error('Is MySQL running? Start it with: npm run db:up');
      await closePool();
      process.exit(1);
    });
}
