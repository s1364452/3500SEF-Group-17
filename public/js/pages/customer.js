import { api } from '../api.js';
import {
  html, raw, field, options, formData, showErrors, clearErrors, toast, table, bindRows, stat, orderBadge, statusBadge,
  fmtDate, fmtDateTime, fmtMoney, loading, empty, confirmDialog, modal, badge, timeAgo,
} from '../ui.js';
import { navigate, state } from '../app.js';
import { timeline, stepper } from './tracking.js';

// ---------------- Dashboard ----------------
export async function dashboard({ view, user }) {
  const [{ orders }, { notifications }, { bills }] = await Promise.all([
    api.get('/orders?limit=200'), api.get('/notifications'), api.get('/billing/bills'),
  ]);
  const count = (...s) => orders.filter((o) => s.includes(o.status)).length;
  const unpaid = bills.filter((b) => b.status === 'UNPAID');
  view.innerHTML = html`
    <div class="page-head"><div><h2>Hello, ${user.full_name.split(' ')[0]} 👋</h2><p>Here is the latest on your shipments.</p></div>
      <div class="btn-row"><a class="btn" href="#/track">⌖ Track a parcel</a><a class="btn btn-primary" href="#/orders/new">＋ New delivery order</a></div></div>
    <div class="grid grid-4">
      ${stat('Active orders', count('CREATED', 'PROCESSING', 'IN_DELIVERY'), { tone: 'accent', href: '#/orders' })}
      ${stat('Delivered', count('DELIVERED'), { tone: 'good', href: '#/orders?status=DELIVERED' })}
      ${stat('Needs attention', count('EXCEPTION'), { tone: count('EXCEPTION') ? 'bad' : '', hint: 'Failed attempts or returns', href: '#/orders?status=EXCEPTION' })}
      ${stat('Unpaid invoices', unpaid.length, { tone: unpaid.length ? 'warn' : '', hint: fmtMoney(unpaid.reduce((s, b) => s + Number(b.total), 0)), href: '#/billing' })}
    </div>
    <div class="grid grid-main" style="margin-top:1rem">
      <div class="card"><div class="card-head"><h3>Recent orders</h3><a class="small" href="#/orders">View all →</a></div>
        <div id="recent"></div></div>
      <div class="card"><div class="card-head"><h3>Latest updates</h3><a class="small" href="#/notifications">All →</a></div>
        ${notifications.length ? html`<ul class="timeline">${notifications.slice(0, 6).map((n) => html`<li><span class="dot"></span>
          <div class="t-title">${n.link ? html`<a href="${n.link}">${n.title}</a>` : n.title}</div><div class="t-desc">${n.message}</div><div class="t-meta">${timeAgo(n.created_at)}</div></li>`)}</ul>`
          : empty('No notifications yet.', '🔔')}
      </div>
    </div>`.s;
  const recent = orders.slice(0, 6);
  view.querySelector('#recent').innerHTML = table([
    { label: 'Order', render: (o) => html`<a href="#/orders/${o.id}"><strong>${o.order_number}</strong></a><div class="small muted mono">${o.tracking_numbers}</div>` },
    { label: 'Recipient', render: (o) => html`${o.recipient_name}<div class="small muted">${o.delivery_zone_name}</div>` },
    { label: 'Status', render: (o) => orderBadge(o.status) },
    { label: 'Est. delivery', render: (o) => ['DELIVERED', 'RETURNED', 'CANCELLED'].includes(o.status) ? '—' : fmtDate(o.estimated_delivery_date) },
  ], recent, { emptyMsg: 'No orders yet — create your first delivery order.', onRow: true }).s;
  bindRows(view.querySelector('#recent'), recent, (o) => navigate(`#/orders/${o.id}`));
}

// ---------------- Create order ----------------
const pkgRow = (i, p = {}) => html`<div class="card pkg-row" data-i="${i}" style="background:var(--bg-2)">
  <div class="card-head"><h3>Package ${i + 1}</h3>${i > 0 ? html`<button type="button" class="btn btn-sm btn-ghost" data-remove="${i}">✕ Remove</button>` : ''}</div>
  <div class="form-grid">
    ${field('Contents description', html`<input name="packages.${i}.description" value="${p.description || ''}" placeholder="e.g. Books, clothing">`, { req: true, cls: 'full' })}
    ${field('Weight (kg)', html`<input name="packages.${i}.weight_kg" type="number" step="0.1" min="0.1" max="70" value="${p.weight_kg || ''}">`, { req: true })}
    ${field('Declared value (HK$)', html`<input name="packages.${i}.declared_value" type="number" step="1" min="0" value="${p.declared_value || ''}" placeholder="0">`, { help: 'Optional; insured at 1%.' })}
    ${field('Length (cm)', html`<input name="packages.${i}.length_cm" type="number" step="1" min="1" max="200" value="${p.length_cm || ''}">`, { req: true })}
    ${field('Width (cm)', html`<input name="packages.${i}.width_cm" type="number" step="1" min="1" max="200" value="${p.width_cm || ''}">`, { req: true })}
    ${field('Height (cm)', html`<input name="packages.${i}.height_cm" type="number" step="1" min="1" max="200" value="${p.height_cm || ''}">`, { req: true })}
    <div class="field"><label>&nbsp;</label><label class="check"><input type="checkbox" name="packages.${i}.is_fragile" ${p.is_fragile ? raw('checked') : ''}> Fragile — handle with care</label></div>
  </div></div>`;

function collectOrder(form) {
  const d = formData(form);
  const out = { packages: [] };
  for (const [k, v] of Object.entries(d)) {
    const m = k.match(/^packages\.(\d+)\.(.+)$/);
    if (m) { (out.packages[m[1]] ||= {})[m[2]] = v; } else out[k] = v;
  }
  out.packages = out.packages.filter(Boolean);
  return out;
}

function quoteHtml(q) {
  return html`<div class="table-wrap"><table><tbody>
    ${q.items.map((it) => html`<tr><td class="small">${it.description}</td><td class="num nowrap">${fmtMoney(it.amount)}</td></tr>`)}
    <tr class="invoice-total"><td>Estimated total</td><td class="num">${fmtMoney(q.total)}</td></tr>
  </tbody></table></div><p class="help" style="margin-top:.5rem">Demonstration pricing. The final invoice is issued once delivery is complete.</p>`;
}

export async function newOrder({ view, user, meta }) {
  const me = (await api.get('/auth/me')).user;
  const zones = meta.zones;
  const isManager = user.role === 'manager';
  view.innerHTML = html`
    <div class="page-head"><div><h2>Create a delivery order</h2><p>Enter sender, recipient and package details. An order number and tracking numbers are generated on submit.</p></div></div>
    <form id="order-form" novalidate>
      <div class="grid grid-main">
        <div class="stack">
          ${isManager ? html`<div class="card"><h3>Customer account</h3>${field('Customer', html`<select name="customer_id">${options(meta.customers || [], '', { labelKey: (c) => c.company_name ? `${c.full_name} — ${c.company_name}` : c.full_name, placeholder: '— choose customer —' })}</select>`, { req: true })}</div>` : ''}
          <div class="card"><h3>Sender & pickup</h3><div class="form-grid">
            ${field('Sender name', html`<input name="sender_name" value="${isManager ? '' : me.company_name || me.full_name}">`, { req: true })}
            ${field('Sender phone', html`<input name="sender_phone" type="tel" value="${isManager ? '' : me.phone || ''}">`, { req: true })}
            ${field('Pickup address', html`<input name="pickup_address" value="${isManager ? '' : me.default_address || ''}">`, { req: true, cls: 'full' })}
            ${field('Pickup zone', html`<select name="pickup_zone_id">${options(zones, isManager ? '' : me.default_zone_id, { placeholder: '— select —' })}</select>`, { req: true })}
          </div></div>
          <div class="card"><h3>Recipient & delivery</h3><div class="form-grid">
            ${field('Recipient name', html`<input name="recipient_name">`, { req: true })}
            ${field('Recipient phone', html`<input name="recipient_phone" type="tel">`, { req: true })}
            ${field('Recipient email', html`<input name="recipient_email" type="email">`, { help: 'Optional' })}
            ${field('Delivery zone', html`<select name="delivery_zone_id">${options(zones, '', { placeholder: '— select —' })}</select>`, { req: true })}
            ${field('Delivery address', html`<input name="delivery_address" placeholder="Flat, floor, building, street, district">`, { req: true, cls: 'full' })}
            ${field('Service level', html`<select name="service_level"><option value="standard">Standard (2–4 working days)</option><option value="express">Express (next working day, +50%)</option></select>`)}
            ${field('Delivery notes', html`<input name="notes" maxlength="500" placeholder="e.g. Call before arrival">`)}
          </div></div>
          <div class="card"><div class="card-head"><h3>Packages</h3><button type="button" class="btn btn-sm" id="add-pkg">＋ Add package</button></div>
            <div id="pkgs" class="stack">${pkgRow(0)}</div></div>
        </div>
        <div><div class="card" style="position:sticky;top:80px">
          <h3>Price estimate</h3>
          <div id="quote"><p class="muted small">Fill in zones and package details to see the estimated charges.</p></div>
          <hr>
          <button class="btn btn-primary btn-block btn-lg" type="submit">Submit order</button>
          <a class="btn btn-ghost btn-block" href="#/orders" style="margin-top:.5rem">Cancel</a>
        </div></div>
      </div>
    </form>`.s;

  const form = view.querySelector('#order-form');
  const pkgs = view.querySelector('#pkgs');
  const quoteBox = view.querySelector('#quote');

  const renumber = () => {
    const current = collectOrder(form).packages;
    pkgs.innerHTML = current.map((p, i) => pkgRow(i, { ...p, is_fragile: p.is_fragile }).s).join('');
  };
  view.querySelector('#add-pkg').addEventListener('click', () => {
    const n = pkgs.querySelectorAll('.pkg-row').length;
    if (n >= 10) return toast('An order can contain at most 10 packages.', 'error');
    pkgs.insertAdjacentHTML('beforeend', pkgRow(n).s);
  });
  pkgs.addEventListener('click', (e) => {
    const rm = e.target.closest('[data-remove]');
    if (rm) { rm.closest('.pkg-row').remove(); renumber(); updateQuote(); }
  });

  let qTimer;
  const updateQuote = () => {
    clearTimeout(qTimer);
    qTimer = setTimeout(async () => {
      const body = collectOrder(form);
      const ready = body.pickup_zone_id && body.delivery_zone_id && body.packages.length
        && body.packages.every((p) => p.weight_kg && p.length_cm && p.width_cm && p.height_cm);
      if (!ready) { quoteBox.innerHTML = html`<p class="muted small">Choose both zones and enter package weight and size to see the estimate.</p>`.s; return; }
      try {
        const { quote } = await api.post('/orders/quote', body);
        quoteBox.innerHTML = quoteHtml(quote).s;
      } catch {
        quoteBox.innerHTML = html`<p class="muted small">Complete the required fields to see the estimate.</p>`.s;
      }
    }, 350);
  };
  form.addEventListener('input', updateQuote);
  form.addEventListener('change', updateQuote);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearErrors(form);
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    btn.textContent = 'Submitting…';
    try {
      const { order } = await api.post('/orders', collectOrder(form));
      await modal('Order created', html`
        <div class="alert success">Your order has been saved.</div>
        <dl class="kv"><dt>Order number</dt><dd class="mono"><strong>${order.order_number}</strong></dd>
        ${order.packages.map((p, i) => html`<dt>Tracking #${i + 1}</dt><dd class="mono"><a href="#/track/${p.tracking_number}">${p.tracking_number}</a></dd>`)}</dl>
        <p class="help" style="margin-top:.8rem">Next step: drop the parcel off at any LMS warehouse; staff will scan it in.</p>
        <div class="btn-row"><button class="btn btn-primary" data-close>View order</button></div>`);
      navigate(`#/orders/${order.id}`);
    } catch (err) {
      showErrors(form, err);
      toast(err.message, 'error');
    } finally { btn.disabled = false; btn.textContent = 'Submit order'; }
  });
  updateQuote();
}

// ---------------- Order list ----------------
export async function orderList({ view, user, query }) {
  const status = query.get('status') || '';
  const q = query.get('q') || '';
  const isCustomer = user.role === 'customer';
  view.innerHTML = html`
    <div class="page-head"><div><h2>${isCustomer ? 'My orders' : 'Customer orders'}</h2><p>Search by order number, tracking number, sender, recipient or address.</p></div>
      ${['customer', 'manager'].includes(user.role) ? html`<a class="btn btn-primary" href="#/orders/new">＋ New order</a>` : ''}</div>
    <div class="card">
      <form class="toolbar" id="filters">
        <input name="q" type="search" placeholder="Search…" value="${q}" aria-label="Search orders">
        <select name="status" aria-label="Status filter">
          <option value="">All statuses</option>
          ${['CREATED', 'PROCESSING', 'IN_DELIVERY', 'DELIVERED', 'EXCEPTION', 'RETURNED', 'CANCELLED'].map((s) => html`<option value="${s}" ${s === status ? raw('selected') : ''}>${s.replace('_', ' ').toLowerCase()}</option>`)}
        </select>
        <input name="from" type="date" aria-label="From date" value="${query.get('from') || ''}">
        <input name="to" type="date" aria-label="To date" value="${query.get('to') || ''}">
        <button class="btn" type="submit">Filter</button>
        <a class="btn btn-ghost" href="#/orders">Reset</a>
      </form>
      <div id="list">${loading()}</div>
    </div>`.s;
  const form = view.querySelector('#filters');
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const p = new URLSearchParams(Object.entries(formData(form)).filter(([, v]) => v));
    navigate(`#/orders${p.toString() ? '?' + p : ''}`);
  });
  const params = new URLSearchParams();
  for (const k of ['q', 'status', 'from', 'to']) if (query.get(k)) params.set(k, query.get(k));
  const { orders } = await api.get(`/orders?${params}`);
  const list = view.querySelector('#list');
  list.innerHTML = table([
    { label: 'Order', render: (o) => html`<a href="#/orders/${o.id}"><strong>${o.order_number}</strong></a><div class="small muted">${fmtDateTime(o.created_at)}</div>` },
    ...(isCustomer ? [] : [{ label: 'Customer', key: 'customer_name' }]),
    { label: 'Recipient', render: (o) => html`${o.recipient_name}<div class="small muted">${o.delivery_zone_name}</div>` },
    { label: 'Tracking', render: (o) => html`<span class="mono small">${o.tracking_numbers}</span>` },
    { label: 'Pkgs', key: 'package_count', num: true },
    { label: 'Status', render: (o) => orderBadge(o.status) },
    { label: 'Service', render: (o) => o.service_level === 'express' ? badge('HIGH', 'Express') : badge('LOW', 'Standard') },
    { label: 'Invoice', render: (o) => o.bill_total != null ? html`${fmtMoney(o.bill_total)} ${badge(o.bill_status)}` : html`<span class="muted small">pending</span>` },
  ], orders, { emptyMsg: 'No orders match your filters.', onRow: true }).s;
  bindRows(list, orders, (o) => navigate(`#/orders/${o.id}`));
}

// ---------------- Order detail ----------------
export async function orderDetail({ view, params, user, meta, setTitle }) {
  const data = await api.get(`/orders/${params.id}`);
  const { order: o, packages, bill, estimate, permissions } = data;
  setTitle(`Order ${o.order_number}`);
  const charges = bill || estimate;
  view.innerHTML = html`
    <div class="page-head">
      <div><h2 class="mono">${o.order_number}</h2><p>Created ${fmtDateTime(o.created_at)} · ${packages.length} package(s) · ${orderBadge(o.status)}</p></div>
      <div class="btn-row">
        ${permissions.edit ? html`<button class="btn" data-action="edit">✎ Edit details</button>` : ''}
        ${permissions.cancel ? html`<button class="btn btn-danger" data-action="cancel">Cancel order</button>` : ''}
        ${bill ? html`<a class="btn" href="#/billing/${bill.id}">＄ View invoice</a>` : ''}
        ${['finance', 'manager'].includes(user.role) && !bill && o.status !== 'CANCELLED' ? html`<button class="btn" data-action="bill">Generate invoice</button>` : ''}
      </div>
    </div>
    ${o.status === 'EXCEPTION' ? html`<div class="alert warn">A delivery attempt failed or the parcel is being returned. See the package history below for details.</div>` : ''}
    <div class="grid grid-main">
      <div class="stack">
        ${packages.map((p) => html`<div class="card">
          <div class="card-head"><div><div class="card-sub">Package · ${p.description}</div><h3><a class="mono" href="#/track/${p.tracking_number}">${p.tracking_number}</a></h3></div>${statusBadge(p.status_code, p.status_label)}</div>
          ${stepper(p.status_code)}
          <div class="grid grid-3 small" style="margin:1rem 0">
            <div><span class="muted">Weight / size:</span> ${p.weight_kg} kg · ${p.length_cm}×${p.width_cm}×${p.height_cm} cm</div>
            <div><span class="muted">Location:</span> ${p.warehouse_name ? `${p.warehouse_name}${p.location_code ? ' · ' + p.location_code : ''}` : '—'}</div>
            <div><span class="muted">Attempts:</span> ${p.delivery_attempts}${p.is_fragile ? ' · Fragile' : ''}${p.receipt_confirmed_at ? ' · ✓ receipt confirmed' : ''}</div>
          </div>
          <details ${packages.length === 1 ? raw('open') : ''}><summary class="small" style="cursor:pointer;color:var(--cyan)">Tracking history (${p.events.length})</summary>
            <div style="margin-top:.8rem">${timeline([...p.events].reverse())}</div></details>
        </div>`)}
      </div>
      <div class="stack">
        <div class="card"><h3>Shipment details</h3><dl class="kv small">
          ${user.role !== 'customer' ? html`<dt>Customer</dt><dd>${o.customer_name}${o.company_name ? ` (${o.company_name})` : ''}</dd>` : ''}
          <dt>Sender</dt><dd>${o.sender_name}<br><span class="muted">${o.sender_phone}</span></dd>
          <dt>Pickup</dt><dd>${o.pickup_address}<br><span class="muted">${o.pickup_zone_name}</span></dd>
          <dt>Recipient</dt><dd>${o.recipient_name}<br><span class="muted">${o.recipient_phone}${o.recipient_email ? ` · ${o.recipient_email}` : ''}</span></dd>
          <dt>Deliver to</dt><dd>${o.delivery_address}<br><span class="muted">${o.delivery_zone_name}</span></dd>
          <dt>Service</dt><dd>${o.service_level === 'express' ? 'Express' : 'Standard'}</dd>
          <dt>Est. delivery</dt><dd>${['DELIVERED', 'RETURNED', 'CANCELLED'].includes(o.status) ? '—' : html`${fmtDate(o.estimated_delivery_date)} <span class="badge warn plain">estimate</span>`}</dd>
          ${o.notes ? html`<dt>Notes</dt><dd>${o.notes}</dd>` : ''}
        </dl></div>
        <div class="card"><div class="card-head"><h3>${bill ? `Invoice ${bill.invoice_number}` : 'Estimated charges'}</h3>${bill ? badge(bill.status) : html`<span class="badge warn plain">estimate</span>`}</div>
          <div class="table-wrap"><table><tbody>
            ${charges.items.map((it) => html`<tr><td class="small">${it.description}</td><td class="num nowrap">${fmtMoney(it.amount)}</td></tr>`)}
            <tr class="invoice-total"><td>${bill ? 'Total' : 'Estimated total'}</td><td class="num">${fmtMoney(charges.total)}</td></tr>
          </tbody></table></div>
          ${bill ? '' : html`<p class="help" style="margin-top:.5rem">The invoice is generated automatically when the delivery is completed.</p>`}
        </div>
      </div>
    </div>`.s;

  view.querySelector('[data-action="cancel"]')?.addEventListener('click', async () => {
    if (!(await confirmDialog('Cancel order', `Cancel ${o.order_number}? This cannot be undone.`, { confirmText: 'Cancel order', danger: true }))) return;
    try { await api.post(`/orders/${o.id}/cancel`); toast('Order cancelled.', 'success'); orderDetail({ view, params, user, meta, setTitle }); }
    catch (err) { toast(err.message, 'error'); }
  });
  view.querySelector('[data-action="bill"]')?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    try { const r = await api.post(`/billing/orders/${o.id}/generate`); toast('Invoice generated.', 'success'); navigate(`#/billing/${r.bill_id}`); }
    catch (err) { toast(err.message, 'error'); e.target.disabled = false; }
  });
  view.querySelector('[data-action="edit"]')?.addEventListener('click', () => editOrder(o, meta, () => orderDetail({ view, params, user, meta, setTitle })));
}

function editOrder(o, meta, done) {
  const lockCore = o.status !== 'CREATED';
  modal(`Edit ${o.order_number}`, html`<form id="edit-form" novalidate><div class="form-grid">
    ${field('Sender name', html`<input name="sender_name" value="${o.sender_name}">`, { req: true })}
    ${field('Sender phone', html`<input name="sender_phone" value="${o.sender_phone}">`, { req: true })}
    ${field('Pickup address', html`<input name="pickup_address" value="${o.pickup_address}">`, { req: true, cls: 'full' })}
    ${field('Pickup zone', html`<select name="pickup_zone_id" ${lockCore ? raw('disabled') : ''}>${options(meta.zones, o.pickup_zone_id)}</select>`)}
    ${field('Service', html`<select name="service_level" ${lockCore ? raw('disabled') : ''}><option value="standard" ${o.service_level === 'standard' ? raw('selected') : ''}>Standard</option><option value="express" ${o.service_level === 'express' ? raw('selected') : ''}>Express</option></select>`)}
    ${field('Recipient name', html`<input name="recipient_name" value="${o.recipient_name}">`, { req: true })}
    ${field('Recipient phone', html`<input name="recipient_phone" value="${o.recipient_phone}">`, { req: true })}
    ${field('Recipient email', html`<input name="recipient_email" value="${o.recipient_email || ''}">`)}
    ${field('Delivery zone', html`<select name="delivery_zone_id">${options(meta.zones, o.delivery_zone_id)}</select>`)}
    ${field('Delivery address', html`<input name="delivery_address" value="${o.delivery_address}">`, { req: true, cls: 'full' })}
    ${field('Notes', html`<input name="notes" value="${o.notes || ''}">`, { cls: 'full' })}
  </div>${lockCore ? html`<p class="help">Pickup zone and service level are locked once the warehouse has received the parcel.</p>` : ''}
  <div class="btn-row"><button type="button" class="btn" data-close>Close</button><button class="btn btn-primary" type="submit">Save changes</button></div></form>`, {
    onMount: (m, close) => {
      const f = m.querySelector('form');
      f.addEventListener('submit', async (e) => {
        e.preventDefault();
        const body = { ...formData(f), pickup_zone_id: f.pickup_zone_id.value, service_level: f.service_level.value };
        try { await api.put(`/orders/${o.id}`, body); toast('Order updated.', 'success'); close(true); done(); }
        catch (err) { showErrors(f, err); }
      });
    },
  });
}
