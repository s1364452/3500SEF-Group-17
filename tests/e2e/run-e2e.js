// End-to-end browser test of the required demonstration workflow.
// Uses the TEST database (wiped + re-seeded), starts the app on a free port and drives
// the real UI with Playwright, one isolated browser context (= separate session) per role.
//
//   npm run test:e2e            (HEADED=1 npm run test:e2e to watch it)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';
const { reset } = await import('../../database/reset.js');
const { createApp } = await import('../../app.js');
const { one, closePool } = await import('../../config/db.js');
const { chromium } = await import('playwright');

const OUT = path.resolve('test-results/e2e');
fs.mkdirSync(OUT, { recursive: true });
const PW = 'Demo@1234';
let step = 0;
const results = [];
const log = (msg) => { step++; console.log(`  ✔ ${String(step).padStart(2, '0')}. ${msg}`); results.push(msg); };

async function launch() {
  const opts = { headless: !process.env.HEADED };
  try { return await chromium.launch(opts); } catch (err) {
    // Fall back to any Chromium already cached by another Playwright version
    const cache = path.join(os.homedir(), 'Library/Caches/ms-playwright');
    const dirs = fs.existsSync(cache) ? fs.readdirSync(cache).filter((d) => d.startsWith('chromium_headless_shell-')).sort().reverse() : [];
    for (const d of dirs) {
      const exe = path.join(cache, d, 'chrome-headless-shell-mac-arm64/chrome-headless-shell');
      if (fs.existsSync(exe)) { console.log(`  (using cached browser ${d})`); return chromium.launch({ ...opts, executablePath: exe }); }
    }
    throw new Error(`${err.message.split('\n')[0]}\nRun: npx playwright install chromium`);
  }
}

console.log('Resetting test database ...');
await reset({ quiet: true });
const server = createApp().listen(0);
await new Promise((r) => server.once('listening', r));
const BASE = `http://127.0.0.1:${server.address().port}`;
console.log(`App on ${BASE}\n`);

const browser = await launch();
const errors = [];

async function session(email, name) {
  const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${name}: ${e.message}`));
  await page.goto(`${BASE}/#/login`);
  await page.fill('input[name=email]', email);
  await page.fill('input[name=password]', PW);
  await page.click('#login-form button[type=submit]');
  await page.waitForSelector('.topbar');
  return page;
}
const shot = (page, name) => page.screenshot({ path: path.join(OUT, `${String(step).padStart(2, '0')}-${name}.png`), fullPage: false });
const toast = async (page, re) => { await page.waitForSelector(`.toast:has-text("${re}")`, { timeout: 8000 }); };
const pkg = (tn) => one('SELECT * FROM packages WHERE tracking_number = ?', [tn]);

try {
  // ---------- 1–3 Customer creates an order ----------
  const customer = await session('customer@lms.demo', 'customer');
  log('Customer logged in');
  await customer.goto(`${BASE}/#/orders/new`);
  await customer.waitForSelector('#order-form');
  await customer.fill('[name=recipient_name]', 'Demo Recipient');
  await customer.fill('[name=recipient_phone]', '9876 1234');
  await customer.fill('[name=delivery_address]', 'Flat 8A, 10 Demo Road, Tsim Sha Tsui');
  await customer.selectOption('[name=delivery_zone_id]', { label: 'Kowloon' });
  await customer.fill('[name="packages.0.description"]', 'Presentation demo parcel');
  await customer.fill('[name="packages.0.weight_kg"]', '2.4');
  await customer.fill('[name="packages.0.length_cm"]', '30');
  await customer.fill('[name="packages.0.width_cm"]', '25');
  await customer.fill('[name="packages.0.height_cm"]', '15');
  await customer.waitForSelector('#quote .invoice-total');
  // submitting with a missing field is blocked with a field error
  await customer.fill('[name=recipient_name]', '');
  await customer.click('#order-form button[type=submit]');
  await customer.waitForSelector('.field.invalid [name=recipient_name]');
  await customer.fill('[name=recipient_name]', 'Demo Recipient');
  await customer.click('#order-form button[type=submit]');
  await customer.waitForSelector('.modal:has-text("Order created")');
  const orderNo = (await customer.textContent('.modal dd strong')).trim();
  const tn = (await customer.textContent('.modal a[href^="#/track/"]')).trim();
  assert.match(orderNo, /^ORD-/);
  assert.match(tn, /^HK\d{9}LM$/);
  await shot(customer, 'order-created');
  const dbOrder = await one('SELECT * FROM orders WHERE order_number = ?', [orderNo]);
  assert.ok(dbOrder, 'order saved in MySQL');
  assert.equal((await pkg(tn)).status_code, 'ORDER_CREATED');
  log(`Order ${orderNo} with tracking ${tn} created and saved in MySQL (validation error shown for missing field)`);
  await customer.click('.modal [data-close]');

  // ---------- 4–5 Warehouse receives and stores ----------
  const warehouse = await session('warehouse@lms.demo', 'warehouse');
  await warehouse.goto(`${BASE}/#/warehouse`);
  await warehouse.fill('#scan-form input[name=tn]', tn);
  await warehouse.press('#scan-form input[name=tn]', 'Enter');
  await warehouse.waitForSelector('[data-form="checkin"]');
  const loc = await warehouse.$eval('[data-form="checkin"] select option:nth-child(2)', (o) => o.value);
  await warehouse.selectOption('[data-form="checkin"] select', loc);
  await warehouse.click('[data-form="checkin"] button');
  await toast(warehouse, 'checked in');
  await warehouse.waitForSelector('#scan-result .badge:has-text("Stored at Warehouse")');
  await shot(warehouse, 'warehouse-stored');
  let p = await pkg(tn);
  assert.equal(p.status_code, 'STORED');
  assert.equal(p.storage_location_id, Number(loc));
  log('Warehouse staff scanned the parcel, confirmed arrival and assigned a storage place');

  // ---------- 6–7 Manager assigns a driver ----------
  const manager = await session('manager@lms.demo', 'manager');
  await manager.goto(`${BASE}/#/manager/assign`);
  await manager.check(`input[name=pkg][value="${p.id}"]`);
  await manager.selectOption('#assign-form [name=driver_id]', { label: (await manager.$$eval('#assign-form [name=driver_id] option', (os) => os.map((o) => o.textContent))).find((t) => t.includes('Chan Tai Man')) });
  await manager.click('#assign-form button');
  await toast(manager, 'delivery task');
  await shot(manager, 'manager-assigned');
  assert.equal((await pkg(tn)).status_code, 'ASSIGNED');
  log('Manager assigned the parcel to driver Chan Tai Man');

  // ---------- 8–11 Driver picks up and delivers ----------
  const driver = await session('driver@lms.demo', 'driver');
  await driver.goto(`${BASE}/#/driver`);
  await driver.click(`.task-card:has-text("${tn}")`);
  await driver.waitForSelector('[data-do="pickup"]');
  await driver.click('[data-do="pickup"]');
  await driver.waitForSelector('[data-do="IN_TRANSIT"]');
  assert.equal((await pkg(tn)).status_code, 'PICKED_UP');
  log('Driver confirmed parcel pickup (warehouse check-out recorded)');
  await driver.click('[data-do="IN_TRANSIT"]');
  await driver.waitForSelector('[data-do="OUT_FOR_DELIVERY"]');
  await driver.click('[data-do="OUT_FOR_DELIVERY"]');
  await driver.waitForSelector('[data-do="deliver"]');
  assert.equal((await pkg(tn)).status_code, 'OUT_FOR_DELIVERY');
  log('Driver updated status: In Transit → Out for Delivery');
  await driver.click('[data-do="deliver"]');
  const pad = await driver.waitForSelector('.modal canvas.sig-pad');
  const box = await pad.boundingBox();
  await driver.mouse.move(box.x + 30, box.y + 120);
  await driver.mouse.down();
  for (let i = 0; i <= 20; i++) await driver.mouse.move(box.x + 30 + i * 15, box.y + 120 - Math.sin(i / 2) * 50);
  await driver.mouse.up();
  await shot(driver, 'driver-signature');
  await driver.click('.modal .btn-success');
  await toast(driver, 'Delivery recorded');
  p = await pkg(tn);
  assert.equal(p.status_code, 'DELIVERED');
  const proof = await one('SELECT dp.* FROM delivery_proofs dp JOIN deliveries d ON d.id = dp.delivery_id WHERE d.package_id = ?', [p.id]);
  assert.ok(proof.signature_data.startsWith('data:image/png') && proof.delivered_at);
  log('Driver recorded successful delivery with signature (proof + timestamp saved)');

  // ---------- 12–14 Customer sees tracking and bill ----------
  await customer.goto(`${BASE}/#/track/${tn}`);
  await customer.waitForSelector('.timeline');
  const trackText = await customer.textContent('#track-result');
  for (const s of ['Delivered', 'Out for Delivery', 'In Transit', 'Picked Up', 'Assigned for Delivery', 'Stored at Warehouse', 'Received at Warehouse', 'Order Created']) {
    assert.ok(trackText.includes(s), `tracking history shows ${s}`);
  }
  await shot(customer, 'customer-tracking');
  log('Customer sees the full updated tracking history (8 events)');
  await customer.goto(`${BASE}/#/orders/${dbOrder.id}`);
  await customer.click('a:has-text("View invoice")');
  await customer.waitForSelector('.invoice-total');
  const total = await customer.textContent('.invoice-total td.num');
  const bill = await one('SELECT * FROM bills WHERE order_id = ?', [dbOrder.id]);
  assert.ok(total.includes(Number(bill.total).toFixed(2)), `invoice total ${total} matches DB ${bill.total}`);
  await shot(customer, 'customer-invoice');
  log(`Customer reviews generated invoice ${bill.invoice_number} (total HK$${bill.total})`);

  // ---------- Failed delivery → return ----------
  const o2 = await customer.evaluate(async () => {
    const zones = (await (await fetch('/api/meta')).json()).zones;
    const z = (c) => zones.find((x) => x.code === c).id;
    const r = await fetch('/api/orders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      sender_name: 'Emily Tsang', sender_phone: '9123 4567', pickup_address: 'Mong Kok', pickup_zone_id: z('KLN'),
      recipient_name: 'Reluctant Recipient', recipient_phone: '9000 1111', delivery_address: 'Flat 1B, 2 Reject Road, Kwun Tong', delivery_zone_id: z('KLN'),
      packages: [{ description: 'Unwanted gift', weight_kg: 1, length_cm: 20, width_cm: 20, height_cm: 10 }] }) });
    return (await r.json()).order;
  });
  const tn2 = o2.packages[0].tracking_number;
  await warehouse.goto(`${BASE}/#/warehouse?tn=${tn2}`);
  await warehouse.waitForSelector('[data-form="checkin"]');
  await warehouse.selectOption('[data-form="checkin"] select', { index: 1 });
  await warehouse.click('[data-form="checkin"] button');
  await toast(warehouse, 'checked in');
  const p2 = await pkg(tn2);
  await manager.goto(`${BASE}/#/manager/assign`);
  await manager.reload();
  await manager.check(`input[name=pkg][value="${p2.id}"]`);
  await manager.selectOption('#assign-form [name=driver_id]', { index: 1 });
  const chosen = await manager.$eval('#assign-form [name=driver_id]', (s) => s.options[s.selectedIndex].textContent);
  await manager.click('#assign-form button');
  await toast(manager, 'delivery task');
  const d2 = await one("SELECT d.id, u.email FROM deliveries d JOIN drivers dr ON dr.id = d.driver_id JOIN users u ON u.id = dr.user_id WHERE d.package_id = ? AND d.status = 'ASSIGNED'", [p2.id]);
  const driverB = d2.email === 'driver@lms.demo' ? driver : await session(d2.email, 'driverB');
  await driverB.goto(`${BASE}/#/driver/tasks/${d2.id}`);
  await driverB.click('[data-do="pickup"]');
  await driverB.click('[data-do="OUT_FOR_DELIVERY"]');
  await driverB.click('[data-do="fail"]');
  await driverB.selectOption('.modal [name=reason_pick]', 'Recipient refused the package');
  assert.ok(await driverB.isChecked('.modal [name=rejected]'), 'rejection pre-ticked for refusal reason');
  await shot(driverB, 'driver-rejected');
  await driverB.click('.modal .btn-danger');
  await toast(driverB, 'return');
  assert.equal((await pkg(tn2)).status_code, 'RETURN_PENDING');
  assert.equal((await one('SELECT COUNT(*) n FROM delivery_proofs dp JOIN deliveries d ON d.id = dp.delivery_id WHERE d.package_id = ?', [p2.id])).n, 0);
  log(`Driver (${chosen.split('·')[0].trim()}) recorded a rejected delivery → automatically Return Pending, never Delivered`);
  await manager.goto(`${BASE}/#/manager/exceptions`);
  await manager.waitForSelector(`text=${tn2}`);
  await shot(manager, 'manager-exceptions');
  log('Manager sees the rejected parcel on the Failed & Returns page');
  await warehouse.goto(`${BASE}/#/warehouse`);
  await warehouse.click('[data-tab="out-ret"]');
  await warehouse.click(`[data-return="${tn2}"]`);
  await toast(warehouse, 'Return to sender recorded');
  assert.equal((await pkg(tn2)).status_code, 'RETURNED');
  log('Warehouse recorded the return to sender → Returned');

  // ---------- RBAC ----------
  await customer.goto(`${BASE}/#/manager`);
  await customer.waitForSelector('.denied:has-text("Access denied")');
  await shot(customer, 'customer-denied');
  const apiStatus = await customer.evaluate(async () => (await fetch('/api/reports/summary')).status);
  assert.equal(apiStatus, 403);
  const assignStatus = await customer.evaluate(async () => (await fetch('/api/deliveries/assign', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status);
  assert.equal(assignStatus, 403);
  log('Customer opening the Manager Dashboard URL gets Access Denied (UI) and 403 from the API');

  // ---------- Mobile driver view ----------
  const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const mobile = await mobileCtx.newPage();
  await mobile.goto(`${BASE}/#/login`);
  await mobile.fill('input[name=email]', 'driver@lms.demo');
  await mobile.fill('input[name=password]', PW);
  await mobile.click('#login-form button[type=submit]');
  await mobile.waitForSelector('.task-card, .empty');
  const overflow = await mobile.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  assert.equal(overflow, false, 'no horizontal scroll on mobile');
  await shot(mobile, 'driver-mobile');
  log('Driver dashboard renders on a 390px mobile viewport without horizontal scrolling');

  assert.deepEqual(errors, [], `no uncaught page errors: ${errors.join('; ')}`);
  console.log(`\nE2E PASSED — ${results.length} checks. Screenshots: ${OUT}`);
} catch (err) {
  console.error(`\nE2E FAILED at step ${step + 1}: ${err.message}`);
  if (errors.length) console.error('Page errors:', errors);
  process.exitCode = 1;
} finally {
  await browser.close();
  server.close();
  await closePool();
}
