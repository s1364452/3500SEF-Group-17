// Notifications, incidents, operational tasks, reports and reference metadata.
import { Router } from 'express';
import { query, one, tx } from '../config/db.js';
import { ah, conflict, notFound, forbidden } from '../lib/errors.js';
import { check, idParam } from '../lib/validate.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { notify, notifyRole } from '../services/notifications.js';

export const meta = Router();
export const notifications = Router();
export const incidents = Router();
export const tasks = Router();
export const reports = Router();

// ---------------- Meta (public reference data) ----------------
meta.get('/', ah(async (req, res) => {
  const out = {
    zones: await query('SELECT id, code, name, transit_days FROM delivery_zones ORDER BY id'),
    statuses: await query('SELECT code, label, description, stage, sort_order, is_terminal FROM package_statuses ORDER BY sort_order'),
  };
  if (req.user && req.user.role !== 'customer') {
    out.warehouses = await query('SELECT id, code, name, district, address FROM warehouses WHERE is_active = 1 ORDER BY id');
  }
  if (req.user?.role === 'manager') {
    out.customers = await query('SELECT c.id, u.full_name, c.company_name FROM customers c JOIN users u ON u.id = c.user_id ORDER BY u.full_name');
    out.staff = await query("SELECT id, full_name, role FROM users WHERE role <> 'customer' AND is_active = 1 ORDER BY role, full_name");
  }
  res.json(out);
}));

// ---------------- Notifications ----------------
notifications.use(requireAuth);
notifications.get('/', ah(async (req, res) => {
  const items = await query('SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at DESC, id DESC LIMIT 100', [req.user.id]);
  const { unread } = await one('SELECT COUNT(*) AS unread FROM notifications WHERE user_id = ? AND is_read = 0', [req.user.id]);
  res.json({ notifications: items, unread });
}));
notifications.get('/count', ah(async (req, res) => {
  const { unread } = await one('SELECT COUNT(*) AS unread FROM notifications WHERE user_id = ? AND is_read = 0', [req.user.id]);
  res.json({ unread });
}));
notifications.post('/read-all', ah(async (req, res) => {
  await query('UPDATE notifications SET is_read = 1 WHERE user_id = ?', [req.user.id]);
  res.json({ ok: true });
}));
notifications.post('/:id/read', ah(async (req, res) => {
  const r = await query('UPDATE notifications SET is_read = 1 WHERE id = ? AND user_id = ?', [idParam(req.params.id), req.user.id]);
  if (!r.affectedRows) throw notFound('Notification not found.');
  res.json({ ok: true });
}));

// ---------------- Incident reports ----------------
incidents.use(requireAuth);
incidents.get('/', requireRole('manager', 'driver', 'warehouse'), ah(async (req, res) => {
  const mine = req.user.role !== 'manager';
  const rows = await query(
    `SELECT i.*, p.tracking_number, d.delivery_number, w.name AS warehouse_name, u.full_name AS reported_by_name, u.role AS reporter_role
       FROM incident_reports i LEFT JOIN packages p ON p.id = i.package_id LEFT JOIN deliveries d ON d.id = i.delivery_id
       LEFT JOIN warehouses w ON w.id = i.warehouse_id JOIN users u ON u.id = i.reported_by
      ${mine ? 'WHERE i.reported_by = ?' : ''} ORDER BY i.status = 'OPEN' DESC, i.created_at DESC LIMIT 200`,
    mine ? [req.user.id] : [],
  );
  res.json({ incidents: rows });
}));

// Drivers: accident / vehicle / delay reports (optionally linked to one of their own tasks)
incidents.post('/', requireRole('driver', 'warehouse', 'manager'), ah(async (req, res) => {
  const data = check(req.body, {
    category: { type: 'enum', required: true, values: ['ACCIDENT', 'VEHICLE', 'DAMAGED', 'MISSING', 'DELAY', 'OTHER'], label: 'Type' },
    severity: { type: 'enum', values: ['LOW', 'MEDIUM', 'HIGH'], default: 'MEDIUM', label: 'Severity' },
    description: { type: 'string', required: true, minLen: 5, maxLen: 1000, label: 'Description' },
    delivery_id: { type: 'int', min: 1, label: 'Delivery' },
  });
  let packageId = null;
  if (data.delivery_id) {
    const d = await one('SELECT * FROM deliveries WHERE id = ?', [data.delivery_id]);
    if (!d) throw notFound('Delivery task not found.');
    if (req.user.role === 'driver' && d.driver_id !== req.user.driver_id) throw forbidden('You can only report incidents for your own tasks.');
    packageId = d.package_id;
  }
  const id = await tx(async (c) => {
    const [ins] = await c.query(
      'INSERT INTO incident_reports (category, severity, description, package_id, delivery_id, warehouse_id, reported_by) VALUES (?,?,?,?,?,?,?)',
      [data.category, data.severity, data.description, packageId, data.delivery_id, req.user.warehouse_id || null, req.user.id],
    );
    await notifyRole(c, 'manager', `${data.severity} incident: ${data.category.toLowerCase()}`, `${req.user.full_name}: ${data.description}`, '#/manager/incidents');
    return ins.insertId;
  });
  res.status(201).json({ id });
}));

incidents.post('/:id/resolve', requireRole('manager'), ah(async (req, res) => {
  const id = idParam(req.params.id);
  const { resolution } = check(req.body, { resolution: { type: 'string', required: true, maxLen: 500, label: 'Resolution' } });
  await tx(async (c) => {
    const [[i]] = await c.query('SELECT * FROM incident_reports WHERE id = ? FOR UPDATE', [id]);
    if (!i) throw notFound('Incident not found.');
    if (i.status === 'RESOLVED') throw conflict('Incident is already resolved.');
    await c.query("UPDATE incident_reports SET status = 'RESOLVED', resolution = ?, resolved_by = ?, resolved_at = UTC_TIMESTAMP() WHERE id = ?", [resolution, req.user.id, id]);
    await notify(c, i.reported_by, 'Incident resolved', resolution, null);
  });
  res.json({ ok: true });
}));

// ---------------- Operational task board ----------------
tasks.use(requireAuth);
const TASK_SELECT = `SELECT t.*, a.full_name AS assignee_name, a.role AS assignee_role, cb.full_name AS created_by_name
  FROM ops_tasks t LEFT JOIN users a ON a.id = t.assignee_id JOIN users cb ON cb.id = t.created_by`;

tasks.get('/', requireRole('manager', 'warehouse', 'driver', 'finance'), ah(async (req, res) => {
  const mine = req.user.role !== 'manager';
  const rows = await query(`${TASK_SELECT} ${mine ? 'WHERE t.assignee_id = ?' : ''}
    ORDER BY FIELD(t.status,'TODO','IN_PROGRESS','DONE'), FIELD(t.priority,'HIGH','NORMAL','LOW'), t.due_date IS NULL, t.due_date, t.id`,
    mine ? [req.user.id] : []);
  res.json({ tasks: rows });
}));

const TASK_FIELDS = {
  title: { type: 'string', required: true, maxLen: 150, label: 'Title' },
  description: { type: 'string', maxLen: 1000, label: 'Description' },
  assignee_id: { type: 'int', min: 1, label: 'Assignee' },
  priority: { type: 'enum', values: ['LOW', 'NORMAL', 'HIGH'], default: 'NORMAL', label: 'Priority' },
  due_date: { type: 'date', label: 'Due date' },
};

async function checkAssignee(id) {
  if (!id) return;
  const u = await one("SELECT id FROM users WHERE id = ? AND role <> 'customer' AND is_active = 1", [id]);
  if (!u) throw notFound('Assignee must be an active staff member.');
}

tasks.post('/', requireRole('manager'), ah(async (req, res) => {
  const data = check(req.body, TASK_FIELDS);
  await checkAssignee(data.assignee_id);
  const id = await tx(async (c) => {
    const [ins] = await c.query('INSERT INTO ops_tasks (title, description, assignee_id, priority, due_date, created_by) VALUES (?,?,?,?,?,?)',
      [data.title, data.description, data.assignee_id, data.priority, data.due_date, req.user.id]);
    if (data.assignee_id) await notify(c, data.assignee_id, 'New task assigned', data.title, null);
    return ins.insertId;
  });
  res.status(201).json({ id });
}));

tasks.put('/:id', requireRole('manager', 'warehouse', 'driver', 'finance'), ah(async (req, res) => {
  const id = idParam(req.params.id);
  const t = await one('SELECT * FROM ops_tasks WHERE id = ?', [id]);
  if (!t) throw notFound('Task not found.');
  if (req.user.role !== 'manager') {
    // Assignees may only move their own task across the board.
    if (t.assignee_id !== req.user.id) throw forbidden('You can only update tasks assigned to you.');
    const { status } = check(req.body, { status: { type: 'enum', required: true, values: ['TODO', 'IN_PROGRESS', 'DONE'] } });
    await query('UPDATE ops_tasks SET status = ? WHERE id = ?', [status, id]);
    return res.json({ ok: true });
  }
  const data = check({ ...t, due_date: t.due_date ? new Date(t.due_date).toISOString().slice(0, 10) : null, ...req.body }, {
    ...TASK_FIELDS, status: { type: 'enum', values: ['TODO', 'IN_PROGRESS', 'DONE'], default: 'TODO' },
  });
  await checkAssignee(data.assignee_id);
  await query('UPDATE ops_tasks SET title=?, description=?, assignee_id=?, priority=?, due_date=?, status=? WHERE id=?',
    [data.title, data.description, data.assignee_id, data.priority, data.due_date, data.status, id]);
  if (data.assignee_id && data.assignee_id !== t.assignee_id) await tx((c) => notify(c, data.assignee_id, 'Task assigned to you', data.title, null));
  res.json({ ok: true });
}));

tasks.delete('/:id', requireRole('manager'), ah(async (req, res) => {
  const r = await query('DELETE FROM ops_tasks WHERE id = ?', [idParam(req.params.id)]);
  if (!r.affectedRows) throw notFound('Task not found.');
  res.json({ ok: true });
}));

// ---------------- Reports & statistics ----------------
reports.use(requireAuth, requireRole('manager', 'finance'));
reports.get('/summary', ah(async (_req, res) => {
  const totals = await one(
    `SELECT (SELECT COUNT(*) FROM orders) AS total_orders,
            (SELECT COUNT(*) FROM orders WHERE created_at >= UTC_DATE()) AS orders_today,
            (SELECT COUNT(*) FROM packages) AS total_packages,
            (SELECT COUNT(*) FROM packages WHERE status_code IN ('ORDER_CREATED','RECEIVED_AT_WAREHOUSE','STORED','TRANSFER_IN_TRANSIT','ASSIGNED','PICKED_UP','IN_TRANSIT','OUT_FOR_DELIVERY')) AS pending_deliveries,
            (SELECT COUNT(*) FROM packages WHERE status_code IN ('ASSIGNED','PICKED_UP','IN_TRANSIT','OUT_FOR_DELIVERY')) AS in_delivery,
            (SELECT COUNT(*) FROM packages WHERE status_code = 'DELIVERED') AS completed_deliveries,
            (SELECT COUNT(*) FROM deliveries WHERE status = 'FAILED') AS failed_attempts,
            (SELECT COUNT(*) FROM packages WHERE status_code IN ('FAILED_DELIVERY','RETURN_PENDING')) AS open_exceptions,
            (SELECT COUNT(*) FROM packages WHERE status_code = 'RETURNED') AS returned,
            (SELECT COUNT(*) FROM incident_reports WHERE status = 'OPEN') AS open_incidents,
            (SELECT COUNT(*) FROM warehouse_transfers WHERE status IN ('REQUESTED','DRIVER_ASSIGNED','IN_TRANSIT')) AS open_transfers,
            (SELECT COUNT(*) FROM drivers WHERE availability = 'available') AS drivers_available`);
  const deliveryRate = await one(
    `SELECT SUM(status='DELIVERED') AS delivered, SUM(status='FAILED') AS failed FROM deliveries WHERE status IN ('DELIVERED','FAILED')`);
  totals.success_rate = deliveryRate.delivered + deliveryRate.failed > 0
    ? Math.round((1000 * deliveryRate.delivered) / (Number(deliveryRate.delivered) + Number(deliveryRate.failed))) / 10 : null;
  const byStatus = await query(
    `SELECT s.code, s.label, s.stage, COUNT(p.id) AS count FROM package_statuses s LEFT JOIN packages p ON p.status_code = s.code
      GROUP BY s.code, s.label, s.stage, s.sort_order ORDER BY s.sort_order`);
  const warehouses = await query(
    `SELECT w.id, w.name, w.code,
            (SELECT COALESCE(SUM(capacity),0) FROM storage_locations l WHERE l.warehouse_id = w.id AND l.is_active = 1) AS capacity,
            (SELECT COUNT(*) FROM packages p JOIN storage_locations l ON l.id = p.storage_location_id WHERE l.warehouse_id = w.id) AS occupied,
            (SELECT COUNT(*) FROM packages p WHERE p.current_warehouse_id = w.id) AS on_site
       FROM warehouses w WHERE w.is_active = 1 ORDER BY w.id`);
  const drivers = await query(
    `SELECT dr.id, u.full_name, dr.availability, dr.vehicle_plate,
            SUM(d.status = 'DELIVERED') AS delivered, SUM(d.status = 'FAILED') AS failed,
            SUM(d.status IN ('ASSIGNED','PICKED_UP','IN_TRANSIT','OUT_FOR_DELIVERY')) AS active
       FROM drivers dr JOIN users u ON u.id = dr.user_id LEFT JOIN deliveries d ON d.driver_id = dr.id
      GROUP BY dr.id, u.full_name, dr.availability, dr.vehicle_plate ORDER BY delivered DESC, u.full_name`);
  const daily = await query(
    `SELECT DATE(created_at) AS day, COUNT(*) AS orders FROM orders
      WHERE created_at >= DATE_SUB(UTC_DATE(), INTERVAL 13 DAY) GROUP BY DATE(created_at) ORDER BY day`);
  const failureReasons = await query(
    `SELECT failure_reason AS reason, COUNT(*) AS count FROM deliveries WHERE status = 'FAILED' GROUP BY failure_reason ORDER BY count DESC LIMIT 6`);
  const revenue = await one(
    `SELECT COALESCE(SUM(total),0) AS billed, COALESCE(SUM(CASE WHEN status='PAID' THEN total END),0) AS collected,
            COALESCE(SUM(CASE WHEN status='UNPAID' THEN total END),0) AS outstanding FROM bills WHERE status <> 'VOID'`);
  const byZone = await query(
    `SELECT z.name, COUNT(o.id) AS orders FROM delivery_zones z LEFT JOIN orders o ON o.delivery_zone_id = z.id GROUP BY z.id, z.name ORDER BY z.id`);
  res.json({ totals, byStatus, warehouses, drivers, daily, failureReasons, revenue, byZone });
}));

reports.get('/activity', requireRole('manager'), ah(async (_req, res) => {
  const rows = await query(
    `SELECT a.*, u.full_name FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT 100`);
  res.json({ activity: rows });
}));
