import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { resetDb, standardAgents, ids, createOrder, storedPackage, freeLocation, pkgByTn, query, one, closePool } from './helpers.js';

let A; let C;
before(async () => { await resetDb(); A = await standardAgents(); C = await ids(); });
after(closePool);

describe('FR3 Warehouse management', () => {
  test('arrival is recorded before storage; storage assigns a location and logs movements', async () => {
    const o = await createOrder(A.customer, C.zones);
    const tn = o.packages[0].tracking_number;
    const loc = await freeLocation(C.wh.KTH);

    // storing before arrival is rejected
    const early = await A.warehouse.post('/api/warehouse/store').send({ tracking_number: tn, storage_location_id: loc });
    assert.equal(early.status, 409);
    assert.match(early.body.error, /received at the warehouse/i);

    const rcv = await A.warehouse.post('/api/warehouse/receive').send({ tracking_number: tn, warehouse_id: C.wh.KTH });
    assert.equal(rcv.status, 200);
    let p = await pkgByTn(tn);
    assert.equal(p.status_code, 'RECEIVED_AT_WAREHOUSE');
    assert.equal(p.current_warehouse_id, C.wh.KTH);
    assert.equal(p.storage_location_id, null);
    assert.equal((await one('SELECT status FROM orders WHERE id = ?', [p.order_id])).status, 'PROCESSING');

    // receiving twice is not allowed
    assert.equal((await A.warehouse.post('/api/warehouse/receive').send({ tracking_number: tn, warehouse_id: C.wh.KTH })).status, 409);

    const st = await A.warehouse.post('/api/warehouse/store').send({ tracking_number: tn, storage_location_id: loc });
    assert.equal(st.status, 200);
    p = await pkgByTn(tn);
    assert.equal(p.status_code, 'STORED');
    assert.equal(p.storage_location_id, loc);
    const moves = (await query('SELECT movement_type FROM inventory_movements WHERE package_id = ? ORDER BY id', [p.id])).map((m) => m.movement_type);
    assert.deepEqual(moves, ['CHECK_IN', 'STORE']);
  });

  test('invalid storage assignments are rejected: occupied place, other warehouse, inactive place', async () => {
    const a = await storedPackage(A, C);
    const o = await createOrder(A.customer, C.zones);
    const tn = o.packages[0].tracking_number;
    await A.warehouse.post('/api/warehouse/receive').send({ tracking_number: tn, warehouse_id: C.wh.KTH });

    const occupied = await A.warehouse.post('/api/warehouse/store').send({ tracking_number: tn, storage_location_id: a.pkg.storage_location_id });
    assert.equal(occupied.status, 409);
    assert.match(occupied.body.error, /full/);

    const otherWh = await freeLocation(C.wh.CWD);
    const wrong = await A.warehouse.post('/api/warehouse/store').send({ tracking_number: tn, storage_location_id: otherWh });
    assert.equal(wrong.status, 409);
    assert.match(wrong.body.error, /belongs to/);

    const inactive = await freeLocation(C.wh.KTH);
    assert.equal((await A.manager.put(`/api/warehouse/locations/${inactive}`).send({ is_active: false })).status, 200);
    assert.equal((await A.warehouse.post('/api/warehouse/store').send({ tracking_number: tn, storage_location_id: inactive })).status, 409);
    // an occupied place cannot be deactivated
    assert.equal((await A.manager.put(`/api/warehouse/locations/${a.pkg.storage_location_id}`).send({ is_active: false })).status, 409);
    assert.equal((await pkgByTn(tn)).status_code, 'RECEIVED_AT_WAREHOUSE');
  });

  test('transfer A → B records origin/destination and only updates location on arrival', async () => {
    const { tn, pkg } = await storedPackage(A, C, 'KTH');
    // same-warehouse transfer is invalid
    assert.equal((await A.warehouse.post('/api/warehouse/transfers').send({ tracking_number: tn, to_warehouse_id: C.wh.KTH })).status, 409);

    const req = await A.warehouse.post('/api/warehouse/transfers').send({ tracking_number: tn, to_warehouse_id: C.wh.CWD, reason: 'test' });
    assert.equal(req.status, 201);
    const trId = req.body.transfer.id;
    let tr = await one('SELECT * FROM warehouse_transfers WHERE id = ?', [trId]);
    assert.equal(tr.status, 'REQUESTED');
    assert.equal(tr.from_warehouse_id, C.wh.KTH);
    assert.equal(tr.to_warehouse_id, C.wh.CWD);

    // a second open transfer for the same parcel is rejected; dispatch needs a driver
    assert.equal((await A.warehouse.post('/api/warehouse/transfers').send({ tracking_number: tn, to_warehouse_id: C.wh.TYD })).status, 409);
    assert.equal((await A.warehouse.post(`/api/warehouse/transfers/${trId}/dispatch`)).status, 409);
    // parcel with an open transfer cannot be assigned for delivery
    assert.equal((await A.manager.post('/api/deliveries/assign').send({ package_ids: [pkg.id], driver_id: C.drivers['driver@lms.demo'] })).status, 409);

    assert.equal((await A.manager.post(`/api/warehouse/transfers/${trId}/assign-driver`).send({ driver_id: C.drivers['driver2@lms.demo'] })).status, 200);
    // only the assigned driver can confirm pickup
    assert.equal((await A.driver.post(`/api/warehouse/transfers/${trId}/dispatch`)).status, 403);
    assert.equal((await A.driver2.post(`/api/warehouse/transfers/${trId}/dispatch`)).status, 200);
    let p = await pkgByTn(tn);
    assert.equal(p.status_code, 'TRANSFER_IN_TRANSIT');
    assert.equal(p.current_warehouse_id, null, 'not yet at destination');
    assert.equal(p.storage_location_id, null, 'storage place released at origin');

    // arrival must be scanned at the destination warehouse
    const wrongWh = await A.warehouse.post('/api/warehouse/receive').send({ tracking_number: tn, warehouse_id: C.wh.TYD });
    assert.equal(wrongWh.status, 409);
    assert.match(wrongWh.body.error, /Wrong warehouse/);

    const loc = await freeLocation(C.wh.CWD);
    assert.equal((await A.warehouse.post(`/api/warehouse/transfers/${trId}/receive`).send({ storage_location_id: loc })).status, 200);
    p = await pkgByTn(tn);
    assert.equal(p.status_code, 'STORED');
    assert.equal(p.current_warehouse_id, C.wh.CWD);
    assert.equal(p.storage_location_id, loc);
    tr = await one('SELECT * FROM warehouse_transfers WHERE id = ?', [trId]);
    assert.equal(tr.status, 'RECEIVED');
    assert.ok(tr.dispatched_at && tr.received_at);
    const moves = (await query('SELECT movement_type, warehouse_id FROM inventory_movements WHERE package_id = ? ORDER BY id', [p.id]));
    assert.deepEqual(moves.map((m) => m.movement_type), ['CHECK_IN', 'STORE', 'TRANSFER_OUT', 'TRANSFER_IN', 'STORE']);
  });

  test('damaged / missing exceptions are recorded and keep the package status', async () => {
    const { tn, pkg } = await storedPackage(A, C);
    const r = await A.warehouse.post('/api/warehouse/exceptions').send({ tracking_number: tn, category: 'DAMAGED', description: 'Box crushed' });
    assert.equal(r.status, 201);
    const inc = await one('SELECT * FROM incident_reports WHERE id = ?', [r.body.id]);
    assert.equal(inc.category, 'DAMAGED');
    assert.equal(inc.package_id, pkg.id);
    assert.equal((await pkgByTn(tn)).status_code, 'STORED');
    assert.equal((await A.warehouse.post('/api/warehouse/exceptions').send({ tracking_number: tn, category: 'LOST' })).status, 400);
  });

  test('warehouse lists: occupancy figures match the database', async () => {
    const { warehouses } = (await A.warehouse.get('/api/warehouse/warehouses')).body;
    const kth = warehouses.find((w) => w.id === C.wh.KTH);
    const occ = await one('SELECT COUNT(*) n FROM packages p JOIN storage_locations l ON l.id = p.storage_location_id WHERE l.warehouse_id = ?', [C.wh.KTH]);
    assert.equal(kth.occupied, occ.n);
    const cap = await one('SELECT SUM(capacity) n FROM storage_locations WHERE warehouse_id = ? AND is_active = 1', [C.wh.KTH]);
    assert.equal(kth.capacity, Number(cap.n));
    assert.ok(kth.capacity >= 31, 'seeded with 32 bins (one deactivated by an earlier test)');
  });
});
