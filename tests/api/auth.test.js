import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { resetDb, login, anon, one, closePool, app } from './helpers.js';
import request from 'supertest';

before(resetDb);
after(closePool);

describe('Authentication', () => {
  test('registration stores a bcrypt hash, never the plaintext password', async () => {
    const agent = request.agent(app);
    const res = await agent.post('/api/auth/register').send({
      full_name: 'New Customer', email: 'New.Customer@Example.com', phone: '9111 2222', password: 'Secret123',
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.user.role, 'customer');
    assert.ok(res.body.user.customer_id, 'customer profile created');
    const row = await one('SELECT password_hash FROM users WHERE email = ?', ['new.customer@example.com']);
    assert.notEqual(row.password_hash, 'Secret123');
    assert.match(row.password_hash, /^\$2[aby]\$10\$/);
    assert.ok(await bcrypt.compare('Secret123', row.password_hash));
    // new session works immediately
    const me = await agent.get('/api/auth/me');
    assert.equal(me.status, 200);
  });

  test('registration rejects duplicate emails and weak passwords', async () => {
    const dup = await anon().post('/api/auth/register').send({ full_name: 'X', email: 'customer@lms.demo', phone: '9111 2222', password: 'Secret123' });
    assert.equal(dup.status, 409);
    const weak = await anon().post('/api/auth/register').send({ full_name: 'X', email: 'weak@example.com', phone: '9111 2222', password: 'short' });
    assert.equal(weak.status, 400);
    assert.ok(weak.body.details.password);
    const missing = await anon().post('/api/auth/register').send({ email: 'bad' });
    assert.equal(missing.status, 400);
    assert.ok(missing.body.details.full_name && missing.body.details.email && missing.body.details.phone);
  });

  test('login fails with wrong password and succeeds with the right one', async () => {
    const bad = await anon().post('/api/auth/login').send({ email: 'manager@lms.demo', password: 'wrong-password1' });
    assert.equal(bad.status, 401);
    const agent = await login('manager');
    assert.equal(agent.user.role, 'manager');
    assert.equal(agent.user.password_hash, undefined, 'hash never returned');
  });

  test('session cookie is httpOnly and logout invalidates the session', async () => {
    const agent = request.agent(app);
    const res = await agent.post('/api/auth/login').send({ email: 'finance@lms.demo', password: 'Demo@1234' });
    const cookie = res.headers['set-cookie'][0];
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Strict/i);
    assert.equal((await agent.get('/api/auth/me')).status, 200);
    await agent.post('/api/auth/logout');
    assert.equal((await agent.get('/api/auth/me')).status, 401);
    // the old cookie value itself is no longer accepted
    const token = cookie.split(';')[0];
    assert.equal((await anon().get('/api/auth/me').set('Cookie', token)).status, 401);
  });

  test('password change requires the current password', async () => {
    const agent = await login('driver2');
    const wrong = await agent.put('/api/auth/me/password').send({ current_password: 'nope', new_password: 'NewPass123' });
    assert.equal(wrong.status, 400);
    const ok = await agent.put('/api/auth/me/password').send({ current_password: 'Demo@1234', new_password: 'NewPass123' });
    assert.equal(ok.status, 200);
    const relog = await anon().post('/api/auth/login').send({ email: 'driver2@lms.demo', password: 'NewPass123' });
    assert.equal(relog.status, 200);
  });
});

describe('Role-based access control (enforced by the backend)', () => {
  const MANAGER_ONLY = [['get', '/api/deliveries'], ['get', '/api/deliveries/ready'], ['post', '/api/deliveries/assign'], ['get', '/api/reports/activity'], ['post', '/api/tasks']];
  const WAREHOUSE = [['get', '/api/warehouse/incoming'], ['post', '/api/warehouse/receive'], ['post', '/api/warehouse/transfers'], ['get', '/api/warehouse/movements']];
  const DRIVER = [['get', '/api/deliveries/my'], ['post', '/api/deliveries/1/pickup'], ['post', '/api/deliveries/1/deliver']];
  const FINANCE = [['post', '/api/billing/bills/1/status'], ['put', '/api/billing/pricing'], ['get', '/api/billing/unbilled']];
  const REPORTS = [['get', '/api/reports/summary']];

  test('customer is denied manager, warehouse, driver, finance and report functions (403)', async () => {
    const c = await login('customer');
    for (const [m, url] of [...MANAGER_ONLY, ...WAREHOUSE, ...DRIVER, ...FINANCE, ...REPORTS, ['get', '/api/packages']]) {
      const res = await c[m](url).send({});
      assert.equal(res.status, 403, `${m.toUpperCase()} ${url} should be 403 for customer, got ${res.status}`);
      assert.match(res.body.error, /Access denied|permission/i);
    }
  });

  test('unauthenticated requests get 401', async () => {
    for (const url of ['/api/orders', '/api/deliveries/my', '/api/warehouse/incoming', '/api/billing/bills', '/api/reports/summary', '/api/notifications']) {
      assert.equal((await anon().get(url)).status, 401, url);
    }
  });

  test('driver cannot use manager, warehouse or finance functions, nor list orders', async () => {
    const d = await login('driver');
    for (const [m, url] of [...MANAGER_ONLY, ...FINANCE, ['post', '/api/warehouse/receive'], ['get', '/api/orders']]) {
      assert.equal((await d[m](url).send({})).status, 403, `${m} ${url}`);
    }
  });

  test('warehouse staff cannot assign drivers or change bills; finance cannot touch warehouse', async () => {
    const w = await login('warehouse');
    assert.equal((await w.post('/api/deliveries/assign').send({})).status, 403);
    assert.equal((await w.post('/api/billing/bills/1/status').send({ status: 'PAID' })).status, 403);
    const f = await login('finance');
    assert.equal((await f.post('/api/warehouse/receive').send({})).status, 403);
    assert.equal((await f.post('/api/deliveries/1/pickup')).status, 403);
  });

  test('reset demo data: manager only, restores the original state (cancelled order comes back)', async () => {
    const customer = await login('customer');
    assert.equal((await customer.post('/api/admin/reset-demo')).status, 403);
    assert.equal((await anon().post('/api/admin/reset-demo')).status, 401);
    const target = await one("SELECT id, order_number FROM orders WHERE status = 'CREATED' AND customer_id = ? LIMIT 1", [customer.user.customer_id]);
    assert.equal((await customer.post(`/api/orders/${target.id}/cancel`)).status, 200);
    assert.equal((await one('SELECT status FROM orders WHERE id = ?', [target.id])).status, 'CANCELLED');

    const manager = await login('manager');
    const r = await manager.post('/api/admin/reset-demo');
    assert.equal(r.status, 200);
    assert.equal((await one('SELECT status FROM orders WHERE order_number = ?', [target.order_number])).status, 'CREATED');
    assert.equal((await manager.get('/api/auth/me')).status, 401, 'sessions are cleared by the reset');
    assert.equal((await login('manager')).user.role, 'manager', 'demo accounts work again after reset');
  });

  test('a customer cannot read another customer\'s order or invoice', async () => {
    const other = await login('customer2');
    const order = await one("SELECT o.id FROM orders o JOIN customers c ON c.id = o.customer_id JOIN users u ON u.id = c.user_id WHERE u.email = 'customer@lms.demo' LIMIT 1");
    assert.equal((await other.get(`/api/orders/${order.id}`)).status, 404);
    const bill = await one("SELECT b.id FROM bills b JOIN orders o ON o.id = b.order_id JOIN customers c ON c.id = o.customer_id JOIN users u ON u.id = c.user_id WHERE u.email = 'customer@lms.demo' LIMIT 1");
    assert.equal((await other.get(`/api/billing/bills/${bill.id}`)).status, 404);
    const list = await other.get('/api/orders');
    assert.ok(list.body.orders.every((o) => o.customer_name === 'Ivy Ho'));
  });
});
