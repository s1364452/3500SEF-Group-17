import crypto from 'node:crypto';
import { config } from '../config/config.js';
import { query, one } from '../config/db.js';
import { unauthorized, forbidden } from '../lib/errors.js';

export const COOKIE = 'lms_session';
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export async function createSession(res, user, userAgent) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + config.sessionTtlHours * 3600_000);
  await query('INSERT INTO sessions (token_hash, user_id, expires_at, user_agent) VALUES (?,?,?,?)', [
    sha256(token), user.id, expires, (userAgent || '').slice(0, 255),
  ]);
  res.cookie(COOKIE, token, {
    httpOnly: true,
    sameSite: 'strict',
    secure: config.cookieSecure,
    expires,
    path: '/',
  });
}

export async function destroySession(req, res) {
  const token = parseCookies(req.headers.cookie)[COOKIE];
  if (token) await query('DELETE FROM sessions WHERE token_hash = ?', [sha256(token)]);
  res.clearCookie(COOKIE, { path: '/' });
}

/** Loads req.user from the session cookie when present (does not reject). */
export async function loadUser(req, _res, next) {
  try {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (token) {
      const row = await one(
        `SELECT u.id, u.email, u.full_name, u.phone, u.role, u.warehouse_id, u.is_active,
                c.id AS customer_id, d.id AS driver_id
           FROM sessions s
           JOIN users u ON u.id = s.user_id
           LEFT JOIN customers c ON c.user_id = u.id
           LEFT JOIN drivers d ON d.user_id = u.id
          WHERE s.token_hash = ? AND s.expires_at > UTC_TIMESTAMP()`,
        [sha256(token)],
      );
      if (row && row.is_active) req.user = row;
    }
    next();
  } catch (err) {
    next(err);
  }
}

export function requireAuth(req, _res, next) {
  if (!req.user) return next(unauthorized());
  next();
}

/** Backend role gate — every protected route uses this, not just the UI. */
export const requireRole = (...roles) => (req, _res, next) => {
  if (!req.user) return next(unauthorized());
  if (!roles.includes(req.user.role)) {
    return next(forbidden(`Access denied: this function is restricted to ${roles.join(' / ')} accounts.`));
  }
  next();
};

export const STAFF = ['manager', 'warehouse', 'driver', 'finance'];
