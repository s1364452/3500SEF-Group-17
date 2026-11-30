import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, standardAgents, ids, createOrder, storedPackage, toDoor, pkgByTn, query, one, closePool, SIGNATURE, EMAIL } from './helpers.js';

let A; let C;
before(async () => { await resetDb(); A = await standardAgents(); C = await ids(); });
after(closePool);

const deliver = (agent, id, body = { received_by_name: 'Recipient', signature_data: SIGNATURE }) => agent.post(`/api/deliveries/${id}/deliver`).send(body);

describe('FR4 Delivery management', () => {
  test('driver assignment requires a stored parcel and an on-duty driver', async () => {
    const o = await createOrder(A.customer, C.zones);
    const fresh = await pkgByTn(o.packages[0].tracking_number);
    const notStored = await A.manager.post('/api/deliveries/assign').send({ package_ids: [fresh.id], driver_id: C.drivers[EMAIL.driver] });
    assert.equal(notStored.status, 409);
    assert.match(notStored.body.error, /stored at a warehouse first/);

    const { pkg } = await storedPackage(A, C);
    const off = await A.manager.post('/api/deliveries/assign').send({ package_ids: [pkg.id], driver_id: C.drivers[EMAIL.offDriver] });
    assert.equal(off.status, 409);
    assert.match(off.body.error, /off duty/);

    const past = await A.manager.post('/api/deliveries/assign').send({ package_ids: [pkg.id], driver_id: C.drivers[EMAIL.driver], scheduled_date: '2020-01-01' });
    assert.equal(past.status, 400);

    const ok = await A.manager.post('/api/deliveries/assign').send({ package_ids: [pkg.id], driver_id: C.drivers[EMAIL.driver] });
    assert.equal(ok.status, 201);
    const d = await one('SELECT * FROM deliveries WHERE id = ?', [ok.body.deliveries[0].id]);
    assert.equal(d.status, 'ASSIGNED');
    assert.equal(d.origin_warehouse_id, C.wh.KTH);
    assert.equal((await pkgByTn(pkg.tracking_number)).status_code, 'ASSIGNED');
    // driver is notified and sees the task
    const my = (await A.driver.get('/api/deliveries/my')).body.active;
    assert.ok(my.some((t) => t.id === d.id));
    assert.ok((await query('SELECT 1 FROM notifications n JOIN users u ON u.id = n.user_id WHERE u.email = ? AND n.title LIKE ?', [EMAIL.driver, `%${d.delivery_number}%`])).length);
    // assigning the same parcel twice is invalid
    assert.equal((await A.manager.post('/api/deliveries/assign').send({ package_ids: [pkg.id], driver_id: C.drivers[EMAIL.driver2] })).status, 409);
  });

  test('drivers can only view and update their own tasks', async () => {
    const { pkg } = await storedPackage(A, C);
    const r = await A.manager.post('/api/deliveries/assign').send({ package_ids: [pkg.id], driver_id: C.drivers[EMAIL.driver] });
    const id = r.body.deliveries[0].id;
    assert.equal((await A.driver2.get(`/api/deliveries/${id}`)).status, 403);
    assert.equal((await A.driver2.post(`/api/deliveries/${id}/pickup`)).status, 403);
    assert.equal((await A.driver.get(`/api/deliveries/${id}`)).status, 200);
    assert.ok((await A.driver.get(`/api/deliveries/${id}`)).body.directions.to_recipient.startsWith('https://www.google.com/maps/'));
  });

  test('status transitions must follow the workflow (no delivery before pickup/dispatch)', async () => {
    const { pkg } = await storedPackage(A, C);
    const r = await A.manager.post('/api/deliveries/assign').send({ package_ids: [pkg.id], driver_id: C.drivers[EMAIL.driver] });
    const id = r.body.deliveries[0].id;
    assert.equal((await deliver(A.driver, id)).status, 409, 'cannot deliver an un-picked-up parcel');
    assert.equal((await A.driver.post(`/api/deliveries/${id}/status`).send({ status: 'OUT_FOR_DELIVERY' })).status, 409, 'must pick up first');
    assert.equal((await A.driver.post(`/api/deliveries/${id}/fail`).send({ reason: 'x' })).status, 409);
    assert.equal((await A.driver.post(`/api/deliveries/${id}/status`).send({ status: 'DELIVERED' })).status, 400, 'DELIVERED is not a free status');

    assert.equal((await A.driver.post(`/api/deliveries/${id}/pickup`)).status, 200);
    assert.equal((await A.driver.post(`/api/deliveries/${id}/pickup`)).status, 409, 'double pickup');
    let p = await pkgByTn(pkg.tracking_number);
    assert.equal(p.status_code, 'PICKED_UP');
    assert.equal(p.storage_location_id, null, 'storage released on dispatch');
    assert.equal((await one("SELECT COUNT(*) n FROM inventory_movements WHERE package_id = ? AND movement_type = 'CHECK_OUT'", [p.id])).n, 1);

    assert.equal((await deliver(A.driver, id)).status, 409, 'still not out for delivery');
    assert.equal((await A.driver.post(`/api/deliveries/${id}/status`).send({ status: 'OUT_FOR_DELIVERY' })).status, 200);
    assert.equal((await deliver(A.driver, id, { received_by_name: 'R' })).status, 400, 'proof is required');
    assert.equal((await deliver(A.driver, id, { received_by_name: 'R', signature_data: 'data:text/html;base64,PHNjcmlwdD4=' })).status, 400, 'only images accepted');
    assert.equal((await deliver(A.driver, id)).status, 200);
    p = await pkgByTn(pkg.tracking_number);
    assert.equal(p.status_code, 'DELIVERED');
    const proof = await one('SELECT * FROM delivery_proofs WHERE delivery_id = ?', [id]);
    assert.ok(proof.delivered_at && proof.signature_data.startsWith('data:image/png'));
    assert.equal((await one('SELECT status FROM deliveries WHERE id = ?', [id])).status, 'DELIVERED');
    assert.equal((await deliver(A.driver, id)).status, 409, 'cannot deliver twice');
  });

  test('successful delivery updates the order, notifies the customer and generates the bill', async () => {
    const { pkg, order } = await storedPackage(A, C);
    const id = await toDoor(A, C, pkg);
    await deliver(A.driver, id);
    const o = await one('SELECT * FROM orders WHERE id = ?', [order.id]);
    assert.equal(o.status, 'DELIVERED');
    const bill = await one('SELECT * FROM bills WHERE order_id = ?', [order.id]);
    assert.ok(bill, 'bill created automatically on completion');
    assert.equal(bill.status, 'UNPAID');
    const notes = (await A.customer.get('/api/notifications')).body.notifications;
    assert.ok(notes.some((n) => n.title.includes(pkg.tracking_number) && n.title.includes('Delivered')));
    // manager dashboard sees it as completed
    const done = (await A.manager.get('/api/deliveries?status=DELIVERED')).body.deliveries;
    assert.ok(done.some((d) => d.id === id));
  });

  test('a failed attempt is never completed; manager can schedule redelivery', async () => {
    const { pkg, order } = await storedPackage(A, C);
    const id = await toDoor(A, C, pkg);
    const f = await A.driver.post(`/api/deliveries/${id}/fail`).send({ reason: 'Recipient not at home' });
    assert.equal(f.status, 200);
    assert.equal(f.body.return_number, null);
    let p = await pkgByTn(pkg.tracking_number);
    assert.equal(p.status_code, 'FAILED_DELIVERY');
    assert.equal(p.delivery_attempts, 1);
    assert.equal(p.current_warehouse_id, C.wh.KTH, 'returned to depot');
    assert.equal((await one('SELECT status FROM orders WHERE id = ?', [order.id])).status, 'EXCEPTION');
    assert.equal((await one('SELECT status FROM deliveries WHERE id = ?', [id])).status, 'FAILED');
    assert.equal((await deliver(A.driver, id)).status, 409, 'failed task cannot become delivered');
    assert.equal(await one('SELECT * FROM bills WHERE order_id = ?', [order.id]), null, 'no bill for an incomplete delivery');

    // redelivery
    const id2 = await toDoor(A, C, p, A.driver2, EMAIL.driver2);
    assert.equal((await one('SELECT attempt_no FROM deliveries WHERE id = ?', [id2])).attempt_no, 2);
    assert.equal((await deliver(A.driver2, id2)).status, 200);
    p = await pkgByTn(pkg.tracking_number);
    assert.equal(p.status_code, 'DELIVERED');
    assert.equal(p.delivery_attempts, 2);
  });

  test('a rejected delivery triggers the return process (not completion)', async () => {
    const { pkg, order } = await storedPackage(A, C);
    const id = await toDoor(A, C, pkg);
    const f = await A.driver.post(`/api/deliveries/${id}/fail`).send({ reason: 'Recipient refused the package', rejected: true });
    assert.equal(f.status, 200);
    assert.match(f.body.return_number, /^RTN-/);
    let p = await pkgByTn(pkg.tracking_number);
    assert.equal(p.status_code, 'RETURN_PENDING');
    const codes = (await query('SELECT status_code FROM tracking_events WHERE package_id = ? ORDER BY id', [p.id])).map((e) => e.status_code);
    assert.deepEqual(codes.slice(-2), ['FAILED_DELIVERY', 'RETURN_PENDING']);
    assert.ok(!codes.includes('DELIVERED'));
    assert.equal((await one("SELECT status FROM return_requests WHERE package_id = ?", [p.id])).status, 'PENDING');
    // cannot be re-assigned for delivery while a return is pending
    assert.equal((await A.manager.post('/api/deliveries/assign').send({ package_ids: [p.id], driver_id: C.drivers[EMAIL.driver] })).status, 409);

    assert.equal((await A.warehouse.post('/api/warehouse/returns/complete').send({ tracking_number: pkg.tracking_number })).status, 200);
    p = await pkgByTn(pkg.tracking_number);
    assert.equal(p.status_code, 'RETURNED');
    assert.equal(p.current_warehouse_id, null);
    assert.equal((await one('SELECT status FROM orders WHERE id = ?', [order.id])).status, 'RETURNED');
    assert.equal((await one("SELECT status FROM return_requests WHERE package_id = ?", [p.id])).status, 'COMPLETED');
    assert.ok(await one('SELECT id FROM bills WHERE order_id = ?', [order.id]), 'returned shipments are billed');
  });

  test('three failed attempts automatically start a return', async () => {
    const { pkg } = await storedPackage(A, C);
    let p = pkg;
    for (let i = 1; i <= 3; i++) {
      const id = await toDoor(A, C, p);
      const f = await A.driver.post(`/api/deliveries/${id}/fail`).send({ reason: `No answer ${i}` });
      assert.equal(f.status, 200);
      p = await pkgByTn(pkg.tracking_number);
      if (i < 3) assert.equal(p.status_code, 'FAILED_DELIVERY');
    }
    assert.equal(p.status_code, 'RETURN_PENDING');
    assert.equal(p.delivery_attempts, 3);
  });

  test('manager can return a failed parcel to sender instead of redelivering', async () => {
    const { pkg } = await storedPackage(A, C);
    const id = await toDoor(A, C, pkg);
    await A.driver.post(`/api/deliveries/${id}/fail`).send({ reason: 'Address does not exist' });
    const r = await A.manager.post(`/api/deliveries/packages/${pkg.id}/return`).send({ reason: 'Invalid address' });
    assert.equal(r.status, 201);
    assert.equal((await pkgByTn(pkg.tracking_number)).status_code, 'RETURN_PENDING');
    const ex = (await A.manager.get('/api/deliveries/exceptions')).body;
    assert.ok(ex.open.some((x) => x.id === pkg.id && x.status_code === 'RETURN_PENDING'));
  });

  test('unassigning before pickup puts the parcel back in storage', async () => {
    const { pkg } = await storedPackage(A, C);
    const r = await A.manager.post('/api/deliveries/assign').send({ package_ids: [pkg.id], driver_id: C.drivers[EMAIL.driver] });
    const id = r.body.deliveries[0].id;
    assert.equal((await A.manager.post(`/api/deliveries/${id}/cancel`)).status, 200);
    assert.equal((await pkgByTn(pkg.tracking_number)).status_code, 'STORED');
    assert.equal((await A.driver.post(`/api/deliveries/${id}/pickup`)).status, 409);
  });

  test('cancelling a redelivery assignment returns the parcel to failed / awaiting decision', async () => {
    const { pkg } = await storedPackage(A, C);
    const id = await toDoor(A, C, pkg);
    await A.driver.post(`/api/deliveries/${id}/fail`).send({ reason: 'Nobody home' });
    const r = await A.manager.post('/api/deliveries/assign').send({ package_ids: [pkg.id], driver_id: C.drivers[EMAIL.driver2] });
    assert.equal((await A.manager.post(`/api/deliveries/${r.body.deliveries[0].id}/cancel`)).status, 200);
    const p = await pkgByTn(pkg.tracking_number);
    assert.equal(p.status_code, 'FAILED_DELIVERY');
    assert.equal(p.delivery_attempts, 1, 'a cancelled assignment is not an attempt');
  });

  test('warehouse can record dispatch to the assigned driver', async () => {
    const { pkg } = await storedPackage(A, C);
    assert.equal((await A.warehouse.post('/api/warehouse/dispatch').send({ tracking_number: pkg.tracking_number })).status, 409, 'not assigned yet');
    await A.manager.post('/api/deliveries/assign').send({ package_ids: [pkg.id], driver_id: C.drivers[EMAIL.driver] });
    assert.equal((await A.warehouse.post('/api/warehouse/dispatch').send({ tracking_number: pkg.tracking_number })).status, 200);
    assert.equal((await pkgByTn(pkg.tracking_number)).status_code, 'PICKED_UP');
  });

  test('driver incident reports reach the manager and can be resolved', async () => {
    const r = await A.driver.post('/api/incidents').send({ category: 'ACCIDENT', severity: 'HIGH', description: 'Rear-ended at traffic light' });
    assert.equal(r.status, 201);
    const list = (await A.manager.get('/api/incidents')).body.incidents;
    assert.ok(list.some((i) => i.id === r.body.id && i.status === 'OPEN'));
    assert.equal((await A.manager.post(`/api/incidents/${r.body.id}/resolve`).send({ resolution: 'Handled' })).status, 200);
    assert.equal((await A.driver.post(`/api/incidents/${r.body.id}/resolve`).send({ resolution: 'x' })).status, 403);
  });
});
