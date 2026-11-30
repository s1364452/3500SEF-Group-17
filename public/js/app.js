import { api, setUnauthorizedHandler } from './api.js';
import { html, raw, toast, loading, errorBox } from './ui.js';
import * as auth from './pages/auth.js';
import * as customer from './pages/customer.js';
import * as tracking from './pages/tracking.js';
import * as warehouse from './pages/warehouse.js';
import * as driver from './pages/driver.js';
import * as manager from './pages/manager.js';
import * as billing from './pages/billing.js';
import * as reports from './pages/reports.js';
import * as account from './pages/account.js';

export const state = { user: null, meta: { zones: [], statuses: [] }, unread: 0 };

const ALL = ['customer', 'manager', 'warehouse', 'driver', 'finance'];
const STAFF = ['manager', 'warehouse', 'driver', 'finance'];

// path pattern -> { page, roles ('public' = no login needed), title }
const ROUTES = [
  ['/login', auth.login, 'public', 'Sign in'],
  ['/register', auth.register, 'public', 'Create account'],
  ['/track', tracking.trackPage, 'public', 'Track a parcel'],
  ['/track/:tn', tracking.trackPage, 'public', 'Track a parcel'],

  ['/customer', customer.dashboard, ['customer'], 'My dashboard'],
  ['/orders/new', customer.newOrder, ['customer', 'manager'], 'Create delivery order'],
  ['/orders', customer.orderList, ['customer', 'manager', 'warehouse', 'finance'], 'Orders'],
  ['/orders/:id', customer.orderDetail, ['customer', 'manager', 'warehouse', 'finance'], 'Order details'],

  ['/warehouse', warehouse.dashboard, ['warehouse', 'manager'], 'Warehouse operations'],
  ['/warehouse/inventory', warehouse.inventory, ['warehouse', 'manager'], 'Inventory'],
  ['/warehouse/transfers', warehouse.transfers, ['warehouse', 'manager'], 'Warehouse transfers'],

  ['/driver', driver.dashboard, ['driver'], 'My deliveries'],
  ['/driver/history', driver.history, ['driver'], 'Delivery history'],
  ['/driver/tasks/:id', driver.taskDetail, ['driver', 'manager'], 'Delivery task'],
  ['/driver/incident', driver.incident, ['driver'], 'Report an incident'],

  ['/manager', manager.dashboard, ['manager'], 'Operations dashboard'],
  ['/manager/assign', manager.assign, ['manager'], 'Driver assignment'],
  ['/manager/deliveries', manager.deliveries, ['manager'], 'Delivery monitor'],
  ['/manager/packages', manager.packages, ['manager', 'warehouse', 'finance'], 'Package monitor'],
  ['/manager/exceptions', manager.exceptions, ['manager'], 'Failed deliveries & returns'],
  ['/manager/warehouses', manager.warehouses, ['manager'], 'Warehouses & storage'],
  ['/manager/incidents', manager.incidents, ['manager'], 'Incident reports'],
  ['/manager/tasks', manager.taskBoard, ['manager'], 'Task board'],
  ['/manager/activity', manager.activity, ['manager'], 'Activity log'],

  ['/billing', billing.list, ['finance', 'manager', 'customer'], 'Billing & invoices'],
  ['/billing/pricing', billing.pricing, ['finance', 'manager'], 'Pricing rules'],
  ['/billing/:id', billing.detail, ['finance', 'manager', 'customer'], 'Invoice'],
  ['/reports', reports.page, ['manager', 'finance'], 'Reports & statistics'],

  ['/tasks', account.myTasks, STAFF, 'My tasks'],
  ['/notifications', account.notifications, ALL, 'Notifications'],
  ['/account', account.settings, ALL, 'Account settings'],
];

const NAV = {
  customer: [
    ['Overview', [['#/customer', '◧', 'Dashboard'], ['#/orders/new', '＋', 'New order'], ['#/orders', '☰', 'My orders'], ['#/track', '⌖', 'Track parcel'], ['#/billing', '＄', 'Invoices']]],
  ],
  manager: [
    ['Operations', [['#/manager', '◧', 'Dashboard'], ['#/manager/assign', '⇄', 'Assign drivers'], ['#/manager/deliveries', '⛟', 'Delivery monitor'], ['#/manager/exceptions', '⚠', 'Failed & returns'], ['#/manager/tasks', '▦', 'Task board']]],
    ['Records', [['#/orders', '☰', 'Orders'], ['#/manager/packages', '▣', 'Packages'], ['#/manager/warehouses', '▤', 'Warehouses'], ['#/warehouse/transfers', '⇆', 'Transfers'], ['#/manager/incidents', '✚', 'Incidents']]],
    ['Insights', [['#/reports', '▲', 'Reports'], ['#/billing', '＄', 'Billing'], ['#/manager/activity', '≡', 'Activity log'], ['#/track', '⌖', 'Track parcel']]],
  ],
  warehouse: [
    ['Warehouse', [['#/warehouse', '◧', 'Scan & check-in'], ['#/warehouse/inventory', '▤', 'Inventory'], ['#/warehouse/transfers', '⇆', 'Transfers'], ['#/manager/packages', '▣', 'All packages'], ['#/tasks', '▦', 'My tasks'], ['#/track', '⌖', 'Track parcel']]],
  ],
  driver: [
    ['Driver', [['#/driver', '⛟', 'My deliveries'], ['#/driver/history', '✓', 'History'], ['#/driver/incident', '✚', 'Report incident'], ['#/tasks', '▦', 'My tasks']]],
  ],
  finance: [
    ['Finance', [['#/billing', '＄', 'Invoices'], ['#/billing/pricing', '⚙', 'Pricing rules'], ['#/reports', '▲', 'Reports'], ['#/orders', '☰', 'Orders'], ['#/tasks', '▦', 'My tasks']]],
  ],
};

export const homeFor = (role) => ({ customer: '#/customer', manager: '#/manager', warehouse: '#/warehouse', driver: '#/driver', finance: '#/billing' }[role] || '#/login');

function match(path) {
  for (const [pattern, page, roles, title] of ROUTES) {
    const pp = pattern.split('/');
    const ap = path.split('/');
    if (pp.length !== ap.length) continue;
    const params = {};
    let ok = true;
    for (let i = 0; i < pp.length; i++) {
      if (pp[i].startsWith(':')) params[pp[i].slice(1)] = decodeURIComponent(ap[i]);
      else if (pp[i] !== ap[i]) { ok = false; break; }
    }
    if (ok) return { page, roles, title, params, pattern };
  }
  return null;
}

export const navigate = (hash) => { if (location.hash === hash) render(); else location.hash = hash; };

const app = document.getElementById('app');

function shell(route) {
  const u = state.user;
  const groups = NAV[u.role] || [];
  const current = '#' + (location.hash.slice(1).split('?')[0] || '');
  const initials = u.full_name.split(' ').map((p) => p[0]).slice(0, 2).join('').toUpperCase();
  const isActive = (href) => current === href || (href !== homeFor(u.role) && current.startsWith(href + '/') && !groups.flat(3).includes(current));
  return html`<div class="shell">
    <aside class="sidebar" aria-label="Main navigation">
      <div class="brand"><div class="brand-mark">LMS</div><div><div class="brand-name">Logistics Management</div><div class="brand-sub">Group 17 · ${u.role}</div></div></div>
      ${groups.map(([label, items]) => html`<nav class="nav"><div class="nav-label">${label}</div>
        ${items.map(([href, ico, text]) => html`<a href="${href}" class="${isActive(href) ? 'active' : ''}"><span class="ico">${ico}</span>${text}</a>`)}</nav>`)}
      <nav class="nav"><div class="nav-label">Account</div>
        <a href="#/notifications" class="${current === '#/notifications' ? 'active' : ''}"><span class="ico">🔔</span>Notifications${state.unread ? html`<span class="count">${state.unread}</span>` : ''}</a>
        <a href="#/account" class="${current === '#/account' ? 'active' : ''}"><span class="ico">⚙</span>Settings</a>
      </nav>
      <div class="sidebar-foot">COMP 3500SEF · Demo build<br>Data stored in MySQL</div>
    </aside>
    <div class="main">
      <header class="topbar">
        <button class="icon-btn menu-toggle" data-action="menu" aria-label="Open menu">☰</button>
        <div><div class="crumb">${u.role === 'customer' ? 'Customer portal' : 'Staff console'}</div><h1 id="page-title">${route.title}</h1></div>
        <div class="spacer"></div>
        <a class="icon-btn" href="#/notifications" aria-label="Notifications" title="Notifications">🔔${state.unread ? html`<span class="badge-dot" id="unread-dot">${state.unread}</span>` : ''}</a>
        <div class="user-chip"><div class="avatar">${initials}</div><div class="who">${u.full_name}<div class="role">${u.role}${u.warehouse_name ? ` · ${u.warehouse_name}` : ''}</div></div></div>
        <button class="btn btn-sm" data-action="logout">Log out</button>
      </header>
      <main class="content" id="view">${loading()}</main>
    </div>
  </div>`;
}

function denied(route) {
  return html`<div class="denied"><div class="code">403</div><h2>Access denied</h2>
    <p class="muted">“${route.title}” is only available to ${route.roles.join(' / ')} accounts.<br>You are signed in as <strong>${state.user.role}</strong>.</p>
    <a class="btn btn-primary" href="${homeFor(state.user.role)}">Go to my dashboard</a></div>`;
}

let renderSeq = 0;
export async function render() {
  const seq = ++renderSeq;
  const path = location.hash.slice(1).split('?')[0] || '';
  if (!path || path === '/') { location.replace(state.user ? homeFor(state.user.role) : '#/login'); return; }
  const route = match(path);
  if (!route) {
    app.innerHTML = state.user ? shell({ title: 'Not found' }).s : '';
    (document.getElementById('view') || app).innerHTML = html`<div class="denied"><div class="code">404</div><h2>Page not found</h2><a class="btn" href="#/">Home</a></div>`.s;
    bindShell();
    return;
  }
  document.title = `${route.title} · LMS Group 17`;
  if (route.roles === 'public') {
    if (state.user && (route.pattern === '/login' || route.pattern === '/register')) { location.replace(homeFor(state.user.role)); return; }
    if (state.user && route.pattern.startsWith('/track')) {
      app.innerHTML = shell(route).s; bindShell();
    } else {
      app.innerHTML = '';
    }
  } else {
    if (!state.user) { sessionStorage.setItem('lms_after_login', location.hash); location.replace('#/login'); return; }
    app.innerHTML = shell(route).s;
    bindShell();
    if (!route.roles.includes(state.user.role)) { document.getElementById('view').innerHTML = denied(route).s; return; }
  }
  const view = document.getElementById('view') || app;
  const ctx = {
    view, params: route.params, user: state.user, meta: state.meta, state,
    query: new URLSearchParams(location.hash.split('?')[1] || ''),
    setTitle: (t) => { const el = document.getElementById('page-title'); if (el) el.textContent = t; document.title = `${t} · LMS Group 17`; },
    refresh: () => render(),
    isCurrent: () => seq === renderSeq,
  };
  try {
    await route.page(ctx);
  } catch (err) {
    if (seq !== renderSeq) return;
    if (err.status === 403) view.innerHTML = denied({ ...route, roles: route.roles === 'public' ? [] : route.roles }).s;
    else view.innerHTML = errorBox(err).s;
  }
}

function bindShell() {
  const sh = app.querySelector('.shell');
  if (!sh) return;
  sh.querySelector('[data-action="menu"]')?.addEventListener('click', () => sh.classList.toggle('nav-open'));
  sh.addEventListener('click', (e) => { if (e.target === sh) sh.classList.remove('nav-open'); });
  sh.querySelector('[data-action="logout"]')?.addEventListener('click', logout);
  // Clicking the link of the page you are on reloads its data
  sh.querySelectorAll('.nav a').forEach((a) => a.addEventListener('click', (e) => {
    sh.classList.remove('nav-open');
    if (a.getAttribute('href') === location.hash) { e.preventDefault(); render(); }
  }));
}

export async function logout() {
  try { await api.post('/auth/logout'); } catch { /* ignore */ }
  state.user = null;
  toast('You have been logged out.');
  location.hash = '#/login';
}

export async function loadMeta() {
  try { state.meta = await api.get('/meta'); } catch { /* keep defaults */ }
}

export async function onLogin(user) {
  state.user = user;
  await loadMeta();
  await refreshUnread();
  const after = sessionStorage.getItem('lms_after_login');
  sessionStorage.removeItem('lms_after_login');
  location.hash = after && after !== '#/login' ? after : homeFor(user.role);
}

export async function refreshUnread() {
  if (!state.user) return;
  try {
    const { unread } = await api.get('/notifications/count');
    if (unread !== state.unread) {
      state.unread = unread;
      const dot = document.getElementById('unread-dot');
      const bell = document.querySelector('.topbar a[href="#/notifications"]');
      if (bell) bell.innerHTML = '🔔' + (unread ? `<span class="badge-dot" id="unread-dot">${unread}</span>` : '');
      const navCount = document.querySelector('.nav a[href="#/notifications"]');
      if (navCount) navCount.innerHTML = '<span class="ico">🔔</span>Notifications' + (unread ? `<span class="count">${unread}</span>` : '');
      if (dot && !unread) dot.remove();
    }
  } catch { /* offline */ }
}

setUnauthorizedHandler(() => {
  if (state.user) { state.user = null; toast('Your session has expired. Please log in again.', 'error'); location.hash = '#/login'; }
});

async function start() {
  try {
    const { user } = await api.get('/auth/me');
    state.user = user;
  } catch { state.user = null; }
  await loadMeta();
  await refreshUnread();
  window.addEventListener('hashchange', render);
  render();
  setInterval(refreshUnread, 15000);
}

start();
export { raw };
