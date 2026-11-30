import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { calculateCharges, chargeableWeight } from '../../services/pricing.js';
import { resetDb, standardAgents, ids, storedPackage, toDoor, one, query, closePool, SIGNATURE, createOrder } from './helpers.js';

// Fixed pricing so the unit tests do not depend on the database
const PRICING = {
  zones: [
    { id: 1, code: 'HKI', name: 'Hong Kong Island', base_fee: 38, per_kg_fee: 6 },
    { id: 2, code: 'KLN', name: 'Kowloon', base_fee: 35, per_kg_fee: 5 },
  ],
  settings: { cross_zone_fee: 15, express_multiplier: 0.5, fragile_fee: 20, fuel_surcharge_rate: 0.05, insurance_rate: 0.01, volumetric_divisor: 5000 },
};
const pkg = (o) => ({ description: 'x', weight_kg: 1, length_cm: 10, width_cm: 10, height_cm: 10, declared_value: 0, is_fragile: false, ...o });

describe('FR5 Billing calculation (unit)', () => {
  test('chargeable weight uses the larger of actual and volumetric, rounded up to 0.5 kg', () => {
    assert.equal(chargeableWeight(pkg({ weight_kg: 2.2 }), 5000).chargeable, 2.5);
    assert.equal(chargeableWeight(pkg({ weight_kg: 1, length_cm: 50, width_cm: 40, height_cm: 30 }), 5000).chargeable, 12); // 60000/5000 = 12
    assert.equal(chargeableWeight(pkg({ weight_kg: 3.0 }), 5000).chargeable, 3);
  });

  test('same-zone standard parcel: base + per-kg + 5% fuel', () => {
    // KLN->KLN, 3 kg: 35 + 5*2 = 45.00; fuel 2.25; total 47.25
    const r = calculateCharges({ pickup_zone_id: 2, delivery_zone_id: 2, service_level: 'standard' }, [pkg({ weight_kg: 3 })], PRICING);
    assert.equal(r.subtotal, 45);
    assert.equal(r.total, 47.25);
    assert.equal(r.cross_zone, false);
    assert.deepEqual(r.items.map((i) => i.item_type), ['DELIVERY', 'FUEL']);
  });

  test('cross-zone express parcel with fragile handling and insurance', () => {
    // KLN->HKI, 2.2 kg -> 2.5 chargeable: 38 + 6*1.5 = 47.00
    // fragile 20, insurance 1% of 1000 = 10, cross-zone 15, express 50% of 47 = 23.50
    // subtotal 115.50, fuel 5.78 (5.775 rounded half-up in cents), total 121.28
    const r = calculateCharges({ pickup_zone_id: 2, delivery_zone_id: 1, service_level: 'express' },
      [pkg({ weight_kg: 2.2, is_fragile: true, declared_value: 1000 })], PRICING);
    const by = Object.fromEntries(r.items.map((i) => [i.item_type, i.amount]));
    assert.equal(by.DELIVERY, 47);
    assert.equal(by.FRAGILE, 20);
    assert.equal(by.INSURANCE, 10);
    assert.equal(by.CROSS_ZONE, 15);
    assert.equal(by.EXPRESS, 23.5);
    assert.equal(by.FUEL, 5.78);
    assert.equal(r.total, 121.28);
  });

  test('line items always add up exactly to the total (multi-package)', () => {
    for (let n = 1; n <= 6; n++) {
      const pkgs = Array.from({ length: n }, (_, i) => pkg({ weight_kg: 0.3 + i * 1.37, declared_value: 99.99 * i, is_fragile: i % 2 === 1 }));
      const r = calculateCharges({ pickup_zone_id: 1, delivery_zone_id: 2, service_level: n % 2 ? 'express' : 'standard' }, pkgs, PRICING);
      const sumCents = r.items.reduce((s, i) => s + Math.round(i.amount * 100), 0);
      assert.equal(sumCents, Math.round(r.total * 100));
      assert.equal(Math.round((r.subtotal + r.surcharges) * 100), Math.round(r.total * 100));
      // cross-zone fee is charged per package
      assert.equal(r.items.find((i) => i.item_type === 'CROSS_ZONE').amount, 15 * n);
    }
  });
});

describe('FR5 Billing (API)', () => {
  let A; let C;
  before(async () => { await resetDb(); A = await standardAgents(); C = await ids(); });
  after(closePool);

  test('invoice generated on delivery matches the pricing engine and the quote', async () => {
    const quote = (await A.customer.post('/api/orders/quote').send({
      sender_name: 'S', sender_phone: '9123 4567', pickup_address: 'Somewhere 1', pickup_zone_id: C.zones.KLN,
      recipient_name: 'R', recipient_phone: '9123 4567', delivery_address: 'Elsewhere 2', delivery_zone_id: C.zones.HKI,
      packages: [{ description: 'Books', weight_kg: 2.5, length_cm: 30, width_cm: 20, height_cm: 10 }],
    })).body.quote;
    const { pkg: p, order } = await storedPackage(A, C);
    const id = await toDoor(A, C, p);
    await A.driver.post(`/api/deliveries/${id}/deliver`).send({ received_by_name: 'R', signature_data: SIGNATURE });
    const bill = await one('SELECT * FROM bills WHERE order_id = ?', [order.id]);
    assert.match(bill.invoice_number, /^INV-\d{4}-\d{6}$/);
    assert.equal(Number(bill.total), quote.total);
    const items = await query('SELECT amount FROM bill_items WHERE bill_id = ?', [bill.id]);
    assert.equal(Math.round(items.reduce((s, i) => s + Number(i.amount) * 100, 0)), Math.round(Number(bill.total) * 100));
    // customer can view it
    const view = await A.customer.get(`/api/billing/bills/${bill.id}`);
    assert.equal(view.status, 200);
    assert.equal(view.body.items.length, items.length);
  });

  test('finance can mark bills paid/unpaid; customers and managers cannot', async () => {
    const bill = await one("SELECT * FROM bills WHERE status = 'UNPAID' LIMIT 1");
    assert.equal((await A.customer.post(`/api/billing/bills/${bill.id}/status`).send({ status: 'PAID' })).status, 403);
    assert.equal((await A.manager.post(`/api/billing/bills/${bill.id}/status`).send({ status: 'PAID' })).status, 403);
    assert.equal((await A.finance.post(`/api/billing/bills/${bill.id}/status`).send({ status: 'PAID' })).status, 200);
    let b = await one('SELECT * FROM bills WHERE id = ?', [bill.id]);
    assert.equal(b.status, 'PAID');
    assert.ok(b.paid_at);
    // paid invoices are never silently recalculated
    assert.equal((await A.finance.post(`/api/billing/orders/${bill.order_id}/generate`)).status, 409);
    assert.equal((await A.finance.post(`/api/billing/bills/${bill.id}/status`).send({ status: 'UNPAID' })).status, 200);
    b = await one('SELECT * FROM bills WHERE id = ?', [bill.id]);
    assert.equal(b.status, 'UNPAID');
    assert.equal(b.paid_at, null);
  });

  test('finance can generate an invoice early and pricing changes are validated', async () => {
    const o = await createOrder(A.customer, C.zones);
    const r = await A.finance.post(`/api/billing/orders/${o.id}/generate`);
    assert.equal(r.status, 201);
    assert.equal((await A.finance.put('/api/billing/pricing').send({ settings: { fuel_surcharge_rate: -1 } })).status, 400);
    assert.equal((await A.finance.put('/api/billing/pricing').send({ settings: { fuel_surcharge_rate: 0.1 } })).status, 200);
    // recalculating an unpaid invoice applies the new rate
    const before = Number((await one('SELECT total FROM bills WHERE id = ?', [r.body.bill_id])).total);
    await A.finance.post(`/api/billing/orders/${o.id}/generate`);
    const after = Number((await one('SELECT total FROM bills WHERE id = ?', [r.body.bill_id])).total);
    assert.ok(after > before, `${after} > ${before}`);
    assert.equal((await A.customer.put('/api/billing/pricing').send({ settings: { fuel_surcharge_rate: 0 } })).status, 403);
  });

  test('cancelled orders cannot be billed', async () => {
    const o = await createOrder(A.customer, C.zones);
    await A.customer.post(`/api/orders/${o.id}/cancel`);
    assert.equal((await A.finance.post(`/api/billing/orders/${o.id}/generate`)).status, 409);
  });
});
