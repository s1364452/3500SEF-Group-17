import { Router } from 'express';
import { query, one, tx } from '../config/db.js';
import { ah, badRequest, conflict, notFound } from '../lib/errors.js';
import { check, idParam } from '../lib/validate.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { generateBill } from '../services/billing.js';
import { notify } from '../services/notifications.js';

const r = Router();
r.use(requireAuth);

const BILL_SELECT = `
  SELECT b.*, o.order_number, o.status AS order_status, o.service_level, o.customer_id,
         u.full_name AS customer_name, u.email AS customer_email, c.company_name,
         (SELECT COUNT(*) FROM packages p WHERE p.order_id = o.id) AS package_count
    FROM bills b JOIN orders o ON o.id = b.order_id JOIN customers c ON c.id = o.customer_id JOIN users u ON u.id = c.user_id`;

r.get('/bills', requireRole('finance', 'manager', 'customer'), ah(async (req, res) => {
  const where = [];
  const params = [];
  if (req.user.role === 'customer') { where.push('o.customer_id = ?'); params.push(req.user.customer_id); }
  if (req.query.status) { where.push('b.status = ?'); params.push(String(req.query.status)); }
  if (req.query.q) { where.push('(b.invoice_number LIKE ? OR o.order_number LIKE ? OR u.full_name LIKE ?)'); const q = `%${req.query.q}%`; params.push(q, q, q); }
  const bills = await query(`${BILL_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY b.issued_at DESC, b.id DESC LIMIT 300`, params);
  const summary = req.user.role === 'customer' ? null : await one(
    `SELECT COUNT(*) AS invoices, COALESCE(SUM(total),0) AS billed,
            COALESCE(SUM(CASE WHEN status='PAID' THEN total END),0) AS paid,
            COALESCE(SUM(CASE WHEN status='UNPAID' THEN total END),0) AS outstanding,
            SUM(status='UNPAID' AND due_date < UTC_DATE()) AS overdue
       FROM bills WHERE status <> 'VOID'`);
  res.json({ bills, summary });
}));

/** Orders that do not have an invoice yet (for Finance to generate manually). */
r.get('/unbilled', requireRole('finance', 'manager'), ah(async (_req, res) => {
  const orders = await query(
    `SELECT o.id, o.order_number, o.status, o.created_at, u.full_name AS customer_name,
            (SELECT COUNT(*) FROM packages p WHERE p.order_id = o.id) AS package_count
       FROM orders o JOIN customers c ON c.id = o.customer_id JOIN users u ON u.id = c.user_id
      WHERE o.status <> 'CANCELLED' AND NOT EXISTS (SELECT 1 FROM bills b WHERE b.order_id = o.id)
      ORDER BY o.created_at DESC LIMIT 200`);
  res.json({ orders });
}));

r.get('/bills/:id', requireRole('finance', 'manager', 'customer'), ah(async (req, res) => {
  const bill = await one(`${BILL_SELECT} WHERE b.id = ?`, [idParam(req.params.id)]);
  if (!bill || (req.user.role === 'customer' && bill.customer_id !== req.user.customer_id)) throw notFound('Invoice not found.');
  const items = await query('SELECT * FROM bill_items WHERE bill_id = ? ORDER BY line_no', [bill.id]);
  const order = await one(
    `SELECT o.*, pz.name AS pickup_zone_name, dz.name AS delivery_zone_name FROM orders o
       JOIN delivery_zones pz ON pz.id = o.pickup_zone_id JOIN delivery_zones dz ON dz.id = o.delivery_zone_id WHERE o.id = ?`, [bill.order_id]);
  const packages = await query('SELECT tracking_number, description, weight_kg, length_cm, width_cm, height_cm, status_code FROM packages WHERE order_id = ?', [bill.order_id]);
  res.json({ bill, items, order, packages });
}));

r.post('/orders/:orderId/generate', requireRole('finance', 'manager'), ah(async (req, res) => {
  const orderId = idParam(req.params.orderId);
  const billId = await tx(async (c) => {
    const [[o]] = await c.query('SELECT o.status, c.user_id, o.order_number FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.id = ?', [orderId]);
    if (!o) throw notFound('Order not found.');
    if (o.status === 'CANCELLED') throw conflict('Cancelled orders cannot be billed.');
    const [[existing]] = await c.query('SELECT id FROM bills WHERE order_id = ?', [orderId]);
    const id = await generateBill(c, orderId, req.user.id);
    await notify(c, o.user_id, existing ? `Invoice updated for ${o.order_number}` : `Invoice issued for ${o.order_number}`, 'You can view the itemised invoice in your account.', `#/billing/${id}`);
    return id;
  });
  res.status(201).json({ bill_id: billId });
}));

r.post('/bills/:id/status', requireRole('finance'), ah(async (req, res) => {
  const id = idParam(req.params.id);
  const { status } = check(req.body, { status: { type: 'enum', required: true, values: ['PAID', 'UNPAID', 'VOID'], label: 'Status' } });
  await tx(async (c) => {
    const [[b]] = await c.query('SELECT * FROM bills WHERE id = ? FOR UPDATE', [id]);
    if (!b) throw notFound('Invoice not found.');
    if (b.status === 'VOID') throw conflict('Void invoices cannot be changed.');
    if (b.status === status) throw conflict(`Invoice is already ${status}.`);
    await c.query(`UPDATE bills SET status = ?, paid_at = ${status === 'PAID' ? 'UTC_TIMESTAMP()' : 'NULL'}, updated_by = ? WHERE id = ?`, [status, req.user.id, id]);
  });
  res.json({ ok: true });
}));

// ---------- Pricing rules (demonstration rates, editable by Finance) ----------

r.get('/pricing', ah(async (_req, res) => {
  res.json({
    zones: await query('SELECT * FROM delivery_zones ORDER BY id'),
    settings: await query('SELECT * FROM pricing_settings ORDER BY setting_key'),
  });
}));

r.put('/pricing', requireRole('finance'), ah(async (req, res) => {
  const zones = Array.isArray(req.body.zones) ? req.body.zones : [];
  const settings = req.body.settings && typeof req.body.settings === 'object' ? req.body.settings : {};
  const errors = {};
  const cleanZones = zones.map((z, i) => {
    const out = {};
    for (const k of ['id', 'base_fee', 'per_kg_fee', 'transit_days']) {
      const n = Number(z[k]);
      if (!Number.isFinite(n) || n < 0 || n > 10000) errors[`zones.${i}.${k}`] = `${k} must be a number between 0 and 10000.`;
      out[k] = n;
    }
    return out;
  });
  const known = (await query('SELECT setting_key FROM pricing_settings')).map((s) => s.setting_key);
  for (const [k, v] of Object.entries(settings)) {
    if (!known.includes(k)) errors[k] = 'Unknown setting.';
    else if (!Number.isFinite(Number(v)) || Number(v) < 0) errors[k] = 'Must be a non-negative number.';
    else if (k === 'volumetric_divisor' && Number(v) < 1000) errors[k] = 'Divisor must be at least 1000.';
  }
  if (Object.keys(errors).length) throw badRequest('Please correct the pricing values.', errors);
  await tx(async (c) => {
    for (const z of cleanZones) {
      await c.query('UPDATE delivery_zones SET base_fee = ?, per_kg_fee = ?, transit_days = ? WHERE id = ?', [z.base_fee, z.per_kg_fee, Math.round(z.transit_days), z.id]);
    }
    for (const [k, v] of Object.entries(settings)) await c.query('UPDATE pricing_settings SET value = ? WHERE setting_key = ?', [Number(v), k]);
  });
  res.json({ ok: true });
}));

export default r;
