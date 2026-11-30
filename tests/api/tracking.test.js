import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, standardAgents, ids, createOrder, storedPackage, toDoor, anon, closePool, SIGNATURE, query } from './helpers.js';

let A; let C;
before(async () => { await resetDb(); A = await standardAgents(); C = await ids(); });
after(closePool);

describe('FR2 Package tracking', () => {
  test('public tracking returns status, stage, last update and history — without personal data', async () => {
    const o = await createOrder(A.customer, C.zones, { recipient_name: 'Private Person', delivery_address: 'Secret Flat 9Z' });
    const tn = o.packages[0].tracking_number;
    const res = await anon().get(`/api/tracking/${tn}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.tracking_number, tn);
    assert.equal(res.body.status.code, 'ORDER_CREATED');
    assert.equal(res.body.status.label, 'Order Created');
    assert.ok(res.body.last_updated);
    assert.ok(res.body.estimated_delivery_date);
    assert.match(res.body.estimate_note, /Estimated/);
    assert.equal(res.body.events.length, 1);
    const json = JSON.stringify(res.body);
    assert.ok(!json.includes('Private Person') && !json.includes('Secret Flat'), 'no recipient data for anonymous viewers');
    assert.equal(res.body.events[0].location, null, 'pickup address hidden from public');
  });

  test('order owner and staff see full details; other customers see the public view', async () => {
    const o = await createOrder(A.customer, C.zones, { recipient_name: 'Owner View' });
    const tn = o.packages[0].tracking_number;
    assert.equal((await A.customer.get(`/api/tracking/${tn}`)).body.recipient_name, 'Owner View');
    assert.equal((await A.manager.get(`/api/tracking/${tn}`)).body.recipient_name, 'Owner View');
    assert.equal((await A.customer2.get(`/api/tracking/${tn}`)).body.recipient_name, undefined);
  });

  test('tracking reflects staff and driver updates in chronological order (newest first)', async () => {
    const { tn, pkg } = await storedPackage(A, C);
    let t = (await anon().get(`/api/tracking/${tn}`)).body;
    assert.equal(t.status.code, 'STORED');
    assert.match(t.current_location, /Kwun Tong/);
    assert.deepEqual(t.events.map((e) => e.status_code), ['STORED', 'RECEIVED_AT_WAREHOUSE', 'ORDER_CREATED']);

    const deliveryId = await toDoor(A, C, pkg);
    t = (await anon().get(`/api/tracking/${tn}`)).body;
    assert.equal(t.status.code, 'OUT_FOR_DELIVERY');
    assert.deepEqual(t.events.slice(0, 4).map((e) => e.status_code), ['OUT_FOR_DELIVERY', 'IN_TRANSIT', 'PICKED_UP', 'ASSIGNED']);

    await A.driver.post(`/api/deliveries/${deliveryId}/deliver`).send({ received_by_name: 'R', signature_data: SIGNATURE });
    t = (await anon().get(`/api/tracking/${tn}`)).body;
    assert.equal(t.status.code, 'DELIVERED');
    assert.equal(t.estimated_delivery_date, null, 'no estimate once delivered');
    const times = t.events.map((e) => new Date(e.created_at).getTime());
    assert.deepEqual([...times].sort((a, b) => b - a), times);
    // history is permanent: all 8 events are kept
    assert.equal(t.events.length, 8);
  });

  test('unknown and malformed tracking numbers', async () => {
    assert.equal((await anon().get('/api/tracking/HK000000000LM')).status, 404);
    assert.equal((await anon().get('/api/tracking/abc')).status, 400);
    assert.equal((await anon().get('/api/tracking/%3Cscript%3E')).status, 400);
  });

  test('statuses are served from the database', async () => {
    const res = await anon().get('/api/meta');
    const codes = res.body.statuses.map((s) => s.code);
    for (const c of ['ORDER_CREATED', 'RECEIVED_AT_WAREHOUSE', 'STORED', 'ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'OUT_FOR_DELIVERY', 'DELIVERED', 'FAILED_DELIVERY', 'RETURN_PENDING', 'RETURNED']) {
      assert.ok(codes.includes(c), c);
    }
  });

  test('anonymous users and customers cannot modify tracking data', async () => {
    const { tn, pkg } = await storedPackage(A, C);
    assert.equal((await anon().post('/api/warehouse/store').send({ tracking_number: tn, storage_location_id: 1 })).status, 401);
    assert.equal((await A.customer.post('/api/deliveries/assign').send({ package_ids: [pkg.id], driver_id: 1 })).status, 403);
    const events = await query('SELECT COUNT(*) n FROM tracking_events WHERE package_id = ?', [pkg.id]);
    assert.equal(events[0].n, 3);
  });

  test('receiver confirmation: requires delivery and the right phone digits', async () => {
    const { tn, pkg } = await storedPackage(A, C, 'KTH', { recipient_phone: '9876 4321' });
    assert.equal((await anon().post(`/api/tracking/${tn}/confirm-receipt`).send({ phone_last4: '4321' })).status, 409, 'not delivered yet');
    const id = await toDoor(A, C, pkg);
    await A.driver.post(`/api/deliveries/${id}/deliver`).send({ received_by_name: 'R', signature_data: SIGNATURE });
    assert.equal((await anon().post(`/api/tracking/${tn}/confirm-receipt`).send({ phone_last4: '0000' })).status, 400);
    assert.equal((await anon().post(`/api/tracking/${tn}/confirm-receipt`).send({ phone_last4: '4321' })).status, 200);
    assert.equal((await A.customer.post(`/api/tracking/${tn}/confirm-receipt`)).status, 409, 'already confirmed');
    assert.ok((await anon().get(`/api/tracking/${tn}`)).body.receipt_confirmed_at);
  });

  test('performance: tracking lookup responds in under one second (NFR)', async () => {
    const { tn } = await storedPackage(A, C);
    const samples = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const r = await anon().get(`/api/tracking/${tn}`);
      samples.push(performance.now() - t0);
      assert.equal(r.status, 200);
    }
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.floor(samples.length * 0.95) - 1];
    console.log(`    tracking API over 20 requests: median ${samples[10].toFixed(1)} ms, p95 ${p95.toFixed(1)} ms, max ${samples.at(-1).toFixed(1)} ms`);
    assert.ok(samples.at(-1) < 1000, `max ${samples.at(-1)} ms`);
  });
});
