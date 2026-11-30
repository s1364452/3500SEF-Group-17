import { loadPricing, calculateCharges } from './pricing.js';
import { invoiceNumber } from '../lib/ids.js';
import { conflict, notFound } from '../lib/errors.js';

/**
 * Creates the invoice for an order, or recalculates it if it already exists and is UNPAID.
 * Paid or void invoices are never silently changed.
 */
export async function generateBill(conn, orderId, userId = null) {
  const [[order]] = await conn.query('SELECT * FROM orders WHERE id = ? FOR UPDATE', [orderId]);
  if (!order) throw notFound('Order not found.');
  const [packages] = await conn.query('SELECT * FROM packages WHERE order_id = ? ORDER BY id', [orderId]);
  const pricing = await loadPricing(conn);
  const calc = calculateCharges(order, packages, pricing);
  const [[existing]] = await conn.query('SELECT * FROM bills WHERE order_id = ?', [orderId]);
  const terms = pricing.settings.payment_terms_days || 14;

  let billId;
  if (existing) {
    if (existing.status !== 'UNPAID') throw conflict(`Invoice ${existing.invoice_number} is ${existing.status} and cannot be recalculated.`);
    billId = existing.id;
    await conn.query('UPDATE bills SET subtotal=?, surcharges=?, total=?, updated_by=? WHERE id=?', [
      calc.subtotal, calc.surcharges, calc.total, userId, billId,
    ]);
    await conn.query('DELETE FROM bill_items WHERE bill_id = ?', [billId]);
  } else {
    const number = await invoiceNumber(conn);
    const [r] = await conn.query(
      `INSERT INTO bills (invoice_number, order_id, subtotal, surcharges, total, status, issued_at, due_date, updated_by)
       VALUES (?,?,?,?,?, 'UNPAID', UTC_TIMESTAMP(), DATE_ADD(UTC_DATE(), INTERVAL ? DAY), ?)`,
      [number, orderId, calc.subtotal, calc.surcharges, calc.total, terms, userId],
    );
    billId = r.insertId;
  }
  for (const it of calc.items) {
    await conn.query(
      'INSERT INTO bill_items (bill_id, line_no, item_type, description, quantity, unit_price, amount) VALUES (?,?,?,?,?,?,?)',
      [billId, it.line_no, it.item_type, it.description, it.quantity, it.unit_price, it.amount],
    );
  }
  return billId;
}
