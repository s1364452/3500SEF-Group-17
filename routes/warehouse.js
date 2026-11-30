import { Router } from 'express';
import { query, one, tx } from '../config/db.js';
import { ah, badRequest, conflict, notFound, forbidden } from '../lib/errors.js';
import { check, idParam } from '../lib/validate.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { transferNumber } from '../lib/ids.js';
import { lockPackage, transitionPackage, addEvent } from '../services/tracking.js';
import { lockDelivery, pickUp, refreshDriverAvailability } from '../services/delivery.js';
import { notify, notifyRole } from '../services/notifications.js';

const r = Router();
r.use(requireAuth);
const staff = requireRole('warehouse', 'manager');

const OPEN_TRANSFER = "('REQUESTED','DRIVER_ASSIGNED','IN_TRANSIT')";

async function movement(c, pkgId, whId, locId, type, notes, userId) {
  await c.query(
    'INSERT INTO inventory_movements (package_id, warehouse_id, storage_location_id, movement_type, notes, user_id) VALUES (?,?,?,?,?,?)',
    [pkgId, whId, locId, type, notes, userId],
  );
}

async function findPackageId(c, { package_id, tracking_number }) {
  if (package_id) return Number(package_id);
  const tn = String(tracking_number || '').trim().toUpperCase();
  if (!tn) throw badRequest('Scan or enter a tracking number.', { tracking_number: 'Tracking number is required.' });
  const [[row]] = await c.query('SELECT id FROM packages WHERE tracking_number = ?', [tn]);
  if (!row) throw notFound(`No package found with tracking number ${tn}.`);
  return row.id;
}

/** Validates and applies a storage assignment (package must already be checked in at this warehouse). */
async function storeAt(c, pkg, locationId, user) {
  // Business rule: arrival must be recorded before a package can be stored.
  const storable = pkg.status_code === 'RECEIVED_AT_WAREHOUSE'
    || (['STORED', 'ASSIGNED', 'FAILED_DELIVERY', 'RETURN_PENDING'].includes(pkg.status_code) && pkg.current_warehouse_id);
  if (!storable) throw conflict(`Package must be received at the warehouse before it can be stored (current status ${pkg.status_code}).`);
  const [[loc]] = await c.query(
    `SELECT l.*, w.name AS warehouse_name,
            (SELECT COUNT(*) FROM packages p WHERE p.storage_location_id = l.id) AS occupied
       FROM storage_locations l JOIN warehouses w ON w.id = l.warehouse_id WHERE l.id = ? FOR UPDATE`,
    [locationId],
  );
  if (!loc) throw notFound('Storage location not found.');
  if (!loc.is_active) throw conflict(`Location ${loc.code} is inactive.`);
  if (loc.warehouse_id !== pkg.current_warehouse_id) {
    throw conflict(`Location ${loc.code} belongs to ${loc.warehouse_name}, but the package is checked in at a different warehouse.`);
  }
  if (pkg.storage_location_id === loc.id) throw conflict(`Package is already stored at ${loc.code}.`);
  if (loc.occupied >= loc.capacity) throw conflict(`Location ${loc.code} is full (${loc.occupied}/${loc.capacity}). Choose another storage place.`);

  if (pkg.status_code === 'RECEIVED_AT_WAREHOUSE') {
    await transitionPackage(c, pkg, 'STORED', {
      actorId: user.id, warehouseId: pkg.current_warehouse_id,
      description: `Stored at location ${loc.code} (${loc.zone_label}).`,
      set: { storage_location_id: loc.id },
    });
    await movement(c, pkg.id, pkg.current_warehouse_id, loc.id, 'STORE', `Stored at ${loc.code}`, user.id);
  } else if (['STORED', 'ASSIGNED', 'FAILED_DELIVERY', 'RETURN_PENDING'].includes(pkg.status_code) && pkg.current_warehouse_id) {
    // Relocation inside the same warehouse does not change the package status.
    await c.query('UPDATE packages SET storage_location_id = ? WHERE id = ?', [loc.id, pkg.id]);
    await addEvent(c, pkg.id, pkg.status_code, { actorId: user.id, warehouseId: pkg.current_warehouse_id, description: `Moved to storage location ${loc.code}.` });
    await movement(c, pkg.id, pkg.current_warehouse_id, loc.id, 'RELOCATE', `Relocated to ${loc.code}`, user.id);
  } else {
    throw conflict(`Package must be received at the warehouse before it can be stored (current status ${pkg.status_code}).`);
  }
  return loc;
}

// ---------------- Warehouses & locations ----------------

r.get('/warehouses', requireRole('warehouse', 'manager', 'driver', 'finance'), ah(async (_req, res) => {
  const rows = await query(
    `SELECT w.*, z.name AS zone_name,
            (SELECT COALESCE(SUM(capacity),0) FROM storage_locations l WHERE l.warehouse_id = w.id AND l.is_active = 1) AS capacity,
            (SELECT COUNT(*) FROM packages p JOIN storage_locations l ON l.id = p.storage_location_id WHERE l.warehouse_id = w.id) AS occupied,
            (SELECT COUNT(*) FROM packages p WHERE p.current_warehouse_id = w.id) AS on_site,
            (SELECT COUNT(*) FROM packages p WHERE p.current_warehouse_id = w.id AND p.status_code = 'RECEIVED_AT_WAREHOUSE') AS awaiting_storage,
            (SELECT COUNT(*) FROM warehouse_transfers t WHERE t.to_warehouse_id = w.id AND t.status = 'IN_TRANSIT') AS inbound_transfers
       FROM warehouses w JOIN delivery_zones z ON z.id = w.zone_id
      WHERE w.is_active = 1 ORDER BY w.id`,
  );
  res.json({ warehouses: rows });
}));

r.get('/warehouses/:id/locations', staff, ah(async (req, res) => {
  const id = idParam(req.params.id);
  const locations = await query(
    `SELECT l.*, (SELECT COUNT(*) FROM packages p WHERE p.storage_location_id = l.id) AS occupied,
            (SELECT GROUP_CONCAT(p.tracking_number) FROM packages p WHERE p.storage_location_id = l.id) AS packages
       FROM storage_locations l WHERE l.warehouse_id = ? ORDER BY l.code`,
    [id],
  );
  res.json({ locations });
}));

// Storage management (manager)
r.post('/warehouses/:id/locations', requireRole('manager'), ah(async (req, res) => {
  const id = idParam(req.params.id);
  const data = check(req.body, {
    code: { type: 'string', required: true, maxLen: 16, pattern: /^[A-Z0-9-]+$/i, patternMessage: 'Use letters, digits and dashes only.', label: 'Code' },
    zone_label: { type: 'string', required: true, maxLen: 32, label: 'Area' },
    capacity: { type: 'int', required: true, min: 1, max: 50, label: 'Capacity' },
  });
  if (!(await one('SELECT id FROM warehouses WHERE id = ?', [id]))) throw notFound('Warehouse not found.');
  if (await one('SELECT id FROM storage_locations WHERE warehouse_id = ? AND code = ?', [id, data.code.toUpperCase()])) {
    throw conflict(`Location ${data.code.toUpperCase()} already exists in this warehouse.`, { code: 'Already exists.' });
  }
  await query('INSERT INTO storage_locations (warehouse_id, code, zone_label, capacity) VALUES (?,?,?,?)', [id, data.code.toUpperCase(), data.zone_label, data.capacity]);
  res.status(201).json({ ok: true });
}));

r.put('/locations/:id', requireRole('manager'), ah(async (req, res) => {
  const id = idParam(req.params.id);
  const data = check(req.body, {
    is_active: { type: 'bool', required: true },
    capacity: { type: 'int', min: 1, max: 50, label: 'Capacity' },
  });
  const loc = await one('SELECT l.*, (SELECT COUNT(*) FROM packages p WHERE p.storage_location_id = l.id) AS occupied FROM storage_locations l WHERE l.id = ?', [id]);
  if (!loc) throw notFound('Storage location not found.');
  if (!data.is_active && loc.occupied > 0) throw conflict(`Location ${loc.code} still holds ${loc.occupied} package(s); move them first.`);
  if (data.capacity && data.capacity < loc.occupied) throw conflict(`Capacity cannot be lower than current occupancy (${loc.occupied}).`);
  await query('UPDATE storage_locations SET is_active = ?, capacity = COALESCE(?, capacity) WHERE id = ?', [data.is_active ? 1 : 0, data.capacity, id]);
  res.json({ ok: true });
}));

r.get('/warehouses/:id/inventory', staff, ah(async (req, res) => {
  const id = idParam(req.params.id);
  const where = ['p.current_warehouse_id = ?'];
  const params = [id];
  if (req.query.status) { where.push('p.status_code = ?'); params.push(String(req.query.status)); }
  if (req.query.q) { where.push('(p.tracking_number LIKE ? OR o.order_number LIKE ?)'); params.push(`%${req.query.q}%`, `%${req.query.q}%`); }
  const rows = await query(
    `SELECT p.id, p.tracking_number, p.status_code, s.label AS status_label, p.description, p.weight_kg, p.is_fragile,
            p.updated_at, l.code AS location_code, o.order_number, o.service_level, dz.name AS delivery_zone_name
       FROM packages p JOIN package_statuses s ON s.code = p.status_code JOIN orders o ON o.id = p.order_id
       JOIN delivery_zones dz ON dz.id = o.delivery_zone_id
       LEFT JOIN storage_locations l ON l.id = p.storage_location_id
      WHERE ${where.join(' AND ')} ORDER BY p.updated_at DESC`,
    params,
  );
  res.json({ packages: rows });
}));

// ---------------- Incoming / outgoing ----------------

r.get('/incoming', staff, ah(async (req, res) => {
  const whId = Number(req.query.warehouse_id) || null;
  const awaiting = await query(
    `SELECT p.id, p.tracking_number, p.description, p.weight_kg, p.is_fragile, o.order_number, o.sender_name,
            o.pickup_address, pz.name AS pickup_zone_name, o.created_at
       FROM packages p JOIN orders o ON o.id = p.order_id JOIN delivery_zones pz ON pz.id = o.pickup_zone_id
      WHERE p.status_code = 'ORDER_CREATED' ORDER BY o.created_at`,
  );
  const transfers = await query(
    `SELECT t.*, p.tracking_number, fw.name AS from_warehouse_name, tw.name AS to_warehouse_name, u.full_name AS driver_name
       FROM warehouse_transfers t JOIN packages p ON p.id = t.package_id
       JOIN warehouses fw ON fw.id = t.from_warehouse_id JOIN warehouses tw ON tw.id = t.to_warehouse_id
       LEFT JOIN drivers dr ON dr.id = t.driver_id LEFT JOIN users u ON u.id = dr.user_id
      WHERE t.status = 'IN_TRANSIT' ${whId ? 'AND t.to_warehouse_id = ?' : ''} ORDER BY t.dispatched_at`,
    whId ? [whId] : [],
  );
  const toStore = await query(
    `SELECT p.id, p.tracking_number, p.description, p.weight_kg, w.name AS warehouse_name, p.current_warehouse_id, p.updated_at
       FROM packages p JOIN warehouses w ON w.id = p.current_warehouse_id
      WHERE p.status_code = 'RECEIVED_AT_WAREHOUSE' ${whId ? 'AND p.current_warehouse_id = ?' : ''} ORDER BY p.updated_at`,
    whId ? [whId] : [],
  );
  res.json({ awaiting_dropoff: awaiting, inbound_transfers: transfers, awaiting_storage: toStore });
}));

r.get('/outgoing', staff, ah(async (req, res) => {
  const whId = Number(req.query.warehouse_id) || null;
  const f = whId ? 'AND d.origin_warehouse_id = ?' : '';
  const awaitingPickup = await query(
    `SELECT d.id AS delivery_id, d.delivery_number, d.scheduled_date, p.id, p.tracking_number, l.code AS location_code,
            u.full_name AS driver_name, dr.vehicle_plate, o.delivery_address, w.name AS warehouse_name
       FROM deliveries d JOIN packages p ON p.id = d.package_id JOIN orders o ON o.id = p.order_id
       JOIN drivers dr ON dr.id = d.driver_id JOIN users u ON u.id = dr.user_id
       JOIN warehouses w ON w.id = d.origin_warehouse_id
       LEFT JOIN storage_locations l ON l.id = p.storage_location_id
      WHERE d.status = 'ASSIGNED' ${f} ORDER BY d.scheduled_date, d.id`,
    whId ? [whId] : [],
  );
  const dispatched = await query(
    `SELECT m.created_at, m.notes, p.tracking_number, w.name AS warehouse_name
       FROM inventory_movements m JOIN packages p ON p.id = m.package_id JOIN warehouses w ON w.id = m.warehouse_id
      WHERE m.movement_type IN ('CHECK_OUT','TRANSFER_OUT','RETURN_OUT') ${whId ? 'AND m.warehouse_id = ?' : ''}
      ORDER BY m.created_at DESC LIMIT 20`,
    whId ? [whId] : [],
  );
  const returns = await query(
    `SELECT p.id, p.tracking_number, r.return_number, r.reason, w.name AS warehouse_name, o.sender_name, o.pickup_address
       FROM packages p JOIN return_requests r ON r.package_id = p.id AND r.status = 'PENDING'
       JOIN orders o ON o.id = p.order_id LEFT JOIN warehouses w ON w.id = p.current_warehouse_id
      WHERE p.status_code = 'RETURN_PENDING' ${whId ? 'AND p.current_warehouse_id = ?' : ''}`,
    whId ? [whId] : [],
  );
  res.json({ awaiting_pickup: awaitingPickup, recently_dispatched: dispatched, pending_returns: returns });
}));

/** Scan lookup: returns the package and the actions that are valid for it right now. */
r.get('/scan/:tn', staff, ah(async (req, res) => {
  const tn = String(req.params.tn).trim().toUpperCase();
  const p = await one(
    `SELECT p.*, s.label AS status_label, w.name AS warehouse_name, l.code AS location_code, o.order_number,
            o.recipient_name, o.delivery_address, o.service_level
       FROM packages p JOIN package_statuses s ON s.code = p.status_code JOIN orders o ON o.id = p.order_id
       LEFT JOIN warehouses w ON w.id = p.current_warehouse_id LEFT JOIN storage_locations l ON l.id = p.storage_location_id
      WHERE p.tracking_number = ?`,
    [tn],
  );
  if (!p) throw notFound(`No package found with tracking number ${tn}.`);
  const transfer = await one(`SELECT t.*, tw.name AS to_warehouse_name FROM warehouse_transfers t JOIN warehouses tw ON tw.id = t.to_warehouse_id WHERE t.package_id = ? AND t.status IN ${OPEN_TRANSFER}`, [p.id]);
  const delivery = await one("SELECT id, delivery_number, status FROM deliveries WHERE package_id = ? AND status = 'ASSIGNED'", [p.id]);
  const movements = await query(
    `SELECT m.movement_type, m.notes, m.created_at, w.name AS warehouse_name, l.code AS location_code
       FROM inventory_movements m JOIN warehouses w ON w.id = m.warehouse_id LEFT JOIN storage_locations l ON l.id = m.storage_location_id
      WHERE m.package_id = ? ORDER BY m.created_at DESC`, [p.id]);
  res.json({ package: p, open_transfer: transfer, pending_pickup: delivery, movements });
}));

// ---------------- Check-in / storage ----------------

r.post('/receive', staff, ah(async (req, res) => {
  const data = check(req.body, {
    warehouse_id: { type: 'int', required: true, min: 1, label: 'Warehouse' },
    storage_location_id: { type: 'int', min: 1, label: 'Storage location' },
  });
  const result = await tx(async (c) => {
    const [[wh]] = await c.query('SELECT * FROM warehouses WHERE id = ? AND is_active = 1', [data.warehouse_id]);
    if (!wh) throw notFound('Warehouse not found.');
    const pkg = await lockPackage(c, await findPackageId(c, req.body));
    if (pkg.status_code === 'ORDER_CREATED') {
      await transitionPackage(c, pkg, 'RECEIVED_AT_WAREHOUSE', {
        actorId: req.user.id, warehouseId: wh.id,
        description: `Arrival scanned and checked in at ${wh.name}.`,
        set: { current_warehouse_id: wh.id, storage_location_id: null },
      });
      await movement(c, pkg.id, wh.id, null, 'CHECK_IN', 'Received from sender', req.user.id);
    } else if (pkg.status_code === 'TRANSFER_IN_TRANSIT') {
      const [[t]] = await c.query("SELECT * FROM warehouse_transfers WHERE package_id = ? AND status = 'IN_TRANSIT' FOR UPDATE", [pkg.id]);
      if (!t) throw conflict('No in-transit transfer found for this package.');
      if (t.to_warehouse_id !== wh.id) {
        const [[dest]] = await c.query('SELECT name FROM warehouses WHERE id = ?', [t.to_warehouse_id]);
        throw conflict(`Wrong warehouse: transfer ${t.transfer_number} is going to ${dest.name}.`);
      }
      await completeTransferArrival(c, t, pkg, wh, req.user);
    } else {
      throw conflict(`${pkg.tracking_number} cannot be checked in: its current status is ${pkg.status_code}.`);
    }
    if (data.storage_location_id) await storeAt(c, pkg, data.storage_location_id, req.user);
    return { tracking_number: pkg.tracking_number, status: pkg.status_code };
  });
  res.json(result);
}));

r.post('/store', staff, ah(async (req, res) => {
  const data = check(req.body, { storage_location_id: { type: 'int', required: true, min: 1, label: 'Storage location' } });
  const result = await tx(async (c) => {
    const pkg = await lockPackage(c, await findPackageId(c, req.body));
    const loc = await storeAt(c, pkg, data.storage_location_id, req.user);
    return { tracking_number: pkg.tracking_number, location: loc.code, status: pkg.status_code };
  });
  res.json(result);
}));

/** Warehouse "Send package from warehouse": hand an assigned parcel to its driver. */
r.post('/dispatch', staff, ah(async (req, res) => {
  await tx(async (c) => {
    const pid = await findPackageId(c, req.body);
    const [[d]] = await c.query("SELECT id FROM deliveries WHERE package_id = ? AND status = 'ASSIGNED'", [pid]);
    if (!d) throw conflict('This package has no delivery assignment waiting for pickup. A manager must assign a driver first.');
    const delivery = await lockDelivery(c, d.id);
    await pickUp(c, delivery, req.user);
  });
  res.json({ ok: true });
}));

// ---------------- Transfers (sequence diagram) ----------------

r.get('/transfers', requireRole('warehouse', 'manager'), ah(async (req, res) => {
  const where = [];
  const params = [];
  if (req.query.status === 'open') where.push(`t.status IN ${OPEN_TRANSFER}`);
  else if (req.query.status) { where.push('t.status = ?'); params.push(String(req.query.status)); }
  if (req.query.warehouse_id) { where.push('(t.from_warehouse_id = ? OR t.to_warehouse_id = ?)'); params.push(Number(req.query.warehouse_id), Number(req.query.warehouse_id)); }
  const rows = await query(
    `SELECT t.*, p.tracking_number, fw.name AS from_warehouse_name, tw.name AS to_warehouse_name,
            du.full_name AS driver_name, ru.full_name AS requested_by_name, rcv.full_name AS received_by_name
       FROM warehouse_transfers t JOIN packages p ON p.id = t.package_id
       JOIN warehouses fw ON fw.id = t.from_warehouse_id JOIN warehouses tw ON tw.id = t.to_warehouse_id
       LEFT JOIN drivers dr ON dr.id = t.driver_id LEFT JOIN users du ON du.id = dr.user_id
       JOIN users ru ON ru.id = t.requested_by LEFT JOIN users rcv ON rcv.id = t.received_by
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY FIELD(t.status,'REQUESTED','DRIVER_ASSIGNED','IN_TRANSIT','RECEIVED','CANCELLED'), t.requested_at DESC LIMIT 200`,
    params,
  );
  res.json({ transfers: rows });
}));

/** Step 1–2: scan package and request a move (checks number, status and starting place). */
r.post('/transfers', requireRole('warehouse', 'manager'), ah(async (req, res) => {
  const data = check(req.body, {
    to_warehouse_id: { type: 'int', required: true, min: 1, label: 'Destination warehouse' },
    driver_id: { type: 'int', min: 1, label: 'Driver' },
    reason: { type: 'string', maxLen: 255, label: 'Reason' },
  });
  const t = await tx(async (c) => {
    const pkg = await lockPackage(c, await findPackageId(c, req.body));
    if (!['STORED', 'RECEIVED_AT_WAREHOUSE'].includes(pkg.status_code) || !pkg.current_warehouse_id) {
      throw conflict(`${pkg.tracking_number} must be checked in at a warehouse to be transferred (current status ${pkg.status_code}).`);
    }
    if (pkg.current_warehouse_id === data.to_warehouse_id) throw conflict('Destination must be different from the current warehouse.', { to_warehouse_id: 'Same as current warehouse.' });
    const [[dest]] = await c.query('SELECT * FROM warehouses WHERE id = ? AND is_active = 1', [data.to_warehouse_id]);
    if (!dest) throw notFound('Destination warehouse not found.');
    const [[open]] = await c.query(`SELECT transfer_number FROM warehouse_transfers WHERE package_id = ? AND status IN ${OPEN_TRANSFER}`, [pkg.id]);
    if (open) throw conflict(`${pkg.tracking_number} already has an open transfer (${open.transfer_number}).`);
    let driver = null;
    if (data.driver_id) driver = await getAvailableDriver(c, data.driver_id);
    const number = await transferNumber(c);
    const [ins] = await c.query(
      `INSERT INTO warehouse_transfers (transfer_number, package_id, from_warehouse_id, to_warehouse_id, status, reason, driver_id, requested_by)
       VALUES (?,?,?,?,?,?,?,?)`,
      [number, pkg.id, pkg.current_warehouse_id, dest.id, driver ? 'DRIVER_ASSIGNED' : 'REQUESTED', data.reason, driver?.id || null, req.user.id],
    );
    await addEvent(c, pkg.id, pkg.status_code, { actorId: req.user.id, warehouseId: pkg.current_warehouse_id, description: `Transfer ${number} to ${dest.name} requested.` });
    if (driver) {
      await notify(c, driver.user_id, `Transfer run ${number}`, `Move ${pkg.tracking_number} to ${dest.name}.`, '#/driver');
      await refreshDriverAvailability(c, driver.id);
    } else {
      await notifyRole(c, 'manager', `Transfer ${number} needs a driver`, `${pkg.tracking_number} → ${dest.name}`, '#/warehouse/transfers');
    }
    return { id: ins.insertId, transfer_number: number };
  });
  res.status(201).json({ transfer: t });
}));

async function getAvailableDriver(c, driverId) {
  const [[driver]] = await c.query('SELECT dr.*, u.full_name FROM drivers dr JOIN users u ON u.id = dr.user_id WHERE dr.id = ? AND u.is_active = 1', [driverId]);
  if (!driver) throw notFound('Driver not found.');
  if (driver.availability === 'off_duty') throw conflict(`${driver.full_name} is off duty.`);
  return driver;
}

async function lockTransfer(c, id) {
  const [[t]] = await c.query('SELECT * FROM warehouse_transfers WHERE id = ? FOR UPDATE', [id]);
  if (!t) throw notFound('Transfer not found.');
  return t;
}

/** Steps 3–4: planner assigns the move to a driver. */
r.post('/transfers/:id/assign-driver', requireRole('manager', 'warehouse'), ah(async (req, res) => {
  const id = idParam(req.params.id);
  const { driver_id } = check(req.body, { driver_id: { type: 'int', required: true, min: 1, label: 'Driver' } });
  await tx(async (c) => {
    const t = await lockTransfer(c, id);
    if (!['REQUESTED', 'DRIVER_ASSIGNED'].includes(t.status)) throw conflict(`Transfer is already ${t.status}.`);
    const driver = await getAvailableDriver(c, driver_id);
    const prev = t.driver_id;
    await c.query("UPDATE warehouse_transfers SET driver_id = ?, status = 'DRIVER_ASSIGNED' WHERE id = ?", [driver.id, id]);
    await notify(c, driver.user_id, `Transfer run ${t.transfer_number}`, 'A warehouse transfer was assigned to you.', '#/driver');
    await refreshDriverAvailability(c, driver.id);
    if (prev && prev !== driver.id) await refreshDriverAvailability(c, prev);
  });
  res.json({ ok: true });
}));

/** Step 5: driver confirms pickup (warehouse staff may also record the hand-over). */
r.post('/transfers/:id/dispatch', requireRole('driver', 'warehouse', 'manager'), ah(async (req, res) => {
  const id = idParam(req.params.id);
  await tx(async (c) => {
    const t = await lockTransfer(c, id);
    if (req.user.role === 'driver' && t.driver_id !== req.user.driver_id) throw forbidden('This transfer is assigned to another driver.');
    if (t.status !== 'DRIVER_ASSIGNED') throw conflict(t.status === 'REQUESTED' ? 'Assign a driver before dispatching this transfer.' : `Transfer is already ${t.status}.`);
    const pkg = await lockPackage(c, t.package_id);
    const [[dest]] = await c.query('SELECT name FROM warehouses WHERE id = ?', [t.to_warehouse_id]);
    await transitionPackage(c, pkg, 'TRANSFER_IN_TRANSIT', {
      actorId: req.user.id, warehouseId: t.from_warehouse_id,
      description: `Left warehouse on transfer ${t.transfer_number} to ${dest.name}.`,
      set: { current_warehouse_id: null, storage_location_id: null },
    });
    await movement(c, pkg.id, t.from_warehouse_id, null, 'TRANSFER_OUT', `${t.transfer_number} to ${dest.name}`, req.user.id);
    await c.query("UPDATE warehouse_transfers SET status = 'IN_TRANSIT', dispatched_by = ?, dispatched_at = UTC_TIMESTAMP() WHERE id = ?", [req.user.id, id]);
  });
  res.json({ ok: true });
}));

async function completeTransferArrival(c, t, pkg, wh, user) {
  await transitionPackage(c, pkg, 'RECEIVED_AT_WAREHOUSE', {
    actorId: user.id, warehouseId: wh.id,
    description: `Arrived at ${wh.name} on transfer ${t.transfer_number}.`,
    set: { current_warehouse_id: wh.id, storage_location_id: null },
  });
  await movement(c, pkg.id, wh.id, null, 'TRANSFER_IN', `${t.transfer_number} received`, user.id);
  await c.query("UPDATE warehouse_transfers SET status = 'RECEIVED', received_by = ?, received_at = UTC_TIMESTAMP() WHERE id = ?", [user.id, t.id]);
  if (t.driver_id) await refreshDriverAvailability(c, t.driver_id);
}

/** Steps 7–8: receiving warehouse scans arrival (+ optional storage place); location is updated only now. */
r.post('/transfers/:id/receive', staff, ah(async (req, res) => {
  const id = idParam(req.params.id);
  const data = check(req.body, { storage_location_id: { type: 'int', min: 1, label: 'Storage location' } });
  await tx(async (c) => {
    const t = await lockTransfer(c, id);
    if (t.status !== 'IN_TRANSIT') throw conflict(`Only in-transit transfers can be received (current: ${t.status}).`);
    const pkg = await lockPackage(c, t.package_id);
    const [[wh]] = await c.query('SELECT * FROM warehouses WHERE id = ?', [t.to_warehouse_id]);
    await completeTransferArrival(c, t, pkg, wh, req.user);
    if (data.storage_location_id) await storeAt(c, pkg, data.storage_location_id, req.user);
  });
  res.json({ ok: true });
}));

r.post('/transfers/:id/cancel', requireRole('warehouse', 'manager'), ah(async (req, res) => {
  const id = idParam(req.params.id);
  await tx(async (c) => {
    const t = await lockTransfer(c, id);
    if (!['REQUESTED', 'DRIVER_ASSIGNED'].includes(t.status)) throw conflict('Only transfers that have not left the warehouse can be cancelled.');
    await c.query("UPDATE warehouse_transfers SET status = 'CANCELLED' WHERE id = ?", [id]);
    const pkg = await lockPackage(c, t.package_id);
    await addEvent(c, pkg.id, pkg.status_code, { actorId: req.user.id, warehouseId: t.from_warehouse_id, description: `Transfer ${t.transfer_number} cancelled.` });
    if (t.driver_id) await refreshDriverAvailability(c, t.driver_id);
  });
  res.json({ ok: true });
}));

r.get('/movements', staff, ah(async (req, res) => {
  const whId = Number(req.query.warehouse_id) || null;
  const rows = await query(
    `SELECT m.*, p.tracking_number, w.name AS warehouse_name, l.code AS location_code, u.full_name AS user_name
       FROM inventory_movements m JOIN packages p ON p.id = m.package_id JOIN warehouses w ON w.id = m.warehouse_id
       LEFT JOIN storage_locations l ON l.id = m.storage_location_id LEFT JOIN users u ON u.id = m.user_id
      ${whId ? 'WHERE m.warehouse_id = ?' : ''} ORDER BY m.created_at DESC, m.id DESC LIMIT 100`,
    whId ? [whId] : [],
  );
  res.json({ movements: rows });
}));

// ---------------- Exceptions & returns ----------------

r.post('/exceptions', staff, ah(async (req, res) => {
  const data = check(req.body, {
    category: { type: 'enum', required: true, values: ['DAMAGED', 'MISSING', 'OTHER'], label: 'Type' },
    severity: { type: 'enum', values: ['LOW', 'MEDIUM', 'HIGH'], default: 'MEDIUM', label: 'Severity' },
    description: { type: 'string', required: true, maxLen: 1000, label: 'Description' },
  });
  const id = await tx(async (c) => {
    const pkg = await lockPackage(c, await findPackageId(c, req.body));
    const whId = pkg.current_warehouse_id || req.user.warehouse_id || null;
    const [ins] = await c.query(
      'INSERT INTO incident_reports (category, severity, description, package_id, warehouse_id, reported_by) VALUES (?,?,?,?,?,?)',
      [data.category, data.severity, data.description, pkg.id, whId, req.user.id],
    );
    const label = { DAMAGED: 'Damage', MISSING: 'Missing parcel', OTHER: 'Exception' }[data.category];
    await addEvent(c, pkg.id, pkg.status_code, { actorId: req.user.id, warehouseId: whId, description: `${label} reported by warehouse: ${data.description}`.slice(0, 255) });
    await notifyRole(c, 'manager', `${label} reported: ${pkg.tracking_number}`, data.description, '#/manager/incidents');
    return ins.insertId;
  });
  res.status(201).json({ id });
}));

/** Record that a RETURN_PENDING parcel has been sent back to the sender. */
r.post('/returns/complete', staff, ah(async (req, res) => {
  await tx(async (c) => {
    const pkg = await lockPackage(c, await findPackageId(c, req.body));
    if (pkg.status_code !== 'RETURN_PENDING') throw conflict(`${pkg.tracking_number} is not pending return (current: ${pkg.status_code}).`);
    const whId = pkg.current_warehouse_id;
    await transitionPackage(c, pkg, 'RETURNED', {
      actorId: req.user.id, warehouseId: whId,
      description: 'Returned to sender.',
      set: { current_warehouse_id: null, storage_location_id: null },
    });
    if (whId) await movement(c, pkg.id, whId, null, 'RETURN_OUT', 'Returned to sender', req.user.id);
    await c.query("UPDATE return_requests SET status = 'COMPLETED', completed_by = ?, completed_at = UTC_TIMESTAMP() WHERE package_id = ? AND status = 'PENDING'", [req.user.id, pkg.id]);
  });
  res.json({ ok: true });
}));

export default r;
