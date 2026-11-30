import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, standardAgents, ids, orderBody, createOrder, query, one, closePool, anon, pkgByTn } from './helpers.js';

let A; let C;
before(async () => { await resetDb(); A = await standardAgents(); C = await ids(); });
after(closePool);

describe('FR1 Order management', () => {
  test('valid order is saved to MySQL with order number, tracking numbers and first tracking event', async () => {
    const res = await A.customer.post('/api/orders').send(orderBody(C.zones, {
      packages: [
        { description: 'Laptop', weight_kg: 2.2, length_cm: 40, width_cm: 30, height_cm: 8, declared_value: 8000, is_fragile: true },
        { description: 'Charger', weight_kg: 0.5, length_cm: 15, width_cm: 10, height_cm: 5 },
      ],
    }));
    assert.equal(res.status, 201);
    const { order } = res.body;
    assert.match(order.order_number, /^ORD-\d{4}-\d{6}$/);
    assert.equal(order.packages.length, 2);
    for (const p of order.packages) assert.match(p.tracking_number, /^HK\d{9}LM$/);

    const row = await one('SELECT * FROM orders WHERE order_number = ?', [order.order_number]);
    assert.equal(row.status, 'CREATED');
    assert.equal(row.recipient_name, 'Test Recipient');
    assert.ok(row.estimated_delivery_date, 'estimated delivery date recorded');
    const pkgs = await query('SELECT * FROM packages WHERE order_id = ? ORDER BY id', [row.id]);
    assert.equal(pkgs.length, 2);
    assert.equal(pkgs[0].status_code, 'ORDER_CREATED');
    assert.equal(Number(pkgs[0].weight_kg), 2.2);
    assert.equal(pkgs[0].is_fragile, 1);
    const events = await query('SELECT * FROM tracking_events WHERE package_id = ?', [pkgs[0].id]);
    assert.equal(events.length, 1);
    assert.equal(events[0].status_code, 'ORDER_CREATED');
  });

  test('incomplete or invalid submissions are rejected with field errors and nothing is saved', async () => {
    const before = (await one('SELECT COUNT(*) n FROM orders')).n;
    const cases = [
      [{ recipient_name: '' }, 'recipient_name'],
      [{ delivery_address: '' }, 'delivery_address'],
      [{ recipient_phone: 'call me' }, 'recipient_phone'],
      [{ delivery_zone_id: 999 }, 'delivery_zone_id'],
      [{ service_level: 'overnight' }, 'service_level'],
      [{ packages: [] }, 'packages'],
      [{ packages: [{ description: 'x', weight_kg: 0, length_cm: 10, width_cm: 10, height_cm: 10 }] }, 'packages.0.weight_kg'],
      [{ packages: [{ description: 'x', weight_kg: 1, length_cm: -5, width_cm: 10, height_cm: 10 }] }, 'packages.0.length_cm'],
      [{ packages: [{ weight_kg: 1, length_cm: 10, width_cm: 10, height_cm: 10 }] }, 'packages.0.description'],
      [{ packages: Array.from({ length: 11 }, () => ({ description: 'x', weight_kg: 1, length_cm: 1, width_cm: 1, height_cm: 1 })) }, 'packages'],
    ];
    for (const [override, fieldName] of cases) {
      const res = await A.customer.post('/api/orders').send(orderBody(C.zones, override));
      assert.equal(res.status, 400, `expected 400 for ${fieldName}`);
      assert.ok(res.body.details[fieldName], `expected error on ${fieldName}, got ${JSON.stringify(res.body.details)}`);
    }
    const empty = await A.customer.post('/api/orders').send({});
    assert.equal(empty.status, 400);
    assert.equal((await one('SELECT COUNT(*) n FROM orders')).n, before, 'no partial orders saved');
  });

  test('tracking numbers are unique across many orders (and enforced by a UNIQUE index)', async () => {
    const all = [];
    for (let i = 0; i < 10; i++) {
      const o = await createOrder(A.customer, C.zones, { packages: [1, 2, 3].map((n) => ({ description: `Item ${n}`, weight_kg: n, length_cm: 10, width_cm: 10, height_cm: 10 })) });
      all.push(...o.packages.map((p) => p.tracking_number));
    }
    assert.equal(all.length, 30);
    assert.equal(new Set(all).size, 30);
    const dbAll = (await query('SELECT tracking_number FROM packages')).map((r) => r.tracking_number);
    assert.equal(new Set(dbAll).size, dbAll.length);
    await assert.rejects(
      query("INSERT INTO packages (tracking_number, order_id, description, weight_kg, length_cm, width_cm, height_cm) SELECT tracking_number, order_id, 'dup', 1, 1, 1, 1 FROM packages LIMIT 1"),
      /Duplicate entry/,
    );
  });

  test('concurrent order creation still yields unique order and tracking numbers', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => createOrder(A.customer, C.zones)));
    assert.equal(new Set(results.map((o) => o.order_number)).size, 8);
    assert.equal(new Set(results.map((o) => o.packages[0].tracking_number)).size, 8);
  });

  test('customers list only their own orders; search and status filters work', async () => {
    const o = await createOrder(A.customer, C.zones, { recipient_name: 'Searchable Person' });
    const mine = (await A.customer.get('/api/orders')).body.orders;
    assert.ok(mine.every((x) => x.customer_name === 'Emily Tsang'));
    const byName = (await A.customer.get('/api/orders?q=Searchable')).body.orders;
    assert.equal(byName.length, 1);
    assert.equal(byName[0].id, o.id);
    const byTn = (await A.manager.get(`/api/orders?q=${o.packages[0].tracking_number}`)).body.orders;
    assert.equal(byTn[0].id, o.id);
    const delivered = (await A.manager.get('/api/orders?status=DELIVERED')).body.orders;
    assert.ok(delivered.length > 0 && delivered.every((x) => x.status === 'DELIVERED'));
  });

  test('order details include packages, history and an estimate before the invoice exists', async () => {
    const o = await createOrder(A.customer, C.zones);
    const res = await A.customer.get(`/api/orders/${o.id}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.packages.length, 1);
    assert.equal(res.body.packages[0].events.length, 1);
    assert.equal(res.body.bill, null);
    assert.ok(res.body.estimate.total > 0);
    assert.equal(res.body.permissions.edit, true);
  });

  test('customer may edit and cancel only before warehouse processing', async () => {
    const o = await createOrder(A.customer, C.zones);
    const body = orderBody(C.zones, { recipient_name: 'Changed Name', notes: 'Ring twice' });
    assert.equal((await A.customer.put(`/api/orders/${o.id}`).send(body)).status, 200);
    assert.equal((await one('SELECT recipient_name FROM orders WHERE id = ?', [o.id])).recipient_name, 'Changed Name');

    // once received at the warehouse the customer can no longer edit or cancel
    await A.warehouse.post('/api/warehouse/receive').send({ tracking_number: o.packages[0].tracking_number, warehouse_id: C.wh.KTH });
    assert.equal((await A.customer.put(`/api/orders/${o.id}`).send(body)).status, 409);
    assert.equal((await A.customer.post(`/api/orders/${o.id}/cancel`)).status, 409);

    const o2 = await createOrder(A.customer, C.zones);
    assert.equal((await A.customer.post(`/api/orders/${o2.id}/cancel`)).status, 200);
    assert.equal((await pkgByTn(o2.packages[0].tracking_number)).status_code, 'CANCELLED');
    assert.equal((await one('SELECT status FROM orders WHERE id = ?', [o2.id])).status, 'CANCELLED');
  });

  test('another customer cannot edit or cancel my order', async () => {
    const o = await createOrder(A.customer, C.zones);
    assert.equal((await A.customer2.put(`/api/orders/${o.id}`).send(orderBody(C.zones))).status, 404);
    assert.equal((await A.customer2.post(`/api/orders/${o.id}/cancel`)).status, 404);
  });

  test('price quote endpoint validates input and returns itemised charges', async () => {
    const ok = await A.customer.post('/api/orders/quote').send(orderBody(C.zones));
    assert.equal(ok.status, 200);
    assert.ok(ok.body.quote.items.length >= 2);
    assert.equal((await A.customer.post('/api/orders/quote').send({ packages: [] })).status, 400);
    assert.equal((await anon().post('/api/orders/quote').send(orderBody(C.zones))).status, 401);
  });
});
