import crypto from 'node:crypto';
import { now } from '../config/db.js';

/** Atomically reserves the next value of a named sequence (call inside a transaction). */
export async function nextSeq(conn, name) {
  const [rows] = await conn.query('SELECT next_value FROM id_sequences WHERE name = ? FOR UPDATE', [name]);
  if (!rows.length) throw new Error(`Unknown sequence ${name}`);
  const value = rows[0].next_value;
  await conn.query('UPDATE id_sequences SET next_value = next_value + 1 WHERE name = ?', [name]);
  return value;
}

const year = () => now().getUTCFullYear();

export const orderNumber = async (c) => `ORD-${year()}-${String(await nextSeq(c, 'order')).padStart(6, '0')}`;
export const invoiceNumber = async (c) => `INV-${year()}-${String(await nextSeq(c, 'invoice')).padStart(6, '0')}`;
export const deliveryNumber = async (c) => `DLV-${String(await nextSeq(c, 'delivery')).padStart(6, '0')}`;
export const transferNumber = async (c) => `TRF-${String(await nextSeq(c, 'transfer')).padStart(5, '0')}`;
export const returnNumber = async (c) => `RTN-${String(await nextSeq(c, 'return')).padStart(5, '0')}`;

/**
 * Tracking numbers: "HK" + 6-digit sequence + 3 random digits + "LM", e.g. HK100001482LM.
 * The sequence part guarantees uniqueness; the random part makes numbers hard to guess
 * (the public tracking page only needs the number).
 */
export async function trackingNumber(conn) {
  const seq = await nextSeq(conn, 'package');
  const rand = String(crypto.randomInt(0, 1000)).padStart(3, '0');
  return `HK${seq}${rand}LM`;
}
