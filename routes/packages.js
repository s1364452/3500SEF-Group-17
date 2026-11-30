import { Router } from 'express';
import { query } from '../config/db.js';
import { ah } from '../lib/errors.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

const r = Router();
r.use(requireAuth, requireRole('manager', 'warehouse', 'finance'));

// Package monitor: search across all packages with filters.
r.get('/', ah(async (req, res) => {
  const where = [];
  const params = [];
  if (req.query.status) { where.push('p.status_code = ?'); params.push(String(req.query.status)); }
  if (req.query.warehouse_id) { where.push('p.current_warehouse_id = ?'); params.push(Number(req.query.warehouse_id)); }
  if (req.query.q) {
    const q = `%${String(req.query.q).trim()}%`;
    where.push('(p.tracking_number LIKE ? OR o.order_number LIKE ? OR o.recipient_name LIKE ?)');
    params.push(q, q, q);
  }
  const rows = await query(
    `SELECT p.id, p.tracking_number, p.status_code, s.label AS status_label, s.stage, p.description, p.weight_kg,
            p.delivery_attempts, p.updated_at, o.id AS order_id, o.order_number, o.recipient_name, o.service_level,
            o.estimated_delivery_date, w.name AS warehouse_name, l.code AS location_code, dz.name AS delivery_zone_name,
            (SELECT u.full_name FROM deliveries d JOIN drivers dr ON dr.id = d.driver_id JOIN users u ON u.id = dr.user_id
              WHERE d.package_id = p.id ORDER BY d.id DESC LIMIT 1) AS driver_name
       FROM packages p JOIN package_statuses s ON s.code = p.status_code JOIN orders o ON o.id = p.order_id
       JOIN delivery_zones dz ON dz.id = o.delivery_zone_id
       LEFT JOIN warehouses w ON w.id = p.current_warehouse_id LEFT JOIN storage_locations l ON l.id = p.storage_location_id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY p.updated_at DESC, p.id DESC LIMIT 300`,
    params,
  );
  res.json({ packages: rows });
}));

export default r;
