import { conflict, forbidden, notFound } from '../lib/errors.js';
import { returnNumber } from '../lib/ids.js';
import { lockPackage, transitionPackage, MAX_DELIVERY_ATTEMPTS } from './tracking.js';
import { notifyRole } from './notifications.js';

export async function lockDelivery(conn, deliveryId) {
  const [[d]] = await conn.query(
    `SELECT d.*, dr.user_id AS driver_user_id, u.full_name AS driver_name
       FROM deliveries d JOIN drivers dr ON dr.id = d.driver_id JOIN users u ON u.id = dr.user_id
      WHERE d.id = ? FOR UPDATE`,
    [deliveryId],
  );
  if (!d) throw notFound('Delivery task not found.');
  return d;
}

/** Drivers may only act on their own tasks. */
export function assertOwnTask(user, delivery) {
  if (user.role === 'driver' && delivery.driver_id !== user.driver_id) {
    throw forbidden('This delivery task is assigned to another driver.');
  }
}

/** Driver collects the parcel from the warehouse = warehouse dispatch / check-out. */
export async function pickUp(conn, delivery, user) {
  if (delivery.status !== 'ASSIGNED') throw conflict(`Pickup can only be confirmed for tasks in ASSIGNED state (current: ${delivery.status}).`);
  const pkg = await lockPackage(conn, delivery.package_id);
  const fromWh = pkg.current_warehouse_id || delivery.origin_warehouse_id;
  await transitionPackage(conn, pkg, 'PICKED_UP', {
    actorId: user.id,
    warehouseId: fromWh,
    description: `Picked up by driver ${delivery.driver_name} (attempt ${delivery.attempt_no}).`,
    set: { current_warehouse_id: null, storage_location_id: null },
  });
  await conn.query(
    'INSERT INTO inventory_movements (package_id, warehouse_id, storage_location_id, movement_type, notes, user_id) VALUES (?,?,?,?,?,?)',
    [pkg.id, fromWh, null, 'CHECK_OUT', `Dispatched with ${delivery.delivery_number} (${delivery.driver_name})`, user.id],
  );
  await conn.query("UPDATE deliveries SET status = 'PICKED_UP', picked_up_at = UTC_TIMESTAMP() WHERE id = ?", [delivery.id]);
}

/** Creates a return request and moves the package to RETURN_PENDING. */
export async function startReturn(conn, pkg, reason, user) {
  await transitionPackage(conn, pkg, 'RETURN_PENDING', {
    actorId: user?.id,
    warehouseId: pkg.current_warehouse_id,
    description: `Return to sender initiated: ${reason}`,
  });
  const number = await returnNumber(conn);
  await conn.query('INSERT INTO return_requests (return_number, package_id, reason, created_by) VALUES (?,?,?,?)', [
    number, pkg.id, reason.slice(0, 255), user?.id || null,
  ]);
  await notifyRole(conn, 'warehouse', `Return pending: ${pkg.tracking_number}`, `Prepare ${pkg.tracking_number} for return to sender (${number}).`, '#/warehouse');
  return number;
}

/** Records an unsuccessful delivery attempt. A failed attempt is NEVER marked as completed. */
export async function failDelivery(conn, delivery, user, { reason, rejected, notes }) {
  if (delivery.status !== 'OUT_FOR_DELIVERY') {
    throw conflict('A failed attempt can only be recorded while the task is "Out for Delivery".');
  }
  const pkg = await lockPackage(conn, delivery.package_id);
  const attempts = pkg.delivery_attempts + 1;
  await conn.query(
    "UPDATE deliveries SET status = 'FAILED', completed_at = UTC_TIMESTAMP(), failure_reason = ?, was_rejected = ?, notes = ? WHERE id = ?",
    [reason, rejected ? 1 : 0, notes, delivery.id],
  );
  await transitionPackage(conn, pkg, 'FAILED_DELIVERY', {
    actorId: user.id,
    description: `${rejected ? 'Recipient rejected the package' : 'Delivery attempt failed'} (attempt ${attempts}): ${reason}. Parcel returned to depot.`,
    warehouseId: delivery.origin_warehouse_id,
    set: { delivery_attempts: attempts, current_warehouse_id: delivery.origin_warehouse_id, storage_location_id: null },
  });
  await conn.query(
    'INSERT INTO inventory_movements (package_id, warehouse_id, movement_type, notes, user_id) VALUES (?,?,?,?,?)',
    [pkg.id, delivery.origin_warehouse_id, 'CHECK_IN', `Returned to depot after failed attempt (${delivery.delivery_number})`, user.id],
  );
  let returnNo = null;
  // Business rules: a rejection immediately triggers "Process a Return";
  // after MAX_DELIVERY_ATTEMPTS failed attempts the parcel is returned automatically.
  if (rejected) returnNo = await startReturn(conn, pkg, `Rejected by recipient — ${reason}`, user);
  else if (attempts >= MAX_DELIVERY_ATTEMPTS) returnNo = await startReturn(conn, pkg, `${attempts} unsuccessful delivery attempts`, user);
  await notifyRole(
    conn, 'manager', `Failed delivery: ${pkg.tracking_number}`,
    returnNo ? `${reason}. Return ${returnNo} created automatically.` : `${reason}. Please schedule a redelivery or start a return.`,
    '#/manager/exceptions',
  );
  await refreshDriverAvailability(conn, delivery.driver_id);
  return { package_status: pkg.status_code, return_number: returnNo };
}

/** Driver goes back to "available" when they have no open tasks (unless off duty). */
export async function refreshDriverAvailability(conn, driverId) {
  const [[{ open }]] = await conn.query(
    `SELECT (SELECT COUNT(*) FROM deliveries WHERE driver_id = ? AND status IN ('ASSIGNED','PICKED_UP','IN_TRANSIT','OUT_FOR_DELIVERY'))
          + (SELECT COUNT(*) FROM warehouse_transfers WHERE driver_id = ? AND status IN ('DRIVER_ASSIGNED','IN_TRANSIT')) AS open`,
    [driverId, driverId],
  );
  await conn.query(
    "UPDATE drivers SET availability = ? WHERE id = ? AND availability <> 'off_duty'",
    [open > 0 ? 'on_duty' : 'available', driverId],
  );
}
