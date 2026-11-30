// Demo data seeder.
// 1. Inserts reference master data (warehouses, storage bins, users, drivers, customers).
// 2. Plays realistic scenarios through the REAL REST API (in-process), with a simulated
//    clock so tracking histories, bills and movements are spread over the last two weeks.
//    Because everything goes through the same business logic as the live app, the seeded
//    data is always internally consistent.
import { fileURLToPath } from 'node:url';
import bcrypt from 'bcryptjs';
import { createApp } from '../app.js';
import { config } from '../config/config.js';
import { tx, query, setClock, closePool } from '../config/db.js';

export const DEMO_ACCOUNTS = [
  // email, name, role, phone, extra
  { email: 'customer@lms.demo', name: 'Emily Tsang', role: 'customer', phone: '9123 4567', company: null, address: 'Flat 12B, Tower 3, Grand Garden, 18 Argyle Street, Mong Kok', zone: 'KLN' },
  { email: 'harbourbites@lms.demo', name: 'Jason Lam', role: 'customer', phone: '9234 5678', company: 'Harbour Bites Bakery Ltd', address: 'Shop 5, G/F, 22 Hollywood Road, Central', zone: 'HKI' },
  { email: 'gadgets@lms.demo', name: 'Ivy Ho', role: 'customer', phone: '9345 6789', company: 'Kowloon Gadget Store', address: 'Unit 1203, Sino Centre, 582 Nathan Road, Mong Kok', zone: 'KLN' },
  { email: 'surfco@lms.demo', name: 'Tommy Fung', role: 'customer', phone: '9456 7890', company: 'Sai Kung Surf Co.', address: '8 See Cheung Street, Sai Kung', zone: 'NT' },
  { email: 'manager@lms.demo', name: 'Grace Leung', role: 'manager', phone: '2345 1001' },
  { email: 'warehouse@lms.demo', name: 'Ken Wong', role: 'warehouse', phone: '2345 2001', warehouse: 'KTH' },
  { email: 'warehouse.tsingyi@lms.demo', name: 'Mandy Lau', role: 'warehouse', phone: '2345 2002', warehouse: 'TYD' },
  { email: 'warehouse.chaiwan@lms.demo', name: 'Patrick Cheung', role: 'warehouse', phone: '2345 2003', warehouse: 'CWD' },
  { email: 'driver@lms.demo', name: 'Chan Tai Man', role: 'driver', phone: '6123 0001', driver: { license: 'HKDL-482913', plate: 'LM 3821', type: 'van', base: 'KTH' } },
  { email: 'driver2@lms.demo', name: 'Lee Siu Ming', role: 'driver', phone: '6123 0002', driver: { license: 'HKDL-559021', plate: 'MC 7714', type: 'motorcycle', base: 'CWD' } },
  { email: 'driver3@lms.demo', name: 'Wong Ka Ho', role: 'driver', phone: '6123 0003', driver: { license: 'HKDL-610387', plate: 'TK 2290', type: 'light_truck', base: 'TYD' } },
  { email: 'driver4@lms.demo', name: 'Ng Wing Sze', role: 'driver', phone: '6123 0004', driver: { license: 'HKDL-701264', plate: 'LM 5530', type: 'van', base: 'KTH', off: true } },
  { email: 'finance@lms.demo', name: 'Fiona Yip', role: 'finance', phone: '2345 3001' },
];

const WAREHOUSES = [
  { code: 'KTH', name: 'Kwun Tong Central Hub', address: '12/F, Logistics Tower, 88 Hoi Bun Road, Kwun Tong', district: 'Kwun Tong', zone: 'KLN', phone: '2345 8800' },
  { code: 'TYD', name: 'Tsing Yi Distribution Centre', address: '3 Tsing Yi Road, Tsing Yi, New Territories', district: 'Tsing Yi', zone: 'NT', phone: '2345 8811' },
  { code: 'CWD', name: 'Chai Wan Island Depot', address: '15 Sun Yip Street, Chai Wan', district: 'Chai Wan', zone: 'HKI', phone: '2345 8822' },
];

async function insertMasterData() {
  const hash = await bcrypt.hash(config.demoPassword, 10);
  return tx(async (c) => {
    const [zones] = await c.query('SELECT id, code FROM delivery_zones');
    const zone = Object.fromEntries(zones.map((z) => [z.code, z.id]));
    const wh = {};
    for (const w of WAREHOUSES) {
      const [r] = await c.query('INSERT INTO warehouses (code, name, address, district, zone_id, phone) VALUES (?,?,?,?,?,?)',
        [w.code, w.name, w.address, w.district, zone[w.zone], w.phone]);
      wh[w.code] = r.insertId;
      // Storage places: aisles A–D, 8 bins each. Each bin holds one package (class diagram: storage place 0..1 package).
      for (const aisle of ['A', 'B', 'C', 'D']) {
        for (let i = 1; i <= 8; i++) {
          await c.query('INSERT INTO storage_locations (warehouse_id, code, zone_label, capacity) VALUES (?,?,?,1)',
            [r.insertId, `${aisle}-${String(i).padStart(2, '0')}`, `Aisle ${aisle}`]);
        }
      }
    }
    const ids = {};
    for (const a of DEMO_ACCOUNTS) {
      const [u] = await c.query(
        'INSERT INTO users (email, password_hash, full_name, phone, role, warehouse_id) VALUES (?,?,?,?,?,?)',
        [a.email, hash, a.name, a.phone, a.role, a.warehouse ? wh[a.warehouse] : null]);
      ids[a.email] = { user: u.insertId };
      if (a.role === 'customer') {
        const [cu] = await c.query('INSERT INTO customers (user_id, company_name, default_address, default_zone_id) VALUES (?,?,?,?)',
          [u.insertId, a.company, a.address, zone[a.zone]]);
        ids[a.email].customer = cu.insertId;
      }
      if (a.role === 'driver') {
        const d = a.driver;
        const [dr] = await c.query(
          'INSERT INTO drivers (user_id, license_number, vehicle_plate, vehicle_type, availability, base_warehouse_id) VALUES (?,?,?,?,?,?)',
          [u.insertId, d.license, d.plate, d.type, d.off ? 'off_duty' : 'available', wh[d.base]]);
        ids[a.email].driver = dr.insertId;
      }
    }
    return { zone, wh, ids };
  });
}

/** Minimal API client that keeps one session cookie per account. */
class Client {
  constructor(base, email) { this.base = base; this.email = email; this.cookie = null; }
  async login() {
    const res = await fetch(`${this.base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: this.email, password: config.demoPassword }),
    });
    if (!res.ok) throw new Error(`Seed login failed for ${this.email}: ${res.status}`);
    this.cookie = res.headers.get('set-cookie').split(';')[0];
    return this;
  }
  async call(method, path, body) {
    const res = await fetch(`${this.base}/api${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', Cookie: this.cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Seed step failed: ${method} ${path} as ${this.email} -> ${res.status} ${JSON.stringify(data)}`);
    return data;
  }
  post(p, b) { return this.call('POST', p, b || {}); }
  get(p) { return this.call('GET', p); }
}

// A tiny 1x1 PNG used as the "signature" for seeded proofs of delivery.
const SIG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

export async function seed({ quiet = false } = {}) {
  const log = (...a) => { if (!quiet) console.log(...a); };
  const existing = await query('SELECT COUNT(*) AS n FROM users');
  if (existing[0].n > 0) throw new Error('Database already contains data. Use "npm run db:reset" to wipe and re-seed.');

  const { zone, wh, ids } = await insertMasterData();
  log(`  master data: ${WAREHOUSES.length} warehouses, ${WAREHOUSES.length * 32} storage places, ${DEMO_ACCOUNTS.length} accounts`);

  const server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  // Simulated clock starting 13 days ago at 09:00 HKT (01:00 UTC)
  const start = new Date();
  start.setUTCDate(start.getUTCDate() - 13);
  start.setUTCHours(1, 0, 0, 0);
  // The last scripted event is ~11:30 HKT on day 13; if that is still in the future, shift everything back a day.
  if (start.getTime() + 13 * 86_400_000 + 3.5 * 3_600_000 > Date.now() - 5 * 60_000) start.setUTCDate(start.getUTCDate() - 1);
  let t = start.getTime();
  const at = (dayOffset, hour, minute = 0) => {
    // HKT hour -> UTC
    const d = new Date(start.getTime());
    d.setUTCDate(d.getUTCDate() + dayOffset);
    d.setUTCHours(hour - 8, minute, 0, 0);
    t = Math.max(t + 60_000, d.getTime());
    setClock(new Date(t));
  };
  const tick = (min = 7) => { t += min * 60_000; setClock(new Date(t)); };

  try {
    at(0, 9);
    const c = {};
    for (const a of DEMO_ACCOUNTS) if (!a.driver?.off) c[a.email] = await new Client(base, a.email).login();
    const emily = c['customer@lms.demo'];
    const bakery = c['harbourbites@lms.demo'];
    const gadgets = c['gadgets@lms.demo'];
    const surf = c['surfco@lms.demo'];
    const mgr = c['manager@lms.demo'];
    const whKT = c['warehouse@lms.demo'];
    const whTY = c['warehouse.tsingyi@lms.demo'];
    const whCW = c['warehouse.chaiwan@lms.demo'];
    const drv = { kt: c['driver@lms.demo'], cw: c['driver2@lms.demo'], ty: c['driver3@lms.demo'] };
    const drvId = { kt: ids['driver@lms.demo'].driver, cw: ids['driver2@lms.demo'].driver, ty: ids['driver3@lms.demo'].driver };
    const whClient = { KTH: whKT, TYD: whTY, CWD: whCW };

    const locs = {};
    for (const code of Object.keys(wh)) {
      locs[code] = (await whKT.get(`/warehouse/warehouses/${wh[code]}/locations`)).locations.map((l) => l.id);
    }
    const nextLoc = (code) => locs[code].shift();

    // ---- helpers that drive the real API ----
    const order = async (client, o) => (await client.post('/orders', {
      service_level: 'standard', ...o,
      pickup_zone_id: zone[o.pickup_zone], delivery_zone_id: zone[o.delivery_zone],
    })).order;
    const receive = async (whCode, tn, store = true) => {
      const body = { tracking_number: tn, warehouse_id: wh[whCode] };
      await whClient[whCode].post('/warehouse/receive', body);
      if (store) { tick(4); await whClient[whCode].post('/warehouse/store', { tracking_number: tn, storage_location_id: nextLoc(whCode) }); }
    };
    const pkgId = async (tn) => (await query('SELECT id FROM packages WHERE tracking_number = ?', [tn]))[0].id;
    const assign = async (tns, driverKey, date) => (await mgr.post('/deliveries/assign', {
      package_ids: await Promise.all(tns.map(pkgId)), driver_id: drvId[driverKey], scheduled_date: date,
    })).deliveries;
    const day = (offset) => { const d = new Date(start); d.setUTCDate(d.getUTCDate() + offset); return d.toISOString().slice(0, 10); };
    const runToDoor = async (driverKey, deliveryId, transit = true) => {
      await drv[driverKey].post(`/deliveries/${deliveryId}/pickup`); tick(25);
      if (transit) { await drv[driverKey].post(`/deliveries/${deliveryId}/status`, { status: 'IN_TRANSIT' }); tick(40); }
      await drv[driverKey].post(`/deliveries/${deliveryId}/status`, { status: 'OUT_FOR_DELIVERY' }); tick(35);
    };
    const deliver = async (driverKey, deliveryId, name) => {
      await runToDoor(driverKey, deliveryId);
      await drv[driverKey].post(`/deliveries/${deliveryId}/deliver`, { received_by_name: name, signature_data: SIG });
    };

    const P = (description, weight_kg, l, w, h, extra = {}) => ({ description, weight_kg, length_cm: l, width_cm: w, height_cm: h, ...extra });
    const emilyBase = { sender_name: 'Emily Tsang', sender_phone: '9123 4567', pickup_address: 'Flat 12B, Tower 3, Grand Garden, 18 Argyle Street, Mong Kok', pickup_zone: 'KLN' };
    const bakeryBase = { sender_name: 'Harbour Bites Bakery Ltd', sender_phone: '9234 5678', pickup_address: 'Shop 5, G/F, 22 Hollywood Road, Central', pickup_zone: 'HKI' };
    const gadgetBase = { sender_name: 'Kowloon Gadget Store', sender_phone: '9345 6789', pickup_address: 'Unit 1203, Sino Centre, 582 Nathan Road, Mong Kok', pickup_zone: 'KLN' };
    const surfBase = { sender_name: 'Sai Kung Surf Co.', sender_phone: '9456 7890', pickup_address: '8 See Cheung Street, Sai Kung', pickup_zone: 'NT' };

    // ============ Day 0–2: completed deliveries ============
    at(0, 9, 30);
    const o1 = await order(gadgets, { ...gadgetBase, recipient_name: 'Michael Chow', recipient_phone: '9876 1122', delivery_address: 'Room 1805, 9 Queen\'s Road Central, Central', delivery_zone: 'HKI', packages: [P('Wireless earbuds x 20', 2.4, 30, 20, 15, { declared_value: 3200 })] });
    tick(5);
    const o2 = await order(bakery, { ...bakeryBase, recipient_name: 'Sophia Wong', recipient_phone: '6234 8899', delivery_address: 'Flat 6A, 33 Tai Hang Road, Tai Hang', delivery_zone: 'HKI', packages: [P('Celebration cake (chilled)', 3.0, 35, 35, 25, { is_fragile: true })] });
    tick(8);
    const o3 = await order(surf, { ...surfBase, recipient_name: 'Daniel Ip', recipient_phone: '9345 1200', delivery_address: 'House 12, Pak Kong Village, Sai Kung', delivery_zone: 'NT', packages: [P('Wetsuit (size M)', 1.6, 40, 30, 10), P('Surf wax & leash set', 0.8, 25, 15, 8)] });
    at(0, 14);
    await receive('KTH', o1.packages[0].tracking_number);
    await receive('CWD', o2.packages[0].tracking_number);
    await receive('TYD', o3.packages[0].tracking_number);
    await receive('TYD', o3.packages[1].tracking_number);
    at(1, 8, 30);
    // Earbuds start at Kwun Tong but go to the Island: transfer to Chai Wan first (sequence diagram)
    const tr1 = (await whKT.post('/warehouse/transfers', { tracking_number: o1.packages[0].tracking_number, to_warehouse_id: wh.CWD, reason: 'Route via Island depot' })).transfer;
    tick(20); await mgr.post(`/warehouse/transfers/${tr1.id}/assign-driver`, { driver_id: drvId.cw });
    tick(30); await drv.cw.post(`/warehouse/transfers/${tr1.id}/dispatch`);
    at(1, 11, 15); await whCW.post(`/warehouse/transfers/${tr1.id}/receive`, { storage_location_id: nextLoc('CWD') });
    at(1, 13);
    const [d2] = await assign([o2.packages[0].tracking_number], 'cw', day(1));
    const [d3a, d3b] = await assign(o3.packages.map((p) => p.tracking_number), 'ty', day(1));
    at(1, 14); await deliver('cw', d2.id, 'Sophia Wong');
    at(1, 15); await deliver('ty', d3a.id, 'Daniel Ip'); tick(3); await deliver('ty', d3b.id, 'Daniel Ip');
    at(2, 9); const [d1] = await assign([o1.packages[0].tracking_number], 'cw', day(2));
    at(2, 10, 30); await deliver('cw', d1.id, 'Reception — Alice Ma');

    // ============ Day 3–5: Emily's history, a failed-then-redelivered parcel ============
    at(3, 10);
    const o4 = await order(emily, { ...emilyBase, recipient_name: 'Peter Tsang', recipient_phone: '9988 7766', delivery_address: 'Flat 3C, 45 Shing Mun Road, Tsuen Wan', delivery_zone: 'NT', packages: [P('Birthday gift box', 1.2, 30, 25, 12)] });
    at(3, 16); await receive('KTH', o4.packages[0].tracking_number);
    at(4, 9); const [d4] = await assign([o4.packages[0].tracking_number], 'kt', day(4));
    at(4, 11); await runToDoor('kt', d4.id);
    await drv.kt.post(`/deliveries/${d4.id}/fail`, { reason: 'Recipient not at home', notes: 'Left calling card at door' });
    at(5, 9); const [d4b] = await assign([o4.packages[0].tracking_number], 'kt', day(5));
    at(5, 14); await deliver('kt', d4b.id, 'Peter Tsang');
    tick(120); await emily.post(`/tracking/${o4.packages[0].tracking_number}/confirm-receipt`);

    at(5, 10);
    const o5 = await order(emily, { ...emilyBase, recipient_name: 'Karen Lo', recipient_phone: '6677 2233', delivery_address: 'Flat 22F, Block B, Laguna City, Lam Tin', delivery_zone: 'KLN', service_level: 'express', packages: [P('Documents folder', 0.4, 32, 24, 3)] });
    at(5, 13); await receive('KTH', o5.packages[0].tracking_number);
    at(5, 15); const [d5] = await assign([o5.packages[0].tracking_number], 'kt', day(5));
    at(5, 16); await deliver('kt', d5.id, 'Karen Lo');

    // ============ Day 6–8: rejection -> return; return completed ============
    at(6, 10);
    const o6 = await order(gadgets, { ...gadgetBase, recipient_name: 'Brian Kwok', recipient_phone: '9012 3344', delivery_address: 'Flat 8D, 12 Shan Tong Road, Tai Po', delivery_zone: 'NT', packages: [P('Bluetooth speaker', 2.1, 28, 18, 18, { declared_value: 899 })] });
    at(6, 15); await receive('TYD', o6.packages[0].tracking_number);
    at(7, 9); const [d6] = await assign([o6.packages[0].tracking_number], 'ty', day(7));
    at(7, 12); await runToDoor('ty', d6.id);
    await drv.ty.post(`/deliveries/${d6.id}/fail`, { reason: 'Recipient refused — item not ordered', rejected: true });
    at(8, 10); await whTY.post('/warehouse/returns/complete', { tracking_number: o6.packages[0].tracking_number });

    at(7, 10);
    const o7 = await order(bakery, { ...bakeryBase, recipient_name: 'Chef Alan Yu', recipient_phone: '9123 0099', delivery_address: 'G/F, 7 Electric Road, Tin Hau', delivery_zone: 'HKI', packages: [P('Sourdough starter kit', 1.5, 25, 25, 20, { is_fragile: true })] });
    at(7, 14); await receive('CWD', o7.packages[0].tracking_number);
    at(8, 9); const [d7] = await assign([o7.packages[0].tracking_number], 'cw', day(8));
    at(8, 11); await deliver('cw', d7.id, 'Alan Yu');

    // ============ Day 9–11: exceptions waiting for the manager ============
    at(9, 10);
    const o8 = await order(surf, { ...surfBase, recipient_name: 'Olivia Cheng', recipient_phone: '6543 2109', delivery_address: 'Flat 2A, 1 Tung Chung Waterfront Road, Tung Chung', delivery_zone: 'ISL', packages: [P('Stand-up paddle (deflated)', 9.5, 90, 40, 30)] });
    at(9, 14); await receive('TYD', o8.packages[0].tracking_number);
    at(10, 9); const [d8] = await assign([o8.packages[0].tracking_number], 'ty', day(10));
    at(10, 13); await runToDoor('ty', d8.id);
    await drv.ty.post(`/deliveries/${d8.id}/fail`, { reason: 'Building access denied — no management office response' });

    at(10, 11);
    const o9 = await order(gadgets, { ...gadgetBase, recipient_name: 'Rachel Mak', recipient_phone: '9321 6543', delivery_address: 'Flat 15C, 3 Kwai Chung Road, Kwai Chung', delivery_zone: 'NT', packages: [P('Smart watch', 0.6, 15, 12, 10, { declared_value: 2499 })] });
    at(10, 15); await receive('TYD', o9.packages[0].tracking_number);
    at(11, 9); const [d9] = await assign([o9.packages[0].tracking_number], 'ty', day(11));
    at(11, 12); await runToDoor('ty', d9.id);
    await drv.ty.post(`/deliveries/${d9.id}/fail`, { reason: 'Recipient rejected — packaging damaged', rejected: true });

    // ============ Day 11–13: work in progress for the live demo ============
    at(11, 10);
    const o10 = await order(bakery, { ...bakeryBase, recipient_name: 'Tsim Sha Tsui Café', recipient_phone: '2366 1188', delivery_address: 'Shop 3, 20 Ashley Road, Tsim Sha Tsui', delivery_zone: 'KLN', packages: [P('Pastry boxes (chilled) — box 1', 4.0, 40, 30, 20, { is_fragile: true }), P('Pastry boxes (chilled) — box 2', 4.0, 40, 30, 20, { is_fragile: true }), P('Bread loaves', 3.5, 45, 30, 20)] });
    at(11, 15);
    for (const p of o10.packages) { await receive('KTH', p.tracking_number); tick(3); }
    await bakery.get('/notifications');

    at(12, 9);
    const o11 = await order(emily, { ...emilyBase, recipient_name: 'Grandma Tsang', recipient_phone: '2711 4455', delivery_address: 'Flat 9E, Wah Fu Estate, Pok Fu Lam', delivery_zone: 'HKI', packages: [P('Winter blanket', 2.8, 50, 40, 15)] });
    at(12, 11);
    const o12 = await order(gadgets, { ...gadgetBase, recipient_name: 'Vincent Lee', recipient_phone: '9456 0011', delivery_address: 'Flat 30B, 8 Yuk Yat Street, To Kwa Wan', delivery_zone: 'KLN', packages: [P('Gaming keyboard', 1.4, 48, 18, 6, { declared_value: 1299 })] });
    const o13 = await order(gadgets, { ...gadgetBase, recipient_name: 'Cindy Au', recipient_phone: '6012 7788', delivery_address: 'Flat 4D, 168 Hip Wo Street, Kwun Tong', delivery_zone: 'KLN', service_level: 'express', packages: [P('Phone case set', 0.3, 20, 12, 4)] });
    at(12, 14);
    await receive('KTH', o11.packages[0].tracking_number);
    await receive('KTH', o12.packages[0].tracking_number);
    await receive('KTH', o13.packages[0].tracking_number);
    // Transfer requested (Island parcel waiting at Kwun Tong) — awaiting a driver
    tick(10);
    await whKT.post('/warehouse/transfers', { tracking_number: o11.packages[0].tracking_number, to_warehouse_id: wh.CWD, reason: 'Island delivery — move to Chai Wan depot' });

    at(13, 8, 30);
    // Driver Chan Tai Man has a mixed task list today
    const [d12] = await assign([o12.packages[0].tracking_number], 'kt', day(13));
    const [d13] = await assign([o13.packages[0].tracking_number], 'kt', day(13));
    await assign([o10.packages[0].tracking_number], 'kt', day(13));
    at(13, 9, 15);
    await drv.kt.post(`/deliveries/${d13.id}/pickup`); tick(30);
    await drv.kt.post(`/deliveries/${d13.id}/status`, { status: 'OUT_FOR_DELIVERY' });
    tick(10); await drv.kt.post(`/deliveries/${d12.id}/pickup`);

    // A transfer currently on the road (Tsing Yi -> Kwun Tong)
    at(13, 9, 30);
    const o14 = await order(surf, { ...surfBase, recipient_name: 'Kelvin Shum', recipient_phone: '9787 5656', delivery_address: 'Flat 11A, 2 Hong Ning Road, Kwun Tong', delivery_zone: 'KLN', packages: [P('Skateboard deck', 2.2, 82, 22, 12)] });
    tick(30); await receive('TYD', o14.packages[0].tracking_number);
    tick(20);
    const tr2 = (await whTY.post('/warehouse/transfers', { tracking_number: o14.packages[0].tracking_number, to_warehouse_id: wh.KTH, driver_id: drvId.ty, reason: 'Deliver from Kowloon hub' })).transfer;
    tick(25); await drv.ty.post(`/warehouse/transfers/${tr2.id}/dispatch`);

    // Received but not yet shelved; and fresh orders awaiting drop-off
    at(13, 10);
    const o15 = await order(surf, { ...surfBase, recipient_name: 'Hannah Yeung', recipient_phone: '6890 1234', delivery_address: 'Flat 7B, 5 Po Tai Street, Ma On Shan', delivery_zone: 'NT', packages: [P('Beach towels x 4', 1.9, 40, 30, 15)] });
    tick(40); await whTY.post('/warehouse/receive', { tracking_number: o15.packages[0].tracking_number, warehouse_id: wh.TYD });
    at(13, 10, 30);
    await order(bakery, { ...bakeryBase, recipient_name: 'Wan Chai Office Pantry', recipient_phone: '2511 7788', delivery_address: '18/F, 100 Gloucester Road, Wan Chai', delivery_zone: 'HKI', packages: [P('Cookie gift tins x 12', 5.5, 45, 35, 25)] });
    tick(15);
    await order(emily, { ...emilyBase, recipient_name: 'Jacky Tsang', recipient_phone: '6122 3344', delivery_address: 'Room 502, Hall 3, 1 University Road, Kowloon Tong', delivery_zone: 'KLN', packages: [P('Textbooks', 3.6, 35, 28, 20)] });
    tick(10);
    const cancelled = await order(gadgets, { ...gadgetBase, recipient_name: 'Test Customer', recipient_phone: '9000 0000', delivery_address: 'Flat 1A, 1 Nathan Road, Tsim Sha Tsui', delivery_zone: 'KLN', packages: [P('USB-C cables x 50', 2.0, 30, 20, 10)] });
    tick(5); await gadgets.post(`/orders/${cancelled.id}/cancel`);

    // Extra inventory waiting at the Tsing Yi and Chai Wan warehouses (ready for assignment)
    at(13, 10, 40);
    const stock = [
      ['TYD', surf, surfBase, 'Mei Foo Fitness Club', '2745 0011', 'G/F, 9 Broadway, Mei Foo', 'KLN', 'Yoga mats x 6', 4.2],
      ['TYD', surf, surfBase, 'Leo Chan', '9611 2233', 'Flat 6C, 20 Yuen Wo Road, Sha Tin', 'NT', 'Snorkel set', 1.1],
      ['TYD', gadgets, gadgetBase, 'Tuen Mun Tech Repair', '2451 8899', 'Shop 12, 3 Tuen Shing Street, Tuen Mun', 'NT', 'Replacement screens x 10', 3.3],
      ['CWD', bakery, bakeryBase, 'Stanley Market Café', '2813 4455', '78 Stanley Main Street, Stanley', 'HKI', 'Croissant trays (chilled)', 3.8],
      ['CWD', gadgets, gadgetBase, 'Amy Leung', '6222 8899', 'Flat 21B, 1 Tai Koo Shing Road, Quarry Bay', 'HKI', 'Tablet stand', 0.9],
      ['CWD', bakery, bakeryBase, 'Aberdeen Fish Market Canteen', '2552 7766', '102 Shek Pai Wan Road, Aberdeen', 'HKI', 'Bread rolls x 80', 5.0],
    ];
    for (const [whCode, client, baseInfo, name, phone, addr, z, desc, kg] of stock) {
      const o = await order(client, { ...baseInfo, recipient_name: name, recipient_phone: phone, delivery_address: addr, delivery_zone: z, packages: [P(desc, kg, 40, 30, 20)] });
      tick(6); await receive(whCode, o.packages[0].tracking_number); tick(4);
    }

    // ============ Finance, incidents & tasks ============
    at(13, 11);
    const fin = c['finance@lms.demo'];
    const bills = (await fin.get('/billing/bills')).bills;
    for (const b of bills.slice(-4)) await fin.post(`/billing/bills/${b.id}/status`, { status: 'PAID' });
    await fin.post(`/billing/orders/${o10.id}/generate`); // corporate account billed in advance

    await drv.cw.post('/incidents', { category: 'ACCIDENT', severity: 'LOW', description: 'Minor scrape with a taxi while parking on Electric Road. No injuries, parcel undamaged. Photos taken.', delivery_id: d7.id });
    tick(5);
    const [inc] = (await mgr.get('/incidents')).incidents;
    await mgr.post(`/incidents/${inc.id}/resolve`, { resolution: 'Insurance claim filed; vehicle inspected and cleared.' });
    await whKT.post('/warehouse/exceptions', { tracking_number: o10.packages[2].tracking_number, category: 'DAMAGED', severity: 'MEDIUM', description: 'Outer carton dented on one corner during unloading; contents checked and intact.' });

    const staff = Object.fromEntries((await query("SELECT email, id FROM users WHERE role <> 'customer'")).map((u) => [u.email, u.id]));
    const tasks = [
      { title: 'Re-label Aisle C bins at Kwun Tong', assignee_id: staff['warehouse@lms.demo'], priority: 'NORMAL', due_date: day(14) },
      { title: 'Arrange transfer driver for Pok Fu Lam parcel', assignee_id: staff['manager@lms.demo'], priority: 'HIGH', due_date: day(13) },
      { title: 'Weekly vehicle safety check — MC 7714', assignee_id: staff['driver2@lms.demo'], priority: 'NORMAL', due_date: day(15) },
      { title: 'Follow up overdue corporate invoices', assignee_id: staff['finance@lms.demo'], priority: 'LOW', due_date: day(16) },
      { title: 'Cycle count — Tsing Yi Aisle A', assignee_id: staff['warehouse.tsingyi@lms.demo'], priority: 'NORMAL', due_date: day(12) },
    ];
    for (const task of tasks) await mgr.post('/tasks', task);
    const all = (await mgr.get('/tasks')).tasks;
    await mgr.call('PUT', `/tasks/${all.find((x) => x.title.startsWith('Cycle count')).id}`, { status: 'DONE' });
    await mgr.call('PUT', `/tasks/${all.find((x) => x.title.startsWith('Re-label')).id}`, { status: 'IN_PROGRESS' });

    // Older notifications are marked read so the demo starts with a clean bell.
    setClock(null);
    await query('UPDATE notifications SET is_read = 1 WHERE created_at < DATE_SUB(UTC_TIMESTAMP(), INTERVAL 1 DAY)');
    await query('DELETE FROM audit_logs');
    await query('DELETE FROM sessions');
    const counts = (await query(`SELECT (SELECT COUNT(*) FROM orders) o, (SELECT COUNT(*) FROM packages) p,
      (SELECT COUNT(*) FROM tracking_events) e, (SELECT COUNT(*) FROM bills) b, (SELECT COUNT(*) FROM deliveries) d,
      (SELECT COUNT(*) FROM warehouse_transfers) t`))[0];
    log(`  scenarios: ${counts.o} orders, ${counts.p} packages, ${counts.e} tracking events, ${counts.d} deliveries, ${counts.t} transfers, ${counts.b} invoices`);
  } finally {
    setClock(null);
    await new Promise((r) => server.close(r));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  seed()
    .then(() => { console.log('Seed complete.'); return closePool(); })
    .catch(async (err) => { console.error('Seed failed:', err.message); await closePool(); process.exit(1); });
}
