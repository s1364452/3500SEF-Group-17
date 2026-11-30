import { createApp } from './app.js';
import { config } from './config/config.js';
import { query } from './config/db.js';

const app = createApp();

app.listen(config.port, async () => {
  console.log(`LMS running at http://localhost:${config.port}`);
  try {
    await query('SELECT 1 FROM users LIMIT 1');
    console.log(`Connected to MySQL database "${config.db.database}".`);
  } catch (err) {
    console.warn(`WARNING: database not ready (${err.code || err.message}). Run "npm run db:up" then "npm run db:reset".`);
  }
});
