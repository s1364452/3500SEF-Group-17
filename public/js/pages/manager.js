import { api } from '../api.js';
import {
  html, raw, field, options, formData, showErrors, toast, table, bindRows, stat, statusBadge, badge, fmtDateTime, fmtDate,
  empty, modal, busy, timeAgo, isoDate, confirmDialog,
} from '../ui.js';
import { navigate, state } from '../app.js';
import { heatmap } from './warehouse.js';

// ---------------- Dashboard ----------------
export async function dashboard(ctx) {
  const { view } = ctx;
  const [r, { drivers }, { deliveries }, { tasks }] = await Promise.all([
    api.get('/reports/summary'), api.get('/deliveries/drivers'), api.get('/deliveries?status=open'), api.get('/tasks'),
  ]);
  const t = r.totals;
  view.innerHTML = html`
    <div class="page-head"><div><h2>Operations overview</h2><p>Live view of orders, warehouses and deliveries · refreshes every 30 s</p></div>
      <div class="btn-row"><a class="btn btn-primary" href="#/manager/assign">⇄ Assign drivers</a><a class="btn" href="#/orders/new">＋ Order for customer</a>
        <button class="btn btn-danger" id="reset-demo" title="Restore the original demo data">↺ Reset demo data</button></div></div>
    <div class="grid grid-4">
      ${stat('Total orders', t.total_orders, { hint: `${t.orders_today} today`, href: '#/orders' })}
      ${stat('Pending deliveries', t.pending_deliveries, { tone: 'accent', hint: `${t.in_delivery} with drivers`, href: '#/manager/packages' })}
      ${stat('Completed deliveries', t.completed_deliveries, { tone: 'good', hint: t.success_rate != null ? `${t.success_rate}% delivery attempts succeed` : '', href: '#/manager/deliveries?status=DELIVERED' })}
      ${stat('Needs attention', t.open_exceptions, { tone: t.open_exceptions ? 'bad' : '', hint: `${t.failed_attempts} failed attempts total`, href: '#/manager/exceptions' })}
    </div>
    <div class="grid grid-4" style="margin-top:1rem">
      ${stat('Drivers available', t.drivers_available, { tone: 'good', hint: `${drivers.length} active drivers` })}
      ${stat('Open transfers', t.open_transfers, { href: '#/warehouse/transfers' })}
      ${stat('Open incidents', t.open_incidents, { tone: t.open_incidents ? 'warn' : '', href: '#/manager/incidents' })}
      ${stat('Returned', t.returned)}
    </div>
    <div class="grid grid-main" style="margin-top:1rem">
      <div class="card"><div class="card-head"><h3>Deliveries in progress</h3><a class="small" href="#/manager/deliveries">Monitor →</a></div>
        ${table([
          { label: 'Tracking', render: (d) => html`<a class="mono" href="#/driver/tasks/${d.id}">${d.tracking_number}</a>` },
          { label: 'Driver', key: 'driver_name' },
          { label: 'Destination', render: (d) => html`<span class="small">${d.recipient_name} · ${d.delivery_zone_name}</span>` },
          { label: 'Status', render: (d) => badge(d.status) },
          { label: 'Updated', render: (d) => timeAgo(d.updated_at) },
        ], deliveries.slice(0, 8), { emptyMsg: 'No deliveries in progress.' })}</div>
      <div class="card"><div class="card-head"><h3>Warehouse occupancy</h3><a class="small" href="#/manager/warehouses">Details →</a></div>
        ${r.warehouses.map((w) => { const p = w.capacity ? Math.round((100 * w.occupied) / w.capacity) : 0; return html`<div style="margin-bottom:.8rem">
          <div class="small" style="display:flex;justify-content:space-between"><span>${w.name}</span><span class="muted">${w.occupied}/${w.capacity} · ${w.on_site} on site</span></div>
          <div class="bar ${p > 85 ? 'hot' : ''}"><span style="width:${p}%"></span></div></div>`; })}
        <hr><h3>Drivers</h3>
        ${drivers.map((d) => html`<div class="small" style="display:flex;justify-content:space-between;padding:.25rem 0"><span>${d.full_name} <span class="muted">${d.vehicle_plate}</span></span><span>${badge(d.availability)} <span class="muted">${d.active_tasks + d.active_transfers} open</span></span></div>`)}
      </div>
    </div>
    <div class="card"><div class="card-head"><h3>Operational tasks</h3><a class="small" href="#/manager/tasks">Task board →</a></div>
      ${table([
        { label: 'Task', key: 'title' }, { label: 'Assignee', render: (x) => x.assignee_name || '—' },
        { label: 'Priority', render: (x) => badge(x.priority) }, { label: 'Status', render: (x) => badge(x.status) }, { label: 'Due', render: (x) => fmtDate(x.due_date) },
      ], tasks.filter((x) => x.status !== 'DONE').slice(0, 5), { emptyMsg: 'No open tasks.' })}</div>`.s;
  view.querySelector('#reset-demo').addEventListener('click', async (e) => {
    const ok = await confirmDialog('Reset demo data?',
      'Every order, delivery, invoice and change made since the last reset will be replaced by the original demo data (cancelled orders come back, new orders disappear). Everyone, including you, will be signed out.',
      { confirmText: 'Reset everything', danger: true });
    if (!ok) return;
    e.target.disabled = true;
    e.target.textContent = 'Resetting…';
    try {
      await api.post('/admin/reset-demo');
      state.user = null;
      toast('Demo data restored to the original state. Please sign in again.', 'success', 6000);
      location.hash = '#/login';
    } catch (err) {
      toast(err.message, 'error', 6000);
      e.target.disabled = false;
      e.target.textContent = '↺ Reset demo data';
    }
  });
  // Auto-refresh while this page is still the one being shown
  setTimeout(() => { if (ctx.isCurrent() && document.body.contains(view) && !document.querySelector('.modal')) dashboard(ctx).catch(() => {}); }, 30000);
}

// ---------------- Driver assignment ----------------
export async function assign(ctx) {
  const { view } = ctx;
  const [{ packages, max_attempts: maxA }, { drivers }] = await Promise.all([api.get('/deliveries/ready'), api.get('/deliveries/drivers')]);
  const avail = drivers.filter((d) => d.availability !== 'off_duty');
  view.innerHTML = html`
    <div class="page-head"><div><h2>Plan deliveries</h2><p>Select stored parcels (or failed parcels for redelivery) and assign them to a driver.</p></div></div>
    <div class="grid grid-main">
      <div class="card"><div class="card-head"><h3>Ready for assignment (${packages.length})</h3>
        <label class="check small"><input type="checkbox" id="all"> Select all</label></div>
        ${packages.length ? html`<div class="table-wrap"><table><thead><tr><th></th><th>Tracking</th><th>Destination</th><th>From</th><th>Status</th><th>Due</th></tr></thead><tbody>
          ${packages.map((p) => html`<tr>
            <td><input type="checkbox" name="pkg" value="${p.id}" aria-label="Select ${p.tracking_number}"></td>
            <td><span class="mono">${p.tracking_number}</span><div class="small muted">${p.description} · ${p.weight_kg} kg${p.is_fragile ? ' · fragile' : ''}</div></td>
            <td>${p.recipient_name}<div class="small muted">${p.delivery_zone_name} · ${p.delivery_address}</div></td>
            <td class="small">${p.warehouse_name}${p.location_code ? html`<br><span class="mono">${p.location_code}</span>` : ''}</td>
            <td>${statusBadge(p.status_code, p.status_code === 'FAILED_DELIVERY' ? `Redelivery (${p.delivery_attempts}/${maxA})` : p.status_label)}${p.service_level === 'express' ? html` ${badge('HIGH', 'Express')}` : ''}</td>
            <td class="small nowrap">${fmtDate(p.estimated_delivery_date)}</td></tr>`)}
        </tbody></table></div>` : empty('Nothing waiting: all stored parcels are assigned.', '✓')}
      </div>
      <div class="card" style="align-self:start;position:sticky;top:80px"><h3>Assign to driver</h3>
        <form id="assign-form" class="stack" novalidate>
          ${field('Driver', html`<select name="driver_id">${options(avail, '', { labelKey: (d) => `${d.full_name} · ${d.vehicle_plate} — ${d.availability.replace('_', ' ')}, ${d.active_tasks} open`, placeholder: '— choose driver —' })}</select>`, { req: true })}
          ${field('Scheduled date', html`<input type="date" name="scheduled_date" value="${isoDate()}" min="${isoDate()}">`, { req: true })}
          ${field('Notes for driver', html`<input name="notes" maxlength="500">`)}
          <div class="small muted" id="sel-count">0 parcels selected</div>
          <button class="btn btn-primary btn-lg btn-block">Confirm assignment</button>
        </form>
        <hr><h3 class="small muted">Driver availability</h3>
        ${table([
          { label: 'Driver', render: (d) => html`${d.full_name}<div class="small muted">${d.vehicle_type.replace('_', ' ')} · ${d.base_warehouse_name || ''}</div>` },
          { label: 'Status', render: (d) => badge(d.availability) },
          { label: 'Open', render: (d) => d.active_tasks + d.active_transfers, num: true },
        ], drivers)}
      </div>
    </div>`.s;
  const boxes = () => [...view.querySelectorAll('input[name=pkg]')];
  const count = () => { view.querySelector('#sel-count').textContent = `${boxes().filter((b) => b.checked).length} parcels selected`; };
  view.querySelector('#all')?.addEventListener('change', (e) => { boxes().forEach((b) => { b.checked = e.target.checked; }); count(); });
  view.onchange = (e) => { if (e.target.name === 'pkg') count(); };
  view.querySelector('#assign-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const ids = boxes().filter((b) => b.checked).map((b) => Number(b.value));
    if (!ids.length) return toast('Select at least one parcel.', 'error');
    try {
      const r = await api.post('/deliveries/assign', { ...formData(e.target), package_ids: ids });
      toast(`${r.deliveries.length} delivery task(s) created: ${r.deliveries.map((d) => d.delivery_number).join(', ')}`, 'success', 6000);
      assign(ctx);
    } catch (err) { showErrors(e.target, err); }
  });
}

// ---------------- Delivery monitor ----------------
export async function deliveries(ctx) {
  const { view, query } = ctx;
  const status = query.has('status') ? query.get('status') : 'open';
  const { deliveries: rows } = await api.get(`/deliveries${status ? `?status=${status}` : ''}`);
  view.innerHTML = html`<div class="card">
    <div class="tabs">${[['open', 'In progress'], ['ASSIGNED', 'Awaiting pickup'], ['DELIVERED', 'Delivered'], ['FAILED', 'Failed'], ['CANCELLED', 'Cancelled'], ['', 'All']].map(([v, l]) => html`<button data-s="${v}" class="${v === status ? 'active' : ''}">${l}</button>`)}</div>
    ${table([
      { label: 'Task', render: (d) => html`<a href="#/driver/tasks/${d.id}">${d.delivery_number}</a><div class="small mono">${d.tracking_number}</div>` },
      { label: 'Driver', render: (d) => html`${d.driver_name}<div class="small muted">${d.vehicle_plate}</div>` },
      { label: 'Recipient', render: (d) => html`${d.recipient_name}<div class="small muted">${d.delivery_zone_name}</div>` },
      { label: 'Status', render: (d) => html`${badge(d.status)}${d.failure_reason ? html`<div class="small muted">${d.failure_reason}</div>` : ''}` },
      { label: 'Attempt', key: 'attempt_no', num: true },
      { label: 'Scheduled', render: (d) => fmtDate(d.scheduled_date) },
      { label: 'Updated', render: (d) => fmtDateTime(d.updated_at) },
      { label: '', render: (d) => d.status === 'ASSIGNED' ? html`<button class="btn btn-sm btn-danger" data-cancel="${d.id}">Unassign</button>` : '' },
    ], rows, { emptyMsg: 'No deliveries in this view.' })}</div>`.s;
  view.querySelectorAll('[data-s]').forEach((b) => b.addEventListener('click', () => navigate(`#/manager/deliveries?status=${b.dataset.s}`)));
  view.onclick = async (e) => {
    const id = e.target.dataset.cancel;
    if (!id) return;
    if (!(await confirmDialog('Unassign delivery', 'The parcel goes back to storage and the driver is notified.', { confirmText: 'Unassign', danger: true }))) return;
    try { await api.post(`/deliveries/${id}/cancel`); toast('Assignment cancelled.', 'success'); deliveries(ctx); } catch (err) { toast(err.message, 'error'); }
  };
}

// ---------------- Package monitor ----------------
export async function packages(ctx) {
  const { view, query, meta } = ctx;
  const p = new URLSearchParams();
  for (const k of ['status', 'warehouse_id', 'q']) if (query.get(k)) p.set(k, query.get(k));
  const { packages: rows } = await api.get(`/packages?${p}`);
  view.innerHTML = html`<div class="card">
    <form class="toolbar" id="f">
      <input type="search" name="q" placeholder="Tracking, order or recipient" value="${query.get('q') || ''}">
      <select name="status"><option value="">All statuses</option>${options(meta.statuses, query.get('status'), { valueKey: 'code', labelKey: 'label' })}</select>
      <select name="warehouse_id"><option value="">All warehouses</option>${options(meta.warehouses || [], query.get('warehouse_id'))}</select>
      <button class="btn">Filter</button><a class="btn btn-ghost" href="#/manager/packages">Reset</a>
      <span class="muted small">${rows.length} packages</span>
    </form>
    ${table([
      { label: 'Tracking', render: (x) => html`<a class="mono" href="#/track/${x.tracking_number}">${x.tracking_number}</a><div class="small muted">${x.order_number}</div>` },
      { label: 'Status', render: (x) => statusBadge(x.status_code, x.status_label) },
      { label: 'Location', render: (x) => x.warehouse_name ? html`${x.warehouse_name}${x.location_code ? html` <span class="mono small">${x.location_code}</span>` : ''}` : html`<span class="muted">${x.driver_name ? `with ${x.driver_name}` : '—'}</span>` },
      { label: 'Recipient', render: (x) => html`${x.recipient_name}<div class="small muted">${x.delivery_zone_name}</div>` },
      { label: 'Attempts', key: 'delivery_attempts', num: true },
      { label: 'Updated', render: (x) => timeAgo(x.updated_at) },
    ], rows, { emptyMsg: 'No packages match.' })}</div>`.s;
  view.querySelector('#f').addEventListener('submit', (e) => {
    e.preventDefault();
    const q = new URLSearchParams(Object.entries(formData(e.target)).filter(([, v]) => v));
    navigate(`#/manager/packages?${q}`);
  });
}

// ---------------- Exceptions & returns ----------------
export async function exceptions(ctx) {
  const { view } = ctx;
  const [ex, { drivers }] = await Promise.all([api.get('/deliveries/exceptions'), api.get('/deliveries/drivers')]);
  const avail = drivers.filter((d) => d.availability !== 'off_duty');
  view.innerHTML = html`
    <div class="page-head"><div><h2>Failed deliveries & returns</h2><p>Failed parcels must be redelivered or returned — they can never be marked as delivered. Rejections and a ${ex.max_attempts}rd failed attempt start a return automatically.</p></div></div>
    <div class="card"><div class="card-head"><h3>Needs action (${ex.open.length})</h3></div>
      ${table([
        { label: 'Tracking', render: (p) => html`<a class="mono" href="#/track/${p.tracking_number}">${p.tracking_number}</a><div class="small muted">${p.order_number}</div>` },
        { label: 'Status', render: (p) => html`${statusBadge(p.status_code, p.status_label)}${p.return_number && p.status_code === 'RETURN_PENDING' ? html`<div class="small muted">${p.return_number}</div>` : ''}` },
        { label: 'Last failure', render: (p) => html`<span class="small">${p.last_failure || '—'}</span>${p.was_rejected ? html` ${badge('FAILED', 'Rejected')}` : ''}` },
        { label: 'Attempts', render: (p) => `${p.delivery_attempts}/${ex.max_attempts}`, num: true },
        { label: 'Held at', render: (p) => p.warehouse_name || '—' },
        { label: 'Decision', render: (p) => p.status_code === 'FAILED_DELIVERY' ? html`<div class="btn-row">
            <button class="btn btn-sm btn-primary" data-redeliver="${p.id}" data-tn="${p.tracking_number}">Schedule redelivery</button>
            <button class="btn btn-sm btn-danger" data-return="${p.id}" data-tn="${p.tracking_number}">Return to sender</button></div>`
          : html`<span class="small muted">Awaiting warehouse to complete return</span>` },
      ], ex.open, { emptyMsg: 'No open exceptions. 🎉' })}</div>
    <div class="grid grid-2">
      <div class="card"><h3>Failed attempts log</h3>${table([
        { label: 'Task', render: (d) => html`<a href="#/driver/tasks/${d.id}">${d.delivery_number}</a><div class="small mono">${d.tracking_number}</div>` },
        { label: 'Driver', key: 'driver_name' },
        { label: 'Reason', render: (d) => html`<span class="small">${d.failure_reason}</span>${d.was_rejected ? html` ${badge('FAILED', 'Rejected')}` : ''}` },
        { label: 'When', render: (d) => fmtDateTime(d.completed_at) },
      ], ex.failed_attempts, { emptyMsg: 'No failed attempts.' })}</div>
      <div class="card"><h3>Return requests</h3>${table([
        { label: 'Return', render: (r) => html`<strong>${r.return_number}</strong><div class="small mono">${r.tracking_number}</div>` },
        { label: 'Reason', render: (r) => html`<span class="small">${r.reason}</span>` },
        { label: 'Status', render: (r) => badge(r.status) },
        { label: 'Created', render: (r) => fmtDate(r.created_at) },
      ], ex.returns, { emptyMsg: 'No returns.' })}</div>
    </div>`.s;
  view.onclick = async (e) => {
    const d = e.target.dataset;
    if (d.redeliver) {
      modal(`Redelivery — ${d.tn}`, html`<form novalidate class="stack">
        ${field('Driver', html`<select name="driver_id">${options(avail, '', { labelKey: (x) => `${x.full_name} · ${x.vehicle_plate} (${x.active_tasks} open)`, placeholder: '— choose —' })}</select>`, { req: true })}
        ${field('Date', html`<input type="date" name="scheduled_date" value="${isoDate()}" min="${isoDate()}">`, { req: true })}
        ${field('Notes', html`<input name="notes" placeholder="e.g. Call recipient 30 min before arrival">`)}
        <div class="btn-row"><button type="button" class="btn" data-close>Cancel</button><button class="btn btn-primary">Assign redelivery</button></div></form>`, {
        onMount: (m, close) => m.querySelector('form').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          try { await api.post('/deliveries/assign', { ...formData(ev.target), package_ids: [Number(d.redeliver)] }); toast('Redelivery scheduled.', 'success'); close(true); exceptions(ctx); }
          catch (err) { showErrors(ev.target, err); }
        }),
      });
    }
    if (d.return) {
      modal(`Return to sender — ${d.tn}`, html`<form novalidate class="stack">
        ${field('Reason', html`<input name="reason" value="Undeliverable after failed attempt">`, { req: true })}
        <div class="btn-row"><button type="button" class="btn" data-close>Cancel</button><button class="btn btn-danger">Start return</button></div></form>`, {
        onMount: (m, close) => m.querySelector('form').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          try { const r = await api.post(`/deliveries/packages/${d.return}/return`, formData(ev.target)); toast(`Return ${r.return_number} created; warehouse notified.`, 'success'); close(true); exceptions(ctx); }
          catch (err) { showErrors(ev.target, err); }
        }),
      });
    }
  };
}

// ---------------- Warehouses & storage management ----------------
export async function warehouses(ctx) {
  const { view, query } = ctx;
  const { warehouses: whs } = await api.get('/warehouse/warehouses');
  const whId = Number(query.get('id')) || whs[0].id;
  const wh = whs.find((w) => w.id === whId);
  const { locations } = await api.get(`/warehouse/warehouses/${whId}/locations`);
  view.innerHTML = html`
    <div class="grid grid-3">${whs.map((w) => { const p = w.capacity ? Math.round((100 * w.occupied) / w.capacity) : 0; return html`<a class="stat ${w.id === whId ? 'accent' : ''}" href="#/manager/warehouses?id=${w.id}" style="${w.id === whId ? 'border-color:var(--cyan)' : ''}">
      <div class="label">${w.code} · ${w.zone_name}</div><div class="value">${p}%</div><div class="hint">${w.name}<br>${w.occupied}/${w.capacity} places · ${w.on_site} on site · ${w.inbound_transfers} inbound</div>
      <div class="bar ${p > 85 ? 'hot' : ''}" style="margin-top:.5rem"><span style="width:${p}%"></span></div></a>`; })}</div>
    <div class="grid grid-main" style="margin-top:1rem">
      <div class="card"><div class="card-head"><div><h3>Capacity heatmap — ${wh.name}</h3><div class="card-sub">${wh.address}</div></div>
        <div class="legend"><span><i style="background:rgba(34,211,238,.28)"></i>occupied</span><span><i></i>free</span><span><i class="heat-cell inactive" style="width:12px;height:12px"></i>inactive</span></div></div>
        ${heatmap(locations)}</div>
      <div class="card"><h3>Storage management</h3>
        <form id="loc-form" class="stack" novalidate>
          ${field('Code', html`<input name="code" placeholder="E-01" maxlength="16">`, { req: true })}
          ${field('Area', html`<input name="zone_label" placeholder="Aisle E">`, { req: true })}
          ${field('Capacity (packages)', html`<input name="capacity" type="number" min="1" max="50" value="1">`, { req: true })}
          <button class="btn btn-primary">＋ Add storage place</button>
        </form>
        <hr>
        <div class="table-wrap" style="max-height:340px;overflow:auto"><table><thead><tr><th>Place</th><th>Use</th><th></th></tr></thead><tbody>
          ${locations.map((l) => html`<tr><td class="nowrap"><span class="mono">${l.code}</span> <span class="small muted">${l.zone_label}</span></td><td class="small">${l.occupied}/${l.capacity}${l.packages ? html`<div class="mono muted">${l.packages}</div>` : ''}</td>
            <td><button class="btn btn-sm ${l.is_active ? '' : 'btn-success'}" data-toggle="${l.id}" data-active="${l.is_active ? 1 : 0}">${l.is_active ? 'Deactivate' : 'Activate'}</button></td></tr>`)}
        </tbody></table></div>
      </div>
    </div>`.s;
  view.querySelector('#loc-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api.post(`/warehouse/warehouses/${whId}/locations`, formData(e.target)); toast('Storage place added.', 'success'); warehouses(ctx); }
    catch (err) { showErrors(e.target, err); }
  });
  view.onclick = async (e) => {
    const id = e.target.dataset.toggle;
    if (!id) return;
    await busy(e.target, () => api.put(`/warehouse/locations/${id}`, { is_active: e.target.dataset.active !== '1' }), 'Storage place updated.').then(() => warehouses(ctx)).catch(() => {});
  };
}

// ---------------- Incidents ----------------
export async function incidents(ctx) {
  const { view } = ctx;
  const { incidents: rows } = await api.get('/incidents');
  view.innerHTML = html`<div class="card"><div class="card-head"><h3>Incident & exception reports</h3><span class="card-sub">${rows.filter((r) => r.status === 'OPEN').length} open</span></div>
    ${table([
      { label: 'Reported', render: (i) => html`${fmtDateTime(i.created_at)}<div class="small muted">${i.reported_by_name} (${i.reporter_role})</div>` },
      { label: 'Type', render: (i) => html`${i.category.toLowerCase()} ${badge(i.severity)}` },
      { label: 'Details', render: (i) => html`<div class="small">${i.description}</div><div class="small muted">${[i.tracking_number, i.delivery_number, i.warehouse_name].filter(Boolean).join(' · ')}</div>` },
      { label: 'Status', render: (i) => html`${badge(i.status)}${i.resolution ? html`<div class="small muted">${i.resolution}</div>` : ''}` },
      { label: '', render: (i) => i.status === 'OPEN' ? html`<button class="btn btn-sm" data-resolve="${i.id}">Resolve</button>` : '' },
    ], rows, { emptyMsg: 'No incidents reported.' })}</div>`.s;
  view.onclick = (e) => {
    const id = e.target.dataset.resolve;
    if (!id) return;
    modal('Resolve incident', html`<form novalidate class="stack">${field('Resolution', html`<textarea name="resolution" maxlength="500"></textarea>`, { req: true })}
      <div class="btn-row"><button type="button" class="btn" data-close>Cancel</button><button class="btn btn-primary">Mark resolved</button></div></form>`, {
      onMount: (m, close) => m.querySelector('form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        try { await api.post(`/incidents/${id}/resolve`, formData(ev.target)); toast('Incident resolved; reporter notified.', 'success'); close(true); incidents(ctx); }
        catch (err) { showErrors(ev.target, err); }
      }),
    });
  };
}

// ---------------- Task board ----------------
export async function taskBoard(ctx) {
  const { view, meta } = ctx;
  const { tasks } = await api.get('/tasks');
  const cols = [['TODO', 'To do'], ['IN_PROGRESS', 'In progress'], ['DONE', 'Done']];
  const next = { TODO: 'IN_PROGRESS', IN_PROGRESS: 'DONE' };
  const prev = { IN_PROGRESS: 'TODO', DONE: 'IN_PROGRESS' };
  view.innerHTML = html`
    <div class="page-head"><div><h2>Live task assignment board</h2><p>Assign operational tasks to staff; assignees see them in “My tasks”.</p></div><button class="btn btn-primary" id="new-task">＋ New task</button></div>
    <div class="kanban">${cols.map(([s, l]) => { const items = tasks.filter((t) => t.status === s); return html`<div class="kan-col"><h3><span>${l}</span><span>${items.length}</span></h3>
      ${items.map((t) => html`<div class="kan-card prio-${t.priority}">
        <div class="t">${t.title}</div>${t.description ? html`<div class="small muted">${t.description}</div>` : ''}
        <div class="small" style="margin:.35rem 0">${badge(t.priority)} ${t.assignee_name ? `→ ${t.assignee_name}` : html`<span class="muted">unassigned</span>`}${t.due_date ? html` · <span class="muted">due ${fmtDate(t.due_date)}</span>` : ''}</div>
        <div class="btn-row">${prev[s] ? html`<button class="btn btn-sm" data-move="${t.id}" data-to="${prev[s]}">←</button>` : ''}${next[s] ? html`<button class="btn btn-sm" data-move="${t.id}" data-to="${next[s]}">→</button>` : ''}
          <button class="btn btn-sm btn-ghost" data-edit="${t.id}">Edit</button><button class="btn btn-sm btn-ghost" data-del="${t.id}">Delete</button></div>
      </div>`)}${items.length ? '' : html`<p class="small muted" style="margin-top:.6rem">Empty</p>`}</div>`; })}</div>`.s;
  const reload = () => taskBoard(ctx);
  const form = (t = {}) => html`<form novalidate class="stack">
    ${field('Title', html`<input name="title" value="${t.title || ''}" maxlength="150">`, { req: true })}
    ${field('Description', html`<textarea name="description" maxlength="1000">${t.description || ''}</textarea>`)}
    ${field('Assignee', html`<select name="assignee_id">${options(meta.staff || [], t.assignee_id, { labelKey: (s) => `${s.full_name} (${s.role})`, placeholder: '— unassigned —' })}</select>`)}
    <div class="form-grid">${field('Priority', html`<select name="priority">${['LOW', 'NORMAL', 'HIGH'].map((p) => html`<option ${p === (t.priority || 'NORMAL') ? raw('selected') : ''}>${p}</option>`)}</select>`)}
    ${field('Due date', html`<input type="date" name="due_date" value="${t.due_date ? isoDate(new Date(t.due_date)) : ''}">`)}</div>
    <div class="btn-row"><button type="button" class="btn" data-close>Cancel</button><button class="btn btn-primary">Save</button></div></form>`;
  const open = (t) => modal(t ? 'Edit task' : 'New task', form(t), {
    onMount: (m, close) => m.querySelector('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        if (t) await api.put(`/tasks/${t.id}`, formData(e.target)); else await api.post('/tasks', formData(e.target));
        toast('Task saved.', 'success'); close(true); reload();
      } catch (err) { showErrors(e.target, err); }
    }),
  });
  view.querySelector('#new-task').addEventListener('click', () => open());
  view.onclick = async (e) => {
    const d = e.target.dataset;
    if (d.move) await busy(e.target, () => api.put(`/tasks/${d.move}`, { status: d.to })).then(reload).catch(() => {});
    if (d.edit) open(tasks.find((t) => t.id === Number(d.edit)));
    if (d.del && await confirmDialog('Delete task', 'Delete this task?', { danger: true, confirmText: 'Delete' })) {
      await api.del(`/tasks/${d.del}`).then(() => { toast('Task deleted.', 'success'); reload(); }).catch((err) => toast(err.message, 'error'));
    }
  };
}

// ---------------- Activity log ----------------
export async function activity({ view }) {
  const { activity: rows } = await api.get('/reports/activity');
  view.innerHTML = html`<div class="card"><div class="card-head"><h3>System activity log</h3><span class="card-sub">Every state-changing request is recorded for traceability (last 100)</span></div>
    ${table([
      { label: 'When', render: (a) => fmtDateTime(a.created_at) },
      { label: 'User', render: (a) => a.full_name ? html`${a.full_name} <span class="muted small">${a.role}</span>` : html`<span class="muted">anonymous</span>` },
      { label: 'Request', render: (a) => html`<span class="mono small">${a.method} ${a.path}</span>` },
      { label: 'Result', render: (a) => badge(a.status_code < 400 ? 'DONE' : 'FAILED', String(a.status_code)) },
    ], rows, { emptyMsg: 'No activity yet since the last reset.' })}</div>`.s;
}
