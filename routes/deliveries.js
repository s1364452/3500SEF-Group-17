import { Router } from 'express';
import { query, one, tx, now, today as todayStr } from '../config/db.js';
import { ah, badRequest, conflict, notFound, forbidden } from '../lib/errors.js';
import { check, idParam } from '../lib/validate.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { deliveryNumber } from '../lib/ids.js';
import { lockPackage, transitionPackage, addBusinessDays, MAX_DELIVERY_ATTEMPTS } from '../services/tracking.js';
import { lockDelivery, assertOwnTask, pickUp, failDelivery, startReturn, refreshDriverAvailability } from '../services/delivery.js';
import { notify } from '../services/notifications.js';

const r = Router();
r.use(requireAuth);

const OPEN = "('ASSIGNED','PICKED_UP','IN_TRANSIT','OUT_FOR_DELIVERY')";

const DELIVERY_SELECT = `
  SELECT d.*, p.tracking_number, p.status_code AS package_status, s.label AS package_status_label,
         p.description AS package_description, p.weight_kg, p.is_fragile, p.delivery_attempts,
         o.id AS order_id, o.order_number, o.recipient_name, o.recipient_phone, o.delivery_address, o.service_level,
         o.notes AS order_notes, dz.name AS delivery_zone_name,
         u.full_name AS driver_name, dr.vehicle_plate, w.name AS origin_warehouse_name, w.address AS origin_warehouse_address
    FROM deliveries d
    JOIN packages p ON p.id = d.package_id
    JOIN package_statuses s ON s.code = p.status_code
    JOIN orders o ON o.id = p.order_id
    JOIN delivery_zones dz ON dz.id = o.delivery_zone_id
    JOIN drivers dr ON dr.id = d.driver_id
    JOIN users u ON u.id = dr.user_id
    JOIN warehouses w ON w.id = d.origin_warehouse_id`;

// ---------------- Drivers ----------------

r.get('/drivers', requireRole('manager', 'warehouse'), ah(async (_req, res) => {
  const drivers = await query(
    `SELECT dr.id, u.full_name, u.phone, u.email, dr.license_number, dr.vehicle_plate, dr.vehicle_type, dr.availability,
            w.name AS base_warehouse_name, dr.base_warehouse_id,
            (SELECT COUNT(*) FROM deliveries d WHERE d.driver_id = dr.id AND d.status IN ${OPEN}) AS active_tasks,
            (SELECT COUNT(*) FROM warehouse_transfers t WHERE t.driver_id = dr.id AND t.status IN ('DRIVER_ASSIGNED','IN_TRANSIT')) AS active_transfers,
            (SELECT COUNT(*) FROM deliveries d WHERE d.driver_id = dr.id AND d.status = 'DELIVERED') AS delivered_count,
            (SELECT COUNT(*) FROM deliveries d WHERE d.driver_id = dr.id AND d.status = 'FAILED') AS failed_count
       FROM drivers dr JOIN users u ON u.id = dr.user_id LEFT JOIN warehouses w ON w.id = dr.base_warehouse_id
      WHERE u.is_active = 1
      ORDER BY FIELD(dr.availability,'available','on_duty','off_duty'), u.full_name`,
  );
  res.json({ drivers });
}));

r.put('/drivers/:id/availability', requireRole('manager', 'driver'), ah(async (req, res) => {
  const driverId = idParam(req.params.id);
  if (req.user.role === 'driver' && req.user.driver_id !== driverId) throw forbidden('You can only change your own availability.');
  const { availability } = check(req.body, { availability: { type: 'enum', required: true, values: ['available', 'on_duty', 'off_duty'] } });
  const d = await one('SELECT id FROM drivers WHERE id = ?', [driverId]);
  if (!d) throw notFound('Driver not found.');
  await query('UPDATE drivers SET availability = ? WHERE id = ?', [availability, driverId]);
  res.json({ ok: true });
}));

// ---------------- Manager: planning & monitoring ----------------

/** Packages that can be assigned: stored (and not in an open transfer) or failed and awaiting redelivery. */
r.get('/ready', requireRole('manager'), ah(async (_req, res) => {
  const packages = await query(
    `SELECT p.id, p.tracking_number, p.status_code, s.label AS status_label, p.weight_kg, p.description, p.is_fragile,
            p.delivery_attempts, w.id AS warehouse_id, w.name AS warehouse_name, l.code AS location_code,
            o.order_number, o.recipient_name, o.delivery_address, o.service_level, o.estimated_delivery_date,
            dz.name AS delivery_zone_name, dz.code AS delivery_zone_code
       FROM packages p
       JOIN package_statuses s ON s.code = p.status_code
       JOIN orders o ON o.id = p.order_id
       JOIN delivery_zones dz ON dz.id = o.delivery_zone_id
       LEFT JOIN warehouses w ON w.id = p.current_warehouse_id
       LEFT JOIN storage_locations l ON l.id = p.storage_location_id
      WHERE p.status_code IN ('STORED','FAILED_DELIVERY') AND p.current_warehouse_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM warehouse_transfers t WHERE t.package_id = p.id AND t.status IN ('REQUESTED','DRIVER_ASSIGNED','IN_TRANSIT'))
      ORDER BY o.service_level = 'express' DESC, o.estimated_delivery_date, p.id`,
  );
  res.json({ packages, max_attempts: MAX_DELIVERY_ATTEMPTS });
}));

r.get('/', requireRole('manager'), ah(async (req, res) => {
  const where = [];
  const params = [];
  if (req.query.status === 'open') where.push(`d.status IN ${OPEN}`);
  else if (req.query.status) { where.push('d.status = ?'); params.push(String(req.query.status)); }
  if (req.query.driver_id) { where.push('d.driver_id = ?'); params.push(Number(req.query.driver_id)); }
  const rows = await query(
    `${DELIVERY_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY d.updated_at DESC, d.id DESC LIMIT 300`,
    params,
  );
  res.json({ deliveries: rows });
}));

/** Assign one or more packages to a driver (also used for redelivery of failed parcels). */
r.post('/assign', requireRole('manager'), ah(async (req, res) => {
  const data = check(req.body, {
    driver_id: { type: 'int', required: true, min: 1, label: 'Driver' },
    scheduled_date: { type: 'date', label: 'Scheduled date' },
    notes: { type: 'string', maxLen: 500, label: 'Notes' },
  });
  const ids = Array.isArray(req.body.package_ids) ? [...new Set(req.body.package_ids.map(Number))] : [];
  if (!ids.length || ids.some((n) => !Number.isInteger(n) || n <= 0)) throw badRequest('Select at least one package to assign.', { package_ids: 'Select at least one package.' });
  const today = todayStr();
  const scheduled = data.scheduled_date || today;
  if (scheduled < today) throw badRequest('Scheduled date cannot be in the past.', { scheduled_date: 'Cannot be in the past.' });

  const created = await tx(async (c) => {
    const [[driver]] = await c.query(
      'SELECT dr.*, u.full_name, u.is_active FROM drivers dr JOIN users u ON u.id = dr.user_id WHERE dr.id = ? FOR UPDATE', [data.driver_id]);
    if (!driver || !driver.is_active) throw notFound('Driver not found.');
    if (driver.availability === 'off_duty') throw conflict(`${driver.full_name} is off duty and cannot receive new deliveries.`);
    const out = [];
    for (const pid of ids) {
      const pkg = await lockPackage(c, pid);
      if (!['STORED', 'FAILED_DELIVERY'].includes(pkg.status_code)) {
        throw conflict(`${pkg.tracking_number} cannot be assigned: it must be stored at a warehouse first (current status ${pkg.status_code}).`);
      }
      if (!pkg.current_warehouse_id) throw conflict(`${pkg.tracking_number} has no current warehouse.`);
      const [[openTransfer]] = await c.query(
        "SELECT transfer_number FROM warehouse_transfers WHERE package_id = ? AND status IN ('REQUESTED','DRIVER_ASSIGNED','IN_TRANSIT')", [pid]);
      if (openTransfer) throw conflict(`${pkg.tracking_number} has an open warehouse transfer (${openTransfer.transfer_number}).`);
      if (pkg.delivery_attempts >= MAX_DELIVERY_ATTEMPTS) throw conflict(`${pkg.tracking_number} reached the maximum of ${MAX_DELIVERY_ATTEMPTS} attempts and must be returned.`);
      const attempt = pkg.delivery_attempts + 1;
      const number = await deliveryNumber(c);
      const [d] = await c.query(
        `INSERT INTO deliveries (delivery_number, package_id, driver_id, origin_warehouse_id, assigned_by, attempt_no, scheduled_date, notes)
         VALUES (?,?,?,?,?,?,?,?)`,
        [number, pid, driver.id, pkg.current_warehouse_id, req.user.id, attempt, scheduled, data.notes],
      );
      const redelivery = pkg.status_code === 'FAILED_DELIVERY';
      if (redelivery) {
        await c.query('UPDATE orders SET estimated_delivery_date = ? WHERE id = ?', [
          scheduled > today ? scheduled : addBusinessDays(now(), 1), pkg.order_id]);
      }
      await transitionPackage(c, pkg, 'ASSIGNED', {
        actorId: req.user.id,
        warehouseId: pkg.current_warehouse_id,
        description: redelivery
          ? `Redelivery scheduled (attempt ${attempt}) for ${scheduled}.`
          : `Assigned for delivery on ${scheduled}.`,
      });
      await notify(c, driver.user_id, `New delivery task ${number}`, `${pkg.tracking_number} scheduled for ${scheduled}${redelivery ? ' (redelivery)' : ''}.`, `#/driver/tasks/${d.insertId}`);
      out.push({ id: d.insertId, delivery_number: number, tracking_number: pkg.tracking_number });
    }
    await refreshDriverAvailability(c, driver.id);
    return out;
  });
  res.status(201).json({ deliveries: created });
}));

/** Cancel an assignment that has not been picked up yet (package goes back to storage). */
r.post('/:id/cancel', requireRole('manager'), ah(async (req, res) => {
  const id = idParam(req.params.id);
  await tx(async (c) => {
    const d = await lockDelivery(c, id);
    if (d.status !== 'ASSIGNED') throw conflict('Only tasks that have not been picked up can be cancelled.');
    const pkg = await lockPackage(c, d.package_id);
    await c.query("UPDATE deliveries SET status = 'CANCELLED', completed_at = UTC_TIMESTAMP() WHERE id = ?", [id]);
    if (pkg.storage_location_id) {
      await transitionPackage(c, pkg, 'STORED', { actorId: req.user.id, warehouseId: pkg.current_warehouse_id, description: 'Delivery assignment cancelled; parcel remains in storage.' });
    } else {
      // A redelivery that was cancelled: the parcel goes back to waiting for the manager's decision.
      await transitionPackage(c, pkg, 'FAILED_DELIVERY', { actorId: req.user.id, warehouseId: pkg.current_warehouse_id, description: 'Redelivery assignment cancelled; awaiting a new decision.' });
    }
    await notify(c, d.driver_user_id, `Task cancelled: ${d.delivery_number}`, `${pkg.tracking_number} was removed from your list.`, '#/driver');
    await refreshDriverAvailability(c, d.driver_id);
  });
  res.json({ ok: true });
}));

/** Manager decision after a failed attempt (or for a stored parcel): return to sender. */
r.post('/packages/:id/return', requireRole('manager'), ah(async (req, res) => {
  const pid = idParam(req.params.id);
  const { reason } = check(req.body, { reason: { type: 'string', required: true, maxLen: 255, label: 'Reason' } });
  const number = await tx(async (c) => {
    const pkg = await lockPackage(c, pid);
    if (!['FAILED_DELIVERY', 'STORED'].includes(pkg.status_code)) throw conflict(`Returns can only be started for stored or failed parcels (current: ${pkg.status_code}).`);
    return startReturn(c, pkg, reason, req.user);
  });
  res.status(201).json({ return_number: number });
}));

r.get('/exceptions', requireRole('manager'), ah(async (_req, res) => {
  const failed = await query(
    `SELECT p.id, p.tracking_number, p.status_code, s.label AS status_label, p.delivery_attempts, o.order_number,
            o.recipient_name, o.delivery_address, w.name AS warehouse_name,
            (SELECT d.failure_reason FROM deliveries d WHERE d.package_id = p.id AND d.status = 'FAILED' ORDER BY d.id DESC LIMIT 1) AS last_failure,
            (SELECT d.was_rejected FROM deliveries d WHERE d.package_id = p.id AND d.status = 'FAILED' ORDER BY d.id DESC LIMIT 1) AS was_rejected,
            (SELECT r.return_number FROM return_requests r WHERE r.package_id = p.id ORDER BY r.id DESC LIMIT 1) AS return_number,
            p.updated_at
       FROM packages p JOIN package_statuses s ON s.code = p.status_code JOIN orders o ON o.id = p.order_id
       LEFT JOIN warehouses w ON w.id = p.current_warehouse_id
      WHERE p.status_code IN ('FAILED_DELIVERY','RETURN_PENDING')
      ORDER BY p.updated_at DESC`,
  );
  const returns = await query(
    `SELECT r.*, p.tracking_number, s.label AS package_status_label
       FROM return_requests r JOIN packages p ON p.id = r.package_id JOIN package_statuses s ON s.code = p.status_code
      ORDER BY r.created_at DESC LIMIT 100`,
  );
  const attempts = await query(
    `SELECT d.id, d.delivery_number, d.attempt_no, d.failure_reason, d.was_rejected, d.completed_at,
            p.tracking_number, u.full_name AS driver_name
       FROM deliveries d JOIN packages p ON p.id = d.package_id JOIN drivers dr ON dr.id = d.driver_id JOIN users u ON u.id = dr.user_id
      WHERE d.status = 'FAILED' ORDER BY d.completed_at DESC LIMIT 100`,
  );
  res.json({ open: failed, returns, failed_attempts: attempts, max_attempts: MAX_DELIVERY_ATTEMPTS });
}));

// ---------------- Driver: own tasks ----------------

r.get('/my', requireRole('driver'), ah(async (req, res) => {
  const active = await query(`${DELIVERY_SELECT} WHERE d.driver_id = ? AND d.status IN ${OPEN} ORDER BY d.scheduled_date, d.id`, [req.user.driver_id]);
  const history = await query(
    `${DELIVERY_SELECT} WHERE d.driver_id = ? AND d.status IN ('DELIVERED','FAILED','CANCELLED') ORDER BY d.completed_at DESC LIMIT 100`,
    [req.user.driver_id]);
  const transfers = await query(
    `SELECT t.*, p.tracking_number, fw.name AS from_warehouse_name, fw.address AS from_address,
            tw.name AS to_warehouse_name, tw.address AS to_address
       FROM warehouse_transfers t JOIN packages p ON p.id = t.package_id
       JOIN warehouses fw ON fw.id = t.from_warehouse_id JOIN warehouses tw ON tw.id = t.to_warehouse_id
      WHERE t.driver_id = ? AND t.status IN ('DRIVER_ASSIGNED','IN_TRANSIT') ORDER BY t.requested_at`,
    [req.user.driver_id]);
  const driver = await one('SELECT availability, vehicle_plate, vehicle_type FROM drivers WHERE id = ?', [req.user.driver_id]);
  res.json({ driver, active, history, transfers });
}));

r.get('/:id', requireRole('driver', 'manager'), ah(async (req, res) => {
  const id = idParam(req.params.id);
  const d = await one(`${DELIVERY_SELECT} WHERE d.id = ?`, [id]);
  if (!d) throw notFound('Delivery task not found.');
  assertOwnTask(req.user, d);
  const proof = await one('SELECT id, received_by_name, signature_data, photo_data, notes, delivered_at FROM delivery_proofs WHERE delivery_id = ?', [id]);
  const events = await query(
    `SELECT e.status_code, s.label AS status_label, e.description, e.location_text, e.created_at
       FROM tracking_events e JOIN package_statuses s ON s.code = e.status_code WHERE e.package_id = ? ORDER BY e.created_at DESC, e.id DESC`,
    [d.package_id]);
  const maps = (addr) => `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(addr + ', Hong Kong')}`;
  res.json({
    delivery: d,
    proof,
    events,
    directions: { to_recipient: maps(d.delivery_address), to_warehouse: maps(d.origin_warehouse_address) },
  });
}));

r.post('/:id/pickup', requireRole('driver'), ah(async (req, res) => {
  const id = idParam(req.params.id);
  await tx(async (c) => {
    const d = await lockDelivery(c, id);
    assertOwnTask(req.user, d);
    await pickUp(c, d, req.user);
  });
  res.json({ ok: true });
}));

r.post('/:id/status', requireRole('driver'), ah(async (req, res) => {
  const id = idParam(req.params.id);
  const { status, note } = check(req.body, {
    status: { type: 'enum', required: true, values: ['IN_TRANSIT', 'OUT_FOR_DELIVERY'], label: 'Status' },
    note: { type: 'string', maxLen: 200, label: 'Note' },
  });
  await tx(async (c) => {
    const d = await lockDelivery(c, id);
    assertOwnTask(req.user, d);
    const valid = { IN_TRANSIT: ['PICKED_UP'], OUT_FOR_DELIVERY: ['PICKED_UP', 'IN_TRANSIT'] };
    if (!valid[status].includes(d.status)) throw conflict(`Cannot change task from ${d.status} to ${status}. Confirm pickup first.`);
    const pkg = await lockPackage(c, d.package_id);
    const [[o]] = await c.query('SELECT dz.name FROM orders o JOIN delivery_zones dz ON dz.id = o.delivery_zone_id WHERE o.id = ?', [pkg.order_id]);
    await transitionPackage(c, pkg, status, {
      actorId: req.user.id,
      locationText: status === 'OUT_FOR_DELIVERY' ? o.name : 'En route',
      description: note || (status === 'IN_TRANSIT' ? 'Package in transit to the delivery area.' : `Out for delivery with ${d.driver_name}.`),
    });
    await c.query('UPDATE deliveries SET status = ? WHERE id = ?', [status, id]);
  });
  res.json({ ok: true });
}));

const DATA_URL = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/;

r.post('/:id/deliver', requireRole('driver'), ah(async (req, res) => {
  const id = idParam(req.params.id);
  const data = check(req.body, {
    received_by_name: { type: 'string', required: true, maxLen: 100, label: 'Received by' },
    notes: { type: 'string', maxLen: 255, label: 'Notes' },
  });
  const sig = req.body.signature_data || null;
  const photo = req.body.photo_data || null;
  const errors = {};
  if (!sig && !photo) errors.signature_data = 'A recipient signature or a photo is required as proof of delivery.';
  if (sig && (typeof sig !== 'string' || !DATA_URL.test(sig) || sig.length > 1_000_000)) errors.signature_data = 'Invalid signature image.';
  if (photo && (typeof photo !== 'string' || !DATA_URL.test(photo) || photo.length > 2_000_000)) errors.photo_data = 'Photo must be a PNG/JPEG under 1.5 MB.';
  if (Object.keys(errors).length) throw badRequest('Proof of delivery is incomplete.', errors);

  await tx(async (c) => {
    const d = await lockDelivery(c, id);
    assertOwnTask(req.user, d);
    if (d.status !== 'OUT_FOR_DELIVERY') throw conflict('A package can only be marked delivered while it is "Out for Delivery" (pick it up and start delivery first).');
    const pkg = await lockPackage(c, d.package_id);
    await c.query(
      'INSERT INTO delivery_proofs (delivery_id, received_by_name, signature_data, photo_data, notes, delivered_at) VALUES (?,?,?,?,?,UTC_TIMESTAMP())',
      [id, data.received_by_name, sig, photo, data.notes],
    );
    await c.query("UPDATE deliveries SET status = 'DELIVERED', completed_at = UTC_TIMESTAMP() WHERE id = ?", [id]);
    await transitionPackage(c, pkg, 'DELIVERED', {
      actorId: req.user.id,
      description: `Delivered — received by ${data.received_by_name}${sig ? ' (signature captured)' : ''}${photo ? ' (photo captured)' : ''}.`,
      set: { delivery_attempts: pkg.delivery_attempts + 1 },
    });
    await refreshDriverAvailability(c, d.driver_id);
  });
  res.json({ ok: true });
}));

r.post('/:id/fail', requireRole('driver'), ah(async (req, res) => {
  const id = idParam(req.params.id);
  const data = check(req.body, {
    reason: { type: 'string', required: true, maxLen: 200, label: 'Reason' },
    rejected: { type: 'bool', default: false },
    notes: { type: 'string', maxLen: 500, label: 'Notes' },
  });
  const result = await tx(async (c) => {
    const d = await lockDelivery(c, id);
    assertOwnTask(req.user, d);
    return failDelivery(c, d, req.user, data);
  });
  res.json({ ok: true, ...result });
}));

export default r;
