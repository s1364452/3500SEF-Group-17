// Package status state machine. Every status change in the system goes through
// transitionPackage(), which (1) validates the transition, (2) updates the package,
// (3) appends an immutable tracking event, (4) recomputes the order status and
// (5) notifies the customer.
import { conflict, notFound } from '../lib/errors.js';
import { notify } from './notifications.js';
import { generateBill } from './billing.js';

export const ALLOWED = {
  ORDER_CREATED: ['RECEIVED_AT_WAREHOUSE', 'CANCELLED'],
  RECEIVED_AT_WAREHOUSE: ['STORED', 'TRANSFER_IN_TRANSIT'],
  STORED: ['ASSIGNED', 'TRANSFER_IN_TRANSIT', 'RETURN_PENDING'],
  TRANSFER_IN_TRANSIT: ['RECEIVED_AT_WAREHOUSE'],
  ASSIGNED: ['PICKED_UP', 'STORED', 'FAILED_DELIVERY'], // back to storage, or (redelivery) back to awaiting decision
  PICKED_UP: ['IN_TRANSIT', 'OUT_FOR_DELIVERY'],
  IN_TRANSIT: ['OUT_FOR_DELIVERY'],
  OUT_FOR_DELIVERY: ['DELIVERED', 'FAILED_DELIVERY'],
  FAILED_DELIVERY: ['ASSIGNED', 'RETURN_PENDING'],
  RETURN_PENDING: ['RETURNED'],
  DELIVERED: [],
  RETURNED: [],
  CANCELLED: [],
};

export const MAX_DELIVERY_ATTEMPTS = 3;

export function canTransition(from, to) {
  return (ALLOWED[from] || []).includes(to);
}

let statusCache;
export async function statusLabels(conn) {
  if (!statusCache) {
    const [rows] = await conn.query('SELECT code, label FROM package_statuses');
    statusCache = Object.fromEntries(rows.map((r) => [r.code, r.label]));
  }
  return statusCache;
}

/** Lock and load a package (inside a transaction). */
export async function lockPackage(conn, packageId) {
  const [[pkg]] = await conn.query(
    `SELECT p.*, o.customer_id, o.order_number, c.user_id AS customer_user_id
       FROM packages p JOIN orders o ON o.id = p.order_id JOIN customers c ON c.id = o.customer_id
      WHERE p.id = ? FOR UPDATE`,
    [packageId],
  );
  if (!pkg) throw notFound('Package not found.');
  return pkg;
}

/**
 * @param {object} opts { actorId, description, warehouseId, locationText, set: {col: value}, notifyCustomer }
 */
export async function transitionPackage(conn, pkg, to, opts = {}) {
  if (!canTransition(pkg.status_code, to)) {
    const labels = await statusLabels(conn);
    throw conflict(
      `Invalid status change for ${pkg.tracking_number}: "${labels[pkg.status_code] || pkg.status_code}" cannot become "${labels[to] || to}".`,
      { from: pkg.status_code, to, allowed: ALLOWED[pkg.status_code] || [] },
    );
  }
  const set = { status_code: to, ...(opts.set || {}) };
  const cols = Object.keys(set);
  await conn.query(
    `UPDATE packages SET ${cols.map((c) => `\`${c}\` = ?`).join(', ')} WHERE id = ?`,
    [...cols.map((c) => set[c]), pkg.id],
  );
  await addEvent(conn, pkg.id, to, opts);
  Object.assign(pkg, set);
  const orderStatus = await refreshOrderStatus(conn, pkg.order_id);

  // Activity diagram: once every package is confirmed delivered (or returned), create the bill.
  if (['DELIVERED', 'RETURNED'].includes(orderStatus)) {
    const [[bill]] = await conn.query('SELECT id FROM bills WHERE order_id = ?', [pkg.order_id]);
    if (!bill) {
      await generateBill(conn, pkg.order_id, opts.actorId || null);
      if (pkg.customer_user_id) {
        await notify(conn, pkg.customer_user_id, `Invoice issued for ${pkg.order_number}`,
          'Your delivery is complete and the invoice is ready to view.', `#/orders/${pkg.order_id}`);
      }
    }
  }

  if (opts.notifyCustomer !== false && pkg.customer_user_id) {
    const labels = await statusLabels(conn);
    await notify(
      conn,
      pkg.customer_user_id,
      `${pkg.tracking_number}: ${labels[to]}`,
      opts.description || `Your package is now "${labels[to]}".`,
      `#/track/${pkg.tracking_number}`,
    );
  }
  return pkg;
}

export async function addEvent(conn, packageId, statusCode, opts = {}) {
  let location = opts.locationText || null;
  if (!location && opts.warehouseId) {
    const [[wh]] = await conn.query('SELECT name, district FROM warehouses WHERE id = ?', [opts.warehouseId]);
    if (wh) location = `${wh.name}, ${wh.district}`;
  }
  const labels = await statusLabels(conn);
  await conn.query(
    'INSERT INTO tracking_events (package_id, status_code, description, location_text, warehouse_id, actor_user_id) VALUES (?,?,?,?,?,?)',
    [packageId, statusCode, (opts.description || labels[statusCode] || statusCode).slice(0, 255), location, opts.warehouseId || null, opts.actorId || null],
  );
}

/** Order status is derived from its packages so it can never drift out of sync. */
export async function refreshOrderStatus(conn, orderId) {
  const [rows] = await conn.query('SELECT status_code FROM packages WHERE order_id = ?', [orderId]);
  const s = rows.map((r) => r.status_code);
  const all = (...codes) => s.length > 0 && s.every((c) => codes.includes(c));
  const any = (...codes) => s.some((c) => codes.includes(c));
  let status;
  if (all('CANCELLED')) status = 'CANCELLED';
  else if (all('DELIVERED')) status = 'DELIVERED';
  else if (all('RETURNED')) status = 'RETURNED';
  else if (any('FAILED_DELIVERY', 'RETURN_PENDING')) status = 'EXCEPTION';
  else if (all('DELIVERED', 'RETURNED', 'CANCELLED')) status = 'DELIVERED';
  else if (any('ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY')) status = 'IN_DELIVERY';
  else if (any('RECEIVED_AT_WAREHOUSE', 'STORED', 'TRANSFER_IN_TRANSIT', 'DELIVERED', 'RETURNED')) status = 'PROCESSING';
  else status = 'CREATED';
  await conn.query('UPDATE orders SET status = ? WHERE id = ?', [status, orderId]);
  return status;
}

/** Adds n business days (Mon–Sat; Sundays skipped) to a date; returns YYYY-MM-DD. */
export function addBusinessDays(from, n) {
  const d = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth(), from.getUTCDate()));
  let added = 0;
  while (added < n) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (d.getUTCDay() !== 0) added++;
  }
  return d.toISOString().slice(0, 10);
}
