import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { query, one, tx } from '../config/db.js';
import { ah, badRequest, unauthorized, conflict, ApiError } from '../lib/errors.js';
import { check, PASSWORD_RULE } from '../lib/validate.js';
import { createSession, destroySession, requireAuth } from '../middleware/auth.js';
import { config } from '../config/config.js';

const r = Router();

// Basic brute-force protection: 10 failed attempts per email+IP per 15 minutes.
const failures = new Map();
const WINDOW = 15 * 60_000;
function tooMany(key) {
  const f = failures.get(key);
  if (!f) return false;
  if (Date.now() - f.first > WINDOW) { failures.delete(key); return false; }
  return f.count >= 10;
}
function recordFailure(key) {
  const f = failures.get(key);
  if (!f || Date.now() - f.first > WINDOW) failures.set(key, { count: 1, first: Date.now() });
  else f.count++;
}

export async function publicUser(userId) {
  return one(
    `SELECT u.id, u.email, u.full_name, u.phone, u.role, u.warehouse_id, w.name AS warehouse_name,
            c.id AS customer_id, c.company_name, c.default_address, c.default_zone_id,
            d.id AS driver_id, d.vehicle_plate, d.vehicle_type, d.availability, d.license_number,
            u.created_at, u.last_login_at
       FROM users u
       LEFT JOIN customers c ON c.user_id = u.id
       LEFT JOIN drivers d ON d.user_id = u.id
       LEFT JOIN warehouses w ON w.id = u.warehouse_id
      WHERE u.id = ?`,
    [userId],
  );
}

r.post('/register', ah(async (req, res) => {
  const data = check(req.body, {
    full_name: { type: 'string', required: true, maxLen: 100, label: 'Full name' },
    email: { type: 'email', required: true, label: 'Email' },
    phone: { type: 'phone', required: true, label: 'Phone' },
    password: PASSWORD_RULE,
    company_name: { type: 'string', maxLen: 120, label: 'Company' },
    default_address: { type: 'string', maxLen: 255, label: 'Address' },
    default_zone_id: { type: 'int', min: 1, label: 'Zone' },
  });
  if (await one('SELECT id FROM users WHERE email = ?', [data.email])) {
    throw conflict('An account with this email already exists.', { email: 'Email is already registered.' });
  }
  const hash = await bcrypt.hash(data.password, 10);
  const userId = await tx(async (c) => {
    const [u] = await c.query(
      "INSERT INTO users (email, password_hash, full_name, phone, role) VALUES (?,?,?,?, 'customer')",
      [data.email, hash, data.full_name, data.phone],
    );
    await c.query('INSERT INTO customers (user_id, company_name, default_address, default_zone_id) VALUES (?,?,?,?)', [
      u.insertId, data.company_name, data.default_address, data.default_zone_id,
    ]);
    return u.insertId;
  });
  await createSession(res, { id: userId }, req.headers['user-agent']);
  res.status(201).json({ user: await publicUser(userId) });
}));

r.post('/login', ah(async (req, res) => {
  const { email, password } = check(req.body, {
    email: { type: 'email', required: true, label: 'Email' },
    password: { type: 'string', required: true, maxLen: 200, label: 'Password' },
  });
  const key = `${email}|${req.ip}`;
  if (tooMany(key)) throw new ApiError(429, 'Too many failed login attempts. Please wait 15 minutes and try again.');
  const user = await one('SELECT id, password_hash, is_active FROM users WHERE email = ?', [email]);
  const ok = user && (await bcrypt.compare(password, user.password_hash));
  if (!ok) {
    recordFailure(key);
    throw unauthorized('Incorrect email or password.');
  }
  if (!user.is_active) throw unauthorized('This account has been deactivated.');
  failures.delete(key);
  await query('UPDATE users SET last_login_at = UTC_TIMESTAMP() WHERE id = ?', [user.id]);
  await query('DELETE FROM sessions WHERE expires_at < UTC_TIMESTAMP()');
  await createSession(res, user, req.headers['user-agent']);
  res.json({ user: await publicUser(user.id) });
}));

r.post('/logout', ah(async (req, res) => {
  await destroySession(req, res);
  res.json({ ok: true });
}));

r.get('/me', requireAuth, ah(async (req, res) => {
  res.json({ user: await publicUser(req.user.id) });
}));

r.put('/me', requireAuth, ah(async (req, res) => {
  const data = check(req.body, {
    full_name: { type: 'string', required: true, maxLen: 100, label: 'Full name' },
    phone: { type: 'phone', required: true, label: 'Phone' },
    company_name: { type: 'string', maxLen: 120, label: 'Company' },
    default_address: { type: 'string', maxLen: 255, label: 'Address' },
    default_zone_id: { type: 'int', min: 1, label: 'Zone' },
  });
  await tx(async (c) => {
    await c.query('UPDATE users SET full_name = ?, phone = ? WHERE id = ?', [data.full_name, data.phone, req.user.id]);
    if (req.user.role === 'customer') {
      await c.query('UPDATE customers SET company_name = ?, default_address = ?, default_zone_id = ? WHERE user_id = ?', [
        data.company_name, data.default_address, data.default_zone_id, req.user.id,
      ]);
    }
  });
  res.json({ user: await publicUser(req.user.id) });
}));

r.put('/me/password', requireAuth, ah(async (req, res) => {
  const data = check(req.body, {
    current_password: { type: 'string', required: true, maxLen: 200, label: 'Current password' },
    new_password: PASSWORD_RULE,
  });
  const u = await one('SELECT password_hash FROM users WHERE id = ?', [req.user.id]);
  if (!(await bcrypt.compare(data.current_password, u.password_hash))) {
    throw badRequest('Current password is incorrect.', { current_password: 'Current password is incorrect.' });
  }
  await query('UPDATE users SET password_hash = ? WHERE id = ?', [await bcrypt.hash(data.new_password, 10), req.user.id]);
  res.json({ ok: true });
}));

export default r;
export { config as _config };
