import { Router } from 'express';
import { query, one, tx } from '../config/db.js';
import { ah, badRequest, conflict, notFound, ApiError } from '../lib/errors.js';
import { notifyRole } from '../services/notifications.js';
import { addEvent, lockPackage } from '../services/tracking.js';

const r = Router();
const TN = /^[A-Z0-9-]{6,24}$/;

function cleanTn(raw) {
  const tn = String(raw || '').trim().toUpperCase();
  if (!TN.test(tn)) throw badRequest('Please enter a valid tracking number (e.g. HK100001234LM).');
  return tn;
}

/** Human-readable "where is it now" derived from status + warehouse. */
function currentStage(p) {
  switch (p.status_code) {
    case 'ORDER_CREATED': return 'Awaiting drop-off / collection';
    case 'RECEIVED_AT_WAREHOUSE':
    case 'STORED':
    case 'RETURN_PENDING': return p.warehouse_name ? `${p.warehouse_name} (${p.warehouse_district})` : 'Warehouse';
    case 'TRANSFER_IN_TRANSIT': return `Moving to ${p.transfer_to || 'another warehouse'}`;
    case 'ASSIGNED': return p.warehouse_name ? `${p.warehouse_name} — awaiting driver pickup` : 'Awaiting driver pickup';
    case 'PICKED_UP':
    case 'IN_TRANSIT': return 'With delivery driver';
    case 'OUT_FOR_DELIVERY': return 'Out for delivery in your area';
    case 'FAILED_DELIVERY': return p.warehouse_name ? `Returned to ${p.warehouse_name} after failed attempt` : 'Delivery attempt failed';
    case 'DELIVERED': return 'Delivered to recipient';
    case 'RETURNED': return 'Returned to sender';
    default: return '—';
  }
}

// Public tracking: anyone with the tracking number sees status/history,
// but personal details are only shown to the order owner and staff.
r.get('/:tn', ah(async (req, res) => {
  const t0 = process.hrtime.bigint();
  const tn = cleanTn(req.params.tn);
  const p = await one(
    `SELECT p.id, p.tracking_number, p.status_code, p.order_id, p.weight_kg, p.description, p.delivery_attempts,
            p.receipt_confirmed_at, p.updated_at, s.label AS status_label, s.stage, s.is_terminal,
            w.name AS warehouse_name, w.district AS warehouse_district, l.code AS location_code,
            o.order_number, o.customer_id, o.estimated_delivery_date, o.service_level, o.recipient_name,
            o.delivery_address, dz.name AS delivery_zone_name, pz.name AS pickup_zone_name,
            (SELECT tw.name FROM warehouse_transfers t JOIN warehouses tw ON tw.id = t.to_warehouse_id
              WHERE t.package_id = p.id AND t.status = 'IN_TRANSIT' LIMIT 1) AS transfer_to
       FROM packages p
       JOIN package_statuses s ON s.code = p.status_code
       JOIN orders o ON o.id = p.order_id
       JOIN delivery_zones dz ON dz.id = o.delivery_zone_id
       JOIN delivery_zones pz ON pz.id = o.pickup_zone_id
       LEFT JOIN warehouses w ON w.id = p.current_warehouse_id
       LEFT JOIN storage_locations l ON l.id = p.storage_location_id
      WHERE p.tracking_number = ?`,
    [tn],
  );
  if (!p) throw notFound(`No package found with tracking number ${tn}.`);
  const u = req.user;
  const privileged = u && (u.role !== 'customer' || u.customer_id === p.customer_id);
  const events = await query(
    `SELECT e.status_code, s.label AS status_label, e.description, e.location_text, e.warehouse_id, e.created_at
       FROM tracking_events e JOIN package_statuses s ON s.code = e.status_code
      WHERE e.package_id = ? ORDER BY e.created_at DESC, e.id DESC`,
    [p.id],
  );
  const lastEvent = events[0];
  const body = {
    tracking_number: p.tracking_number,
    status: { code: p.status_code, label: p.status_label, stage: p.stage, is_terminal: !!p.is_terminal },
    current_location: currentStage(p),
    last_updated: lastEvent ? lastEvent.created_at : p.updated_at,
    estimated_delivery_date: p.is_terminal ? null : p.estimated_delivery_date,
    estimate_note: 'Estimated date only — based on service level and delivery zone; not guaranteed.',
    service_level: p.service_level,
    route: { from_zone: p.pickup_zone_name, to_zone: p.delivery_zone_name },
    delivery_attempts: p.delivery_attempts,
    receipt_confirmed_at: p.receipt_confirmed_at,
    can_confirm_receipt: p.status_code === 'DELIVERED' && !p.receipt_confirmed_at,
    events: events.map((e) => ({
      status_code: e.status_code,
      status_label: e.status_label,
      description: e.description,
      // Public viewers only see warehouse locations, never personal addresses.
      location: privileged || e.warehouse_id ? e.location_text : null,
      created_at: e.created_at,
    })),
    is_owner_view: !!privileged,
  };
  if (privileged) {
    Object.assign(body, {
      order_id: p.order_id,
      order_number: p.order_number,
      description: p.description,
      weight_kg: p.weight_kg,
      recipient_name: p.recipient_name,
      delivery_address: p.delivery_address,
      storage_location: p.location_code,
    });
  }
  res.set('Server-Timing', `db;dur=${(Number(process.hrtime.bigint() - t0) / 1e6).toFixed(1)}`);
  res.json(body);
}));

// Receiver confirmation. The order owner (logged in) can confirm directly;
// a receiver without an account must prove they are the recipient with the
// last 4 digits of the recipient phone number on the order.
const attempts = new Map();
r.post('/:tn/confirm-receipt', ah(async (req, res) => {
  const tn = cleanTn(req.params.tn);
  const key = `${tn}|${req.ip}`;
  const a = attempts.get(key) || { n: 0, t: Date.now() };
  if (Date.now() - a.t > 15 * 60_000) { a.n = 0; a.t = Date.now(); }
  if (a.n >= 5) throw new ApiError(429, 'Too many attempts. Please try again later.');

  await tx(async (c) => {
    const [[row]] = await c.query(
      'SELECT p.id FROM packages p WHERE p.tracking_number = ?', [tn]);
    if (!row) throw notFound(`No package found with tracking number ${tn}.`);
    const pkg = await lockPackage(c, row.id);
    const [[order]] = await c.query('SELECT recipient_phone, recipient_name FROM orders WHERE id = ?', [pkg.order_id]);
    const isOwner = req.user?.role === 'customer' && req.user.customer_id === pkg.customer_id;
    if (!isOwner) {
      const last4 = String(req.body?.phone_last4 || '').trim();
      const digits = order.recipient_phone.replace(/\D/g, '');
      if (!/^\d{4}$/.test(last4) || !digits.endsWith(last4)) {
        a.n++; attempts.set(key, a);
        throw badRequest('Verification failed: the last 4 digits do not match the recipient phone number.', { phone_last4: 'Does not match.' });
      }
    }
    if (pkg.status_code !== 'DELIVERED') throw conflict('Receipt can only be confirmed after the package has been delivered.');
    if (pkg.receipt_confirmed_at) throw conflict('Receipt has already been confirmed for this package.');
    await c.query('UPDATE packages SET receipt_confirmed_at = UTC_TIMESTAMP() WHERE id = ?', [pkg.id]);
    await addEvent(c, pkg.id, 'DELIVERED', {
      actorId: req.user?.id,
      description: isOwner ? 'Receipt confirmed by customer.' : `Receipt confirmed by recipient (${order.recipient_name}).`,
    });
    await notifyRole(c, 'manager', `Receipt confirmed: ${tn}`, `Recipient confirmed receipt of ${tn}.`, `#/track/${tn}`);
  });
  attempts.delete(key);
  res.json({ ok: true });
}));

export default r;
