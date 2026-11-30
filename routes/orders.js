import { Router } from 'express';
import { query, one, tx, getPool, now } from '../config/db.js';
import { ah, badRequest, forbidden, notFound, conflict } from '../lib/errors.js';
import { check, validate, idParam } from '../lib/validate.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { orderNumber, trackingNumber } from '../lib/ids.js';
import { addEvent, addBusinessDays, lockPackage, transitionPackage, refreshOrderStatus } from '../services/tracking.js';
import { loadPricing, calculateCharges } from '../services/pricing.js';
import { generateBill } from '../services/billing.js';
import { notifyRole } from '../services/notifications.js';

const r = Router();
r.use(requireAuth);

const ORDER_FIELDS = {
  sender_name: { type: 'string', required: true, maxLen: 100, label: 'Sender name' },
  sender_phone: { type: 'phone', required: true, label: 'Sender phone' },
  pickup_address: { type: 'string', required: true, minLen: 5, maxLen: 255, label: 'Pickup address' },
  pickup_zone_id: { type: 'int', required: true, min: 1, label: 'Pickup zone' },
  recipient_name: { type: 'string', required: true, maxLen: 100, label: 'Recipient name' },
  recipient_phone: { type: 'phone', required: true, label: 'Recipient phone' },
  recipient_email: { type: 'email', label: 'Recipient email' },
  delivery_address: { type: 'string', required: true, minLen: 5, maxLen: 255, label: 'Delivery address' },
  delivery_zone_id: { type: 'int', required: true, min: 1, label: 'Delivery zone' },
  service_level: { type: 'enum', values: ['standard', 'express'], default: 'standard', label: 'Service level' },
  notes: { type: 'string', maxLen: 500, label: 'Notes' },
};

const PACKAGE_FIELDS = {
  description: { type: 'string', required: true, maxLen: 200, label: 'Description' },
  weight_kg: { type: 'number', required: true, min: 0.1, max: 70, label: 'Weight (kg)' },
  length_cm: { type: 'number', required: true, min: 1, max: 200, label: 'Length (cm)' },
  width_cm: { type: 'number', required: true, min: 1, max: 200, label: 'Width (cm)' },
  height_cm: { type: 'number', required: true, min: 1, max: 200, label: 'Height (cm)' },
  declared_value: { type: 'number', min: 0, max: 100000, default: 0, label: 'Declared value' },
  is_fragile: { type: 'bool', default: false, label: 'Fragile' },
};

/** Validates an order payload including its packages array. */
async function validateOrder(body) {
  const { out: order, errors } = validate(body, ORDER_FIELDS);
  const pkgs = Array.isArray(body?.packages) ? body.packages : [];
  if (pkgs.length === 0) errors.packages = 'Add at least one package.';
  if (pkgs.length > 10) errors.packages = 'An order can contain at most 10 packages.';
  const packages = pkgs.slice(0, 10).map((p, i) => {
    const v = validate(p, PACKAGE_FIELDS, { prefix: `packages.${i}.` });
    Object.assign(errors, v.errors);
    return v.out;
  });
  const zoneIds = (await query('SELECT id FROM delivery_zones')).map((z) => z.id);
  if (order.pickup_zone_id && !zoneIds.includes(order.pickup_zone_id)) errors.pickup_zone_id = 'Unknown pickup zone.';
  if (order.delivery_zone_id && !zoneIds.includes(order.delivery_zone_id)) errors.delivery_zone_id = 'Unknown delivery zone.';
  if (Object.keys(errors).length) throw badRequest('Please correct the highlighted fields.', errors);
  return { order, packages };
}

/** Loads an order the current user is allowed to see (404 for others, to avoid leaking IDs). */
export async function loadOrderFor(user, orderId) {
  const order = await one(
    `SELECT o.*, pz.name AS pickup_zone_name, dz.name AS delivery_zone_name,
            u.full_name AS customer_name, u.email AS customer_email, c.company_name
       FROM orders o
       JOIN delivery_zones pz ON pz.id = o.pickup_zone_id
       JOIN delivery_zones dz ON dz.id = o.delivery_zone_id
       JOIN customers c ON c.id = o.customer_id
       JOIN users u ON u.id = c.user_id
      WHERE o.id = ?`,
    [orderId],
  );
  if (!order) throw notFound('Order not found.');
  if (user.role === 'customer' && order.customer_id !== user.customer_id) throw notFound('Order not found.');
  if (user.role === 'driver') throw forbidden('Drivers can view orders only through their assigned delivery tasks.');
  return order;
}

// ---- Price quote (used by the order form before submitting) ----
r.post('/quote', ah(async (req, res) => {
  const { order, packages } = await validateOrder(req.body);
  const pricing = await loadPricing(getPool());
  res.json({ quote: calculateCharges(order, packages, pricing) });
}));

// ---- Create order (customers; managers may create on behalf of a customer) ----
r.post('/', requireRole('customer', 'manager'), ah(async (req, res) => {
  const { order, packages } = await validateOrder(req.body);
  let customerId = req.user.customer_id;
  if (req.user.role === 'manager') {
    customerId = Number(req.body.customer_id);
    if (!customerId || !(await one('SELECT id FROM customers WHERE id = ?', [customerId]))) {
      throw badRequest('Please choose the customer this order belongs to.', { customer_id: 'Customer is required.' });
    }
  }
  const zone = await one('SELECT transit_days FROM delivery_zones WHERE id = ?', [order.delivery_zone_id]);
  const eta = addBusinessDays(now(), order.service_level === 'express' ? 1 : zone.transit_days);

  const result = await tx(async (c) => {
    const number = await orderNumber(c);
    const [o] = await c.query(
      `INSERT INTO orders (order_number, customer_id, sender_name, sender_phone, pickup_address, pickup_zone_id,
         recipient_name, recipient_phone, recipient_email, delivery_address, delivery_zone_id, service_level,
         notes, estimated_delivery_date, created_by)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [number, customerId, order.sender_name, order.sender_phone, order.pickup_address, order.pickup_zone_id,
        order.recipient_name, order.recipient_phone, order.recipient_email, order.delivery_address,
        order.delivery_zone_id, order.service_level, order.notes, eta, req.user.id],
    );
    const created = [];
    for (const p of packages) {
      const tn = await trackingNumber(c);
      const [pr] = await c.query(
        `INSERT INTO packages (tracking_number, order_id, description, weight_kg, length_cm, width_cm, height_cm,
           declared_value, is_fragile) VALUES (?,?,?,?,?,?,?,?,?)`,
        [tn, o.insertId, p.description, p.weight_kg, p.length_cm, p.width_cm, p.height_cm, p.declared_value, p.is_fragile ? 1 : 0],
      );
      await addEvent(c, pr.insertId, 'ORDER_CREATED', {
        actorId: req.user.id,
        description: `Order ${number} created. Awaiting drop-off at a warehouse.`,
        locationText: order.pickup_address,
      });
      created.push({ id: pr.insertId, tracking_number: tn });
    }
    await notifyRole(c, 'warehouse', `New order ${number}`, `${packages.length} package(s) expected for check-in.`, '#/warehouse');
    return { id: o.insertId, order_number: number, packages: created };
  });
  res.status(201).json({ order: result });
}));

// ---- List / search / filter orders ----
r.get('/', ah(async (req, res) => {
  if (req.user.role === 'driver') throw forbidden('Drivers can view orders only through their assigned delivery tasks.');
  const where = [];
  const params = [];
  if (req.user.role === 'customer') { where.push('o.customer_id = ?'); params.push(req.user.customer_id); }
  if (req.query.status) { where.push('o.status = ?'); params.push(String(req.query.status)); }
  if (req.query.q) {
    const q = `%${String(req.query.q).trim()}%`;
    where.push(`(o.order_number LIKE ? OR o.recipient_name LIKE ? OR o.sender_name LIKE ? OR o.delivery_address LIKE ?
                 OR EXISTS (SELECT 1 FROM packages p2 WHERE p2.order_id = o.id AND p2.tracking_number LIKE ?))`);
    params.push(q, q, q, q, q);
  }
  if (req.query.from) { where.push('o.created_at >= ?'); params.push(String(req.query.from)); }
  if (req.query.to) { where.push('o.created_at < DATE_ADD(?, INTERVAL 1 DAY)'); params.push(String(req.query.to)); }
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  const rows = await query(
    `SELECT o.id, o.order_number, o.status, o.service_level, o.sender_name, o.recipient_name, o.delivery_address,
            o.estimated_delivery_date, o.created_at, dz.name AS delivery_zone_name, u.full_name AS customer_name,
            (SELECT COUNT(*) FROM packages p WHERE p.order_id = o.id) AS package_count,
            (SELECT GROUP_CONCAT(p.tracking_number ORDER BY p.id SEPARATOR ', ') FROM packages p WHERE p.order_id = o.id) AS tracking_numbers,
            b.total AS bill_total, b.status AS bill_status
       FROM orders o
       JOIN delivery_zones dz ON dz.id = o.delivery_zone_id
       JOIN customers c ON c.id = o.customer_id JOIN users u ON u.id = c.user_id
       LEFT JOIN bills b ON b.order_id = o.id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY o.created_at DESC, o.id DESC
      LIMIT ${limit}`,
    params,
  );
  res.json({ orders: rows });
}));

// ---- Order details ----
r.get('/:id', ah(async (req, res) => {
  const order = await loadOrderFor(req.user, idParam(req.params.id));
  const packages = await query(
    `SELECT p.*, s.label AS status_label, w.name AS warehouse_name, l.code AS location_code
       FROM packages p JOIN package_statuses s ON s.code = p.status_code
       LEFT JOIN warehouses w ON w.id = p.current_warehouse_id
       LEFT JOIN storage_locations l ON l.id = p.storage_location_id
      WHERE p.order_id = ? ORDER BY p.id`,
    [order.id],
  );
  const events = await query(
    `SELECT e.package_id, e.status_code, s.label AS status_label, e.description, e.location_text, e.created_at
       FROM tracking_events e JOIN package_statuses s ON s.code = e.status_code
      WHERE e.package_id IN (SELECT id FROM packages WHERE order_id = ?) ORDER BY e.created_at, e.id`,
    [order.id],
  );
  for (const p of packages) p.events = events.filter((e) => e.package_id === p.id);
  const bill = await one('SELECT * FROM bills WHERE order_id = ?', [order.id]);
  if (bill) bill.items = await query('SELECT * FROM bill_items WHERE bill_id = ? ORDER BY line_no', [bill.id]);
  const estimate = bill ? null : calculateCharges(order, packages, await loadPricing(getPool()));
  const editable = canEdit(req.user, order);
  res.json({ order, packages, bill, estimate, permissions: { edit: editable, cancel: editable && order.status === 'CREATED' } });
}));

function canEdit(user, order) {
  if (user.role === 'customer') return order.status === 'CREATED';
  if (user.role === 'manager') return ['CREATED', 'PROCESSING', 'EXCEPTION'].includes(order.status);
  return false;
}

// ---- Update order (contact & address details; packages are fixed once created) ----
r.put('/:id', requireRole('customer', 'manager'), ah(async (req, res) => {
  const order = await loadOrderFor(req.user, idParam(req.params.id));
  if (!canEdit(req.user, order)) {
    throw conflict(req.user.role === 'customer'
      ? 'This order can no longer be changed because the warehouse has started processing it. Please contact us.'
      : `Orders in status ${order.status} cannot be edited.`);
  }
  const data = check(req.body, ORDER_FIELDS);
  if (order.status !== 'CREATED' && (data.service_level !== order.service_level || data.pickup_zone_id !== order.pickup_zone_id)) {
    throw conflict('Service level and pickup zone can only be changed before the warehouse receives the order.');
  }
  await tx(async (c) => {
    await c.query(
      `UPDATE orders SET sender_name=?, sender_phone=?, pickup_address=?, pickup_zone_id=?, recipient_name=?,
         recipient_phone=?, recipient_email=?, delivery_address=?, delivery_zone_id=?, service_level=?, notes=? WHERE id=?`,
      [data.sender_name, data.sender_phone, data.pickup_address, data.pickup_zone_id, data.recipient_name,
        data.recipient_phone, data.recipient_email, data.delivery_address, data.delivery_zone_id, data.service_level,
        data.notes, order.id],
    );
    const [[bill]] = await c.query('SELECT status FROM bills WHERE order_id = ?', [order.id]);
    if (bill?.status === 'UNPAID') await generateBill(c, order.id, req.user.id);
  });
  res.json({ ok: true });
}));

// ---- Cancel (only before any warehouse processing) ----
r.post('/:id/cancel', requireRole('customer', 'manager'), ah(async (req, res) => {
  const order = await loadOrderFor(req.user, idParam(req.params.id));
  await tx(async (c) => {
    const [pkgs] = await c.query('SELECT id FROM packages WHERE order_id = ?', [order.id]);
    for (const { id } of pkgs) {
      const pkg = await lockPackage(c, id);
      if (pkg.status_code !== 'ORDER_CREATED') throw conflict('Only orders that have not reached a warehouse can be cancelled.');
      await transitionPackage(c, pkg, 'CANCELLED', { actorId: req.user.id, description: `Order cancelled by ${req.user.role}.` });
    }
    await refreshOrderStatus(c, order.id);
  });
  res.json({ ok: true });
}));

export default r;
