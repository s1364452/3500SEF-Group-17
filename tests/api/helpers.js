// Shared test helpers. Tests run against the real MySQL test database (DB_NAME_TEST),
// which is wiped and re-seeded before each test file.
import request from 'supertest';
import { createApp } from '../../app.js';
import { reset } from '../../database/reset.js';
import { query, one, closePool } from '../../config/db.js';
import { config } from '../../config/config.js';

if (!config.isTest || !config.db.database.includes('test')) {
  throw new Error('Refusing to run tests: NODE_ENV must be "test" so the test database is used (npm test sets it).');
}

export const app = createApp();
export { query, one, closePool };
export const PASSWORD = config.demoPassword;

export const EMAIL = {
  customer: 'customer@lms.demo',
  customer2: 'gadgets@lms.demo',
  manager: 'manager@lms.demo',
  warehouse: 'warehouse@lms.demo',
  warehouseTY: 'warehouse.tsingyi@lms.demo',
  driver: 'driver@lms.demo',
  driver2: 'driver2@lms.demo',
  offDriver: 'driver4@lms.demo',
  finance: 'finance@lms.demo',
};

export async function resetDb() {
  await reset({ quiet: true });
}

/** Returns a supertest agent with a logged-in session cookie. */
export async function login(who) {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/login').send({ email: EMAIL[who] || who, password: PASSWORD });
  if (res.status !== 200) throw new Error(`login ${who} failed: ${res.status} ${JSON.stringify(res.body)}`);
  agent.user = res.body.user;
  return agent;
}

export const anon = () => request(app);

export async function ids() {
  const zones = Object.fromEntries((await query('SELECT id, code FROM delivery_zones')).map((z) => [z.code, z.id]));
  const wh = Object.fromEntries((await query('SELECT id, code FROM warehouses')).map((w) => [w.code, w.id]));
  const drivers = Object.fromEntries((await query('SELECT d.id, u.email FROM drivers d JOIN users u ON u.id = d.user_id')).map((d) => [d.email, d.id]));
  return { zones, wh, drivers };
}

export function orderBody(zones, overrides = {}) {
  return {
    sender_name: 'Test Sender',
    sender_phone: '9123 4567',
    pickup_address: '1 Test Street, Mong Kok',
    pickup_zone_id: zones.KLN,
    recipient_name: 'Test Recipient',
    recipient_phone: '9876 5432',
    delivery_address: '2 Example Road, Central',
    delivery_zone_id: zones.HKI,
    service_level: 'standard',
    packages: [{ description: 'Books', weight_kg: 2.5, length_cm: 30, width_cm: 20, height_cm: 10 }],
    ...overrides,
  };
}

export async function createOrder(agent, zones, overrides) {
  const res = await agent.post('/api/orders').send(orderBody(zones, overrides));
  if (res.status !== 201) throw new Error(`create order failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.order;
}

export async function freeLocation(whId) {
  return (await one(
    `SELECT l.id FROM storage_locations l WHERE l.warehouse_id = ? AND l.is_active = 1
       AND (SELECT COUNT(*) FROM packages p WHERE p.storage_location_id = l.id) < l.capacity ORDER BY l.id LIMIT 1`, [whId])).id;
}

export const pkgByTn = (tn) => one('SELECT * FROM packages WHERE tracking_number = ?', [tn]);

/** Creates an order and processes it until it is stored at the given warehouse. */
export async function storedPackage(agents, ctx, whCode = 'KTH', overrides) {
  const order = await createOrder(agents.customer, ctx.zones, overrides);
  const tn = order.packages[0].tracking_number;
  const wh = ctx.wh[whCode];
  let r = await agents.warehouse.post('/api/warehouse/receive').send({ tracking_number: tn, warehouse_id: wh });
  if (r.status !== 200) throw new Error(`receive failed ${JSON.stringify(r.body)}`);
  r = await agents.warehouse.post('/api/warehouse/store').send({ tracking_number: tn, storage_location_id: await freeLocation(wh) });
  if (r.status !== 200) throw new Error(`store failed ${JSON.stringify(r.body)}`);
  const pkg = await pkgByTn(tn);
  return { order, tn, pkg };
}

/** Assigns a stored package to a driver and drives it to OUT_FOR_DELIVERY. Returns the delivery id. */
export async function toDoor(agents, ctx, pkg, driverAgent = agents.driver, driverEmail = EMAIL.driver) {
  const a = await agents.manager.post('/api/deliveries/assign').send({ package_ids: [pkg.id], driver_id: ctx.drivers[driverEmail] });
  if (a.status !== 201) throw new Error(`assign failed ${JSON.stringify(a.body)}`);
  const id = a.body.deliveries[0].id;
  for (const [path, body] of [[`/api/deliveries/${id}/pickup`], [`/api/deliveries/${id}/status`, { status: 'IN_TRANSIT' }], [`/api/deliveries/${id}/status`, { status: 'OUT_FOR_DELIVERY' }]]) {
    const r = await driverAgent.post(path).send(body || {});
    if (r.status !== 200) throw new Error(`${path} failed ${JSON.stringify(r.body)}`);
  }
  return id;
}

export const SIGNATURE = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

export async function standardAgents() {
  const [customer, customer2, manager, warehouse, warehouseTY, driver, driver2, finance] = await Promise.all(
    ['customer', 'customer2', 'manager', 'warehouse', 'warehouseTY', 'driver', 'driver2', 'finance'].map(login));
  return { customer, customer2, manager, warehouse, warehouseTY, driver, driver2, finance };
}
