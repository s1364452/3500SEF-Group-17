import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { query } from './config/db.js';
import { ApiError, ah, conflict, forbidden } from './lib/errors.js';
import { loadUser, requireRole, COOKIE } from './middleware/auth.js';
import { config } from './config/config.js';
import authRoutes from './routes/auth.js';
import orderRoutes from './routes/orders.js';
import trackingRoutes from './routes/tracking.js';
import warehouseRoutes from './routes/warehouse.js';
import deliveryRoutes from './routes/deliveries.js';
import billingRoutes from './routes/billing.js';
import packageRoutes from './routes/packages.js';
import { meta, notifications, incidents, tasks, reports } from './routes/misc.js';

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback');

  // Security headers
  app.use((_req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy':
        "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    });
    next();
  });

  app.use(express.json({ limit: '4mb' }));

  // While the demo data is being reset the tables are rebuilt, so pause other API calls briefly.
  app.locals.resetting = false;
  app.use('/api', (_req, res, next) => {
    if (app.locals.resetting) return res.status(503).json({ error: 'Demo data is being reset. Please try again in a few seconds.' });
    next();
  });
  app.use(loadUser);

  // Activity log of every state-changing API call (NFR: traceability)
  app.use('/api', (req, res, next) => {
    if (req.method !== 'GET') {
      res.on('finish', () => {
        query('INSERT INTO audit_logs (user_id, role, method, path, status_code, ip) VALUES (?,?,?,?,?,?)', [
          req.user?.id || null, req.user?.role || null, req.method, req.originalUrl.slice(0, 200), res.statusCode, req.ip,
        ]).catch(() => {});
      });
    }
    next();
  });

  app.get('/api/health', async (_req, res) => {
    try {
      await query('SELECT 1');
      res.json({ ok: true, database: 'connected' });
    } catch {
      res.status(503).json({ ok: false, database: 'unavailable' });
    }
  });

  // "Reset demo data" button (manager only): restores the original seeded demo state.
  // Disable on a shared deployment with ALLOW_DEMO_RESET=false.
  app.post('/api/admin/reset-demo', requireRole('manager'), ah(async (_req, res) => {
    if (!config.allowDemoReset) throw forbidden('Demo reset is disabled on this server.');
    if (app.locals.resetting) throw conflict('A reset is already running.');
    app.locals.resetting = true;
    try {
      const { reset } = await import('./database/reset.js');
      await reset({ quiet: true });
    } finally {
      app.locals.resetting = false;
    }
    res.clearCookie(COOKIE, { path: '/' }); // all sessions are cleared by the reset
    res.json({ ok: true });
  }));

  app.use('/api/auth', authRoutes);
  app.use('/api/meta', meta);
  app.use('/api/tracking', trackingRoutes);
  app.use('/api/orders', orderRoutes);
  app.use('/api/packages', packageRoutes);
  app.use('/api/warehouse', warehouseRoutes);
  app.use('/api/deliveries', deliveryRoutes);
  app.use('/api/billing', billingRoutes);
  app.use('/api/notifications', notifications);
  app.use('/api/incidents', incidents);
  app.use('/api/tasks', tasks);
  app.use('/api/reports', reports);

  app.use('/api', (_req, _res, next) => next(new ApiError(404, 'API endpoint not found.')));

  app.use(express.static(publicDir, { index: 'index.html', maxAge: 0 }));
  app.get(/^\/(?!api\/).*/, (_req, res) => res.sendFile(path.join(publicDir, 'index.html')));

  // Central error handler: JSON for API errors, never leaks stack traces.
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Malformed JSON body.' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Upload is too large.' });
    if (err instanceof ApiError) return res.status(err.status).json({ error: err.message, details: err.details });
    if (err.code === 'ER_DUP_ENTRY') return res.status(409).json({ error: 'A record with the same unique value already exists.' });
    if (err.code === 'ECONNREFUSED' || err.code === 'PROTOCOL_CONNECTION_LOST') {
      return res.status(503).json({ error: 'Database is unavailable. Is MySQL running? (npm run db:up)' });
    }
    console.error(err);
    res.status(500).json({ error: 'Unexpected server error.' });
  });

  return app;
}
