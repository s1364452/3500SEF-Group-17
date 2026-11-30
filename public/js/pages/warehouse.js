import { api } from '../api.js';
import {
  html, raw, field, options, formData, showErrors, toast, table, stat, statusBadge, badge, fmtDateTime, fmtDate,
  loading, empty, modal, busy, timeAgo, errorBox,
} from '../ui.js';
import { navigate, state } from '../app.js';

// ---------- shared helpers ----------
function getWh(user, warehouses) {
  let id = null;
  try { id = Number(localStorage.getItem('lms_wh')) || null; } catch { /* storage blocked */ }
  if (!warehouses.some((w) => w.id === id)) id = user.warehouse_id || warehouses[0]?.id;
  return id;
}
const setWh = (id) => { try { localStorage.setItem('lms_wh', String(id)); } catch { /* ignore */ } };

const whPicker = (warehouses, current) => html`<label class="small muted" style="display:flex;gap:.5rem;align-items:center">Warehouse
  <select id="wh-pick" style="width:auto">${options(warehouses, current, { labelKey: (w) => `${w.name} (${w.code})` })}</select></label>`;

async function freeLocations(whId) {
  const { locations } = await api.get(`/warehouse/warehouses/${whId}/locations`);
  return locations.filter((l) => l.is_active && l.occupied < l.capacity);
}
const locSelect = (locs, name = 'storage_location_id', placeholder = '— choose storage place —') =>
  html`<select name="${name}">${options(locs, '', { labelKey: (l) => `${l.code} · ${l.zone_label} (${l.capacity - l.occupied} free)`, placeholder })}</select>`;

async function driversList() {
  try { return (await api.get('/deliveries/drivers')).drivers.filter((d) => d.availability !== 'off_duty'); } catch { return []; }
}

// ---------- action dialogs (also used by manager pages) ----------
export async function storeDialog(pkg, whId, done) {
  const locs = await freeLocations(whId);
  if (!locs.length) return toast('No free storage places in this warehouse.', 'error');
  modal(`Assign storage place — ${pkg.tracking_number}`, html`<form novalidate>
    ${field('Storage place', locSelect(locs), { req: true, help: 'Only free, active storage places are listed.' })}
    <div class="btn-row"><button type="button" class="btn" data-close>Cancel</button><button class="btn btn-primary" type="submit">Save location</button></div></form>`, {
    onMount: (m, close) => m.querySelector('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const r = await api.post('/warehouse/store', { tracking_number: pkg.tracking_number, ...formData(e.target) });
        toast(`${pkg.tracking_number} stored at ${r.location}.`, 'success'); close(true); done?.();
      } catch (err) { showErrors(e.target, err); }
    }),
  });
}

export async function transferDialog(pkg, warehouses, done) {
  const drivers = await driversList();
  const dests = warehouses.filter((w) => w.id !== pkg.current_warehouse_id);
  modal(`Request transfer — ${pkg.tracking_number}`, html`<form novalidate>
    <p class="small muted">From <strong>${pkg.warehouse_name}</strong>. The parcel's location is updated only when the receiving warehouse scans its arrival.</p>
    ${field('Destination warehouse', html`<select name="to_warehouse_id">${options(dests, '', { placeholder: '— choose —' })}</select>`, { req: true })}
    ${field('Driver (optional)', html`<select name="driver_id">${options(drivers, '', { labelKey: (d) => `${d.full_name} · ${d.vehicle_plate} (${d.availability.replace('_', ' ')})`, placeholder: '— planner will assign —' })}</select>`)}
    ${field('Reason', html`<input name="reason" maxlength="255" placeholder="e.g. Closer to delivery area">`)}
    <div class="btn-row"><button type="button" class="btn" data-close>Cancel</button><button class="btn btn-primary" type="submit">Request transfer</button></div></form>`, {
    onMount: (m, close) => m.querySelector('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const r = await api.post('/warehouse/transfers', { tracking_number: pkg.tracking_number, ...formData(e.target) });
        toast(`Transfer ${r.transfer.transfer_number} requested.`, 'success'); close(true); done?.();
      } catch (err) { showErrors(e.target, err); }
    }),
  });
}

export function exceptionDialog(pkg, done) {
  modal(`Report exception — ${pkg.tracking_number}`, html`<form novalidate>
    ${field('Type', html`<select name="category"><option value="DAMAGED">Damaged</option><option value="MISSING">Missing</option><option value="OTHER">Other</option></select>`, { req: true })}
    ${field('Severity', html`<select name="severity"><option>LOW</option><option selected>MEDIUM</option><option>HIGH</option></select>`)}
    ${field('Description', html`<textarea name="description" maxlength="1000" placeholder="What happened? Condition of the parcel?"></textarea>`, { req: true })}
    <div class="btn-row"><button type="button" class="btn" data-close>Cancel</button><button class="btn btn-danger" type="submit">Submit report</button></div></form>`, {
    onMount: (m, close) => m.querySelector('form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try { await api.post('/warehouse/exceptions', { tracking_number: pkg.tracking_number, ...formData(e.target) }); toast('Exception recorded and manager notified.', 'success'); close(true); done?.(); }
      catch (err) { showErrors(e.target, err); }
    }),
  });
}

// ---------- Dashboard: scan & check-in ----------
export async function dashboard(ctx) {
  const { view, user } = ctx;
  const { warehouses } = await api.get('/warehouse/warehouses');
  const whId = getWh(user, warehouses);
  const wh = warehouses.find((w) => w.id === whId);
  const [inc, out, tasks] = await Promise.all([
    api.get(`/warehouse/incoming?warehouse_id=${whId}`),
    api.get(`/warehouse/outgoing?warehouse_id=${whId}`),
    api.get('/tasks').catch(() => ({ tasks: [] })),
  ]);
  const pct = wh.capacity ? Math.round((100 * wh.occupied) / wh.capacity) : 0;
  const myTasks = tasks.tasks.filter((t) => t.status !== 'DONE');
  view.innerHTML = html`
    <div class="page-head"><div><h2>${wh.name}</h2><p>${wh.address}</p></div>${whPicker(warehouses, whId)}</div>
    <div class="grid grid-4">
      ${stat('Packages on site', wh.on_site, { tone: 'accent', href: '#/warehouse/inventory' })}
      ${stat('Awaiting storage', wh.awaiting_storage, { tone: wh.awaiting_storage ? 'warn' : '' })}
      ${stat('Inbound transfers', wh.inbound_transfers, { href: '#/warehouse/transfers' })}
      ${stat('Storage occupancy', `${pct}%`, { hint: `${wh.occupied} / ${wh.capacity} places`, tone: pct > 85 ? 'bad' : '' })}
    </div>
    <div class="card" style="margin-top:1rem">
      <div class="card-head"><h3>⌁ Scan package</h3><span class="card-sub">Scan a barcode or type a tracking number, then press Enter</span></div>
      <form id="scan-form" class="track-search" style="margin:0;max-width:none">
        <input name="tn" class="scan-input" placeholder="HK…LM" autocomplete="off" aria-label="Tracking number" autofocus>
        <button class="btn btn-primary" type="submit">Look up</button>
      </form>
      <div id="scan-result" style="margin-top:1rem"></div>
    </div>
    <div class="grid grid-2" style="margin-top:1rem">
      <div class="card"><div class="card-head"><h3>Incoming</h3></div>
        <div class="tabs" role="tablist"><button class="active" data-tab="in-drop">Awaiting drop-off (${inc.awaiting_dropoff.length})</button><button data-tab="in-tr">Transfers (${inc.inbound_transfers.length})</button><button data-tab="in-store">To shelve (${inc.awaiting_storage.length})</button></div>
        <div data-pane="in-drop">${table([
          { label: 'Tracking', render: (p) => html`<span class="mono">${p.tracking_number}</span><div class="small muted">${p.order_number}</div>` },
          { label: 'From', render: (p) => html`${p.sender_name}<div class="small muted">${p.pickup_zone_name}</div>` },
          { label: '', render: (p) => html`<button class="btn btn-sm btn-primary" data-checkin="${p.tracking_number}">Check in</button>` },
        ], inc.awaiting_dropoff, { emptyMsg: 'No parcels awaiting drop-off.' })}</div>
        <div data-pane="in-tr" hidden>${table([
          { label: 'Transfer', render: (t) => html`<strong>${t.transfer_number}</strong><div class="small mono">${t.tracking_number}</div>` },
          { label: 'From', render: (t) => html`${t.from_warehouse_name}<div class="small muted">${t.driver_name || ''}</div>` },
          { label: '', render: (t) => html`<button class="btn btn-sm btn-primary" data-scan="${t.tracking_number}">Receive</button>` },
        ], inc.inbound_transfers, { emptyMsg: 'No transfers on the way to this warehouse.' })}</div>
        <div data-pane="in-store" hidden>${table([
          { label: 'Tracking', render: (p) => html`<span class="mono">${p.tracking_number}</span>` },
          { label: 'Arrived', render: (p) => timeAgo(p.updated_at) },
          { label: '', render: (p) => html`<button class="btn btn-sm btn-primary" data-scan="${p.tracking_number}">Assign place</button>` },
        ], inc.awaiting_storage, { emptyMsg: 'Everything checked in has been shelved.' })}</div>
      </div>
      <div class="card"><div class="card-head"><h3>Outgoing</h3></div>
        <div class="tabs"><button class="active" data-tab="out-pick">Driver pickups (${out.awaiting_pickup.length})</button><button data-tab="out-ret">Returns (${out.pending_returns.length})</button><button data-tab="out-done">Dispatched</button></div>
        <div data-pane="out-pick">${table([
          { label: 'Tracking', render: (d) => html`<span class="mono">${d.tracking_number}</span><div class="small muted">Place ${d.location_code || '—'}</div>` },
          { label: 'Driver', render: (d) => html`${d.driver_name}<div class="small muted">${d.vehicle_plate} · ${fmtDate(d.scheduled_date)}</div>` },
          { label: '', render: (d) => html`<button class="btn btn-sm" data-dispatch="${d.tracking_number}">Record dispatch</button>` },
        ], out.awaiting_pickup, { emptyMsg: 'No parcels waiting for a driver.' })}</div>
        <div data-pane="out-ret" hidden>${table([
          { label: 'Tracking', render: (r) => html`<span class="mono">${r.tracking_number}</span><div class="small muted">${r.return_number}</div>` },
          { label: 'Reason', render: (r) => html`<span class="small">${r.reason}</span>` },
          { label: '', render: (r) => html`<button class="btn btn-sm" data-return="${r.tracking_number}">Returned to sender</button>` },
        ], out.pending_returns, { emptyMsg: 'No pending returns.' })}</div>
        <div data-pane="out-done" hidden>${table([
          { label: 'Tracking', render: (m) => html`<span class="mono">${m.tracking_number}</span>` },
          { label: 'Details', render: (m) => html`<span class="small">${m.notes}</span>` },
          { label: 'When', render: (m) => timeAgo(m.created_at) },
        ], out.recently_dispatched, { emptyMsg: 'Nothing dispatched yet.' })}</div>
      </div>
    </div>
    ${myTasks.length ? html`<div class="card" style="margin-top:1rem"><div class="card-head"><h3>My tasks</h3><a class="small" href="#/tasks">Open task bar →</a></div>
      ${myTasks.map((t) => html`<div class="small" style="padding:.3rem 0">${badge(t.priority)} ${t.title} <span class="muted">· ${badge(t.status)}</span></div>`)}</div>` : ''}`.s;

  const reload = () => dashboard(ctx);
  view.querySelector('#wh-pick').addEventListener('change', (e) => { setWh(e.target.value); reload(); });
  view.querySelectorAll('.tabs').forEach((tabs) => tabs.addEventListener('click', (e) => {
    const b = e.target.closest('[data-tab]');
    if (!b) return;
    const card = tabs.closest('.card');
    tabs.querySelectorAll('button').forEach((x) => x.classList.toggle('active', x === b));
    card.querySelectorAll('[data-pane]').forEach((p) => { p.hidden = p.dataset.pane !== b.dataset.tab; });
  }));

  const scanForm = view.querySelector('#scan-form');
  const result = view.querySelector('#scan-result');
  const lookup = async (tn) => {
    scanForm.tn.value = tn;
    result.innerHTML = loading().s;
    try {
      const data = await api.get(`/warehouse/scan/${encodeURIComponent(tn)}`);
      renderScan(result, data, whId, warehouses, reload);
    } catch (err) { result.innerHTML = errorBox(err).s; }
  };
  scanForm.addEventListener('submit', (e) => { e.preventDefault(); const tn = scanForm.tn.value.trim().toUpperCase(); if (tn) lookup(tn); });
  view.onclick = async (e) => {
    const t = e.target;
    if (t.dataset.scan) { lookup(t.dataset.scan); scanForm.scrollIntoView({ behavior: 'smooth' }); }
    if (t.dataset.checkin) {
      await busy(t, () => api.post('/warehouse/receive', { tracking_number: t.dataset.checkin, warehouse_id: whId }), `${t.dataset.checkin} checked in at ${wh.name}.`).catch(() => null);
      lookup(t.dataset.checkin);
    }
    if (t.dataset.dispatch) {
      await busy(t, () => api.post('/warehouse/dispatch', { tracking_number: t.dataset.dispatch }), 'Dispatch recorded — parcel handed to driver.').then(reload).catch(() => {});
    }
    if (t.dataset.return) {
      await busy(t, () => api.post('/warehouse/returns/complete', { tracking_number: t.dataset.return }), 'Return to sender recorded.').then(reload).catch(() => {});
    }
  };
  if (ctx.query.get('tn')) lookup(ctx.query.get('tn'));
}

async function renderScan(box, data, whId, warehouses, reload) {
  const p = data.package;
  const t = data.open_transfer;
  const atThis = p.current_warehouse_id === whId;
  const actions = [];
  let needsLocs = false;
  if (p.status_code === 'ORDER_CREATED') { actions.push('checkin'); needsLocs = true; }
  if (p.status_code === 'TRANSFER_IN_TRANSIT' && t) { actions.push(t.to_warehouse_id === whId ? 'receive-transfer' : 'wrong-wh'); needsLocs = t.to_warehouse_id === whId; }
  if (p.status_code === 'RECEIVED_AT_WAREHOUSE' && atThis) { actions.push('store'); needsLocs = true; }
  if (['STORED', 'ASSIGNED', 'RETURN_PENDING', 'FAILED_DELIVERY'].includes(p.status_code) && atThis) actions.push('relocate');
  if (['STORED', 'RECEIVED_AT_WAREHOUSE'].includes(p.status_code) && atThis && !t) actions.push('transfer');
  if (data.pending_pickup && atThis) actions.push('dispatch');
  if (p.status_code === 'RETURN_PENDING' && atThis) actions.push('return');
  if (p.current_warehouse_id && !atThis) actions.push('elsewhere');
  const locs = needsLocs ? await freeLocations(whId) : [];

  box.innerHTML = html`<div class="card" style="background:var(--bg-2)">
    <div class="card-head"><div><h3 class="mono">${p.tracking_number}</h3><div class="small muted">${p.order_number} · ${p.description} · ${p.weight_kg} kg${p.is_fragile ? ' · FRAGILE' : ''}</div></div>${statusBadge(p.status_code, p.status_label)}</div>
    <div class="grid grid-3 small">
      <div><span class="muted">Warehouse:</span> ${p.warehouse_name || '—'}</div>
      <div><span class="muted">Storage place:</span> ${p.location_code || '—'}</div>
      <div><span class="muted">Deliver to:</span> ${p.recipient_name}, ${p.delivery_address}</div>
    </div>
    ${t ? html`<div class="alert info" style="margin-top:.8rem">Open transfer <strong>${t.transfer_number}</strong> to ${t.to_warehouse_name} — ${t.status.replace('_', ' ').toLowerCase()}.</div>` : ''}
    <div class="stack" style="margin-top:1rem">
      ${actions.includes('checkin') ? html`<form data-form="checkin" class="inline-form">${field('Storage place (optional)', locSelect(locs, 'storage_location_id', '— shelve later —'))}<button class="btn btn-primary">✓ Confirm arrival</button></form>` : ''}
      ${actions.includes('receive-transfer') ? html`<form data-form="receive" class="inline-form">${field('Storage place (optional)', locSelect(locs, 'storage_location_id', '— shelve later —'))}<button class="btn btn-primary">✓ Confirm transfer arrival</button></form>` : ''}
      ${actions.includes('wrong-wh') ? html`<div class="alert warn">This parcel is in transit to ${t.to_warehouse_name}, not this warehouse.</div>` : ''}
      ${actions.includes('store') ? html`<form data-form="store" class="inline-form">${field('Storage place', locSelect(locs))}<button class="btn btn-primary">Assign storage place</button></form>` : ''}
      ${actions.includes('elsewhere') ? html`<div class="alert warn">This parcel is currently held at ${p.warehouse_name}. Switch warehouse to process it.</div>` : ''}
      ${!actions.length ? html`<div class="alert info">No warehouse action is available for a package with status “${p.status_label}”.</div>` : ''}
      <div class="btn-row">
        ${actions.includes('dispatch') ? html`<button class="btn btn-success" data-act="dispatch">⇢ Record dispatch to driver</button>` : ''}
        ${actions.includes('return') ? html`<button class="btn btn-success" data-act="return">↩ Record return to sender</button>` : ''}
        ${actions.includes('relocate') ? html`<button class="btn" data-act="relocate">Move storage place</button>` : ''}
        ${actions.includes('transfer') ? html`<button class="btn" data-act="transfer">⇆ Transfer to another warehouse</button>` : ''}
        <button class="btn btn-danger" data-act="exception">Report damaged / missing</button>
        <a class="btn btn-ghost" href="#/track/${p.tracking_number}">Full history</a>
      </div>
    </div>
    ${data.movements.length ? html`<hr><h3 class="small muted">Warehouse movement history</h3>${table([
      { label: 'Movement', render: (m) => badge(m.movement_type === 'CHECK_OUT' || m.movement_type.endsWith('_OUT') ? 'IN_TRANSIT' : 'RECEIVED', m.movement_type.replace('_', ' ').toLowerCase()) },
      { label: 'Warehouse', render: (m) => `${m.warehouse_name}${m.location_code ? ' · ' + m.location_code : ''}` },
      { label: 'Notes', key: 'notes' },
      { label: 'When', render: (m) => fmtDateTime(m.created_at) },
    ], data.movements)}` : ''}
  </div>`.s;

  const again = async () => {
    try { renderScan(box, await api.get(`/warehouse/scan/${p.tracking_number}`), whId, warehouses, reload); } catch { reload(); }
  };
  box.querySelector('[data-form="checkin"]')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const r = await api.post('/warehouse/receive', { tracking_number: p.tracking_number, warehouse_id: whId, ...formData(e.target) });
      toast(`${p.tracking_number} checked in${r.status === 'STORED' ? ' and stored' : ''}.`, 'success'); again();
    } catch (err) { showErrors(e.target, err); }
  });
  box.querySelector('[data-form="receive"]')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api.post(`/warehouse/transfers/${t.id}/receive`, formData(e.target)); toast('Transfer received.', 'success'); again(); }
    catch (err) { showErrors(e.target, err); }
  });
  box.querySelector('[data-form="store"]')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try { const r = await api.post('/warehouse/store', { tracking_number: p.tracking_number, ...formData(e.target) }); toast(`Stored at ${r.location}.`, 'success'); again(); }
    catch (err) { showErrors(e.target, err); }
  });
  box.onclick = async (e) => {
    const act = e.target.dataset.act;
    if (!act) return;
    if (act === 'dispatch') await busy(e.target, () => api.post('/warehouse/dispatch', { tracking_number: p.tracking_number }), 'Dispatch recorded.').then(again).catch(() => {});
    if (act === 'return') await busy(e.target, () => api.post('/warehouse/returns/complete', { tracking_number: p.tracking_number }), 'Returned to sender.').then(again).catch(() => {});
    if (act === 'relocate') storeDialog(p, whId, again);
    if (act === 'transfer') transferDialog(p, warehouses, again);
    if (act === 'exception') exceptionDialog(p, again);
  };
}

// ---------- Inventory ----------
export async function inventory(ctx) {
  const { view, user, query } = ctx;
  const { warehouses } = await api.get('/warehouse/warehouses');
  const whId = getWh(user, warehouses);
  const wh = warehouses.find((w) => w.id === whId);
  const st = query.get('status') || '';
  const [{ packages }, { locations }, { movements }] = await Promise.all([
    api.get(`/warehouse/warehouses/${whId}/inventory${st ? `?status=${st}` : ''}`),
    api.get(`/warehouse/warehouses/${whId}/locations`),
    api.get(`/warehouse/movements?warehouse_id=${whId}`),
  ]);
  view.innerHTML = html`
    <div class="page-head"><div><h2>Inventory — ${wh.name}</h2><p>${wh.on_site} packages on site · ${wh.occupied}/${wh.capacity} storage places used</p></div>${whPicker(warehouses, whId)}</div>
    <div class="grid grid-main">
      <div class="card"><div class="card-head"><h3>Packages on site</h3>
        <select id="st" style="width:auto"><option value="">All statuses</option>${['RECEIVED_AT_WAREHOUSE', 'STORED', 'ASSIGNED', 'FAILED_DELIVERY', 'RETURN_PENDING'].map((s) => html`<option value="${s}" ${s === st ? raw('selected') : ''}>${(state.meta.statuses.find((x) => x.code === s) || {}).label || s}</option>`)}</select></div>
        ${table([
          { label: 'Tracking', render: (p) => html`<a class="mono" href="#/warehouse?tn=${p.tracking_number}">${p.tracking_number}</a><div class="small muted">${p.order_number}</div>` },
          { label: 'Contents', render: (p) => html`${p.description}<div class="small muted">${p.weight_kg} kg${p.is_fragile ? ' · fragile' : ''}</div>` },
          { label: 'Place', render: (p) => p.location_code ? html`<strong class="mono">${p.location_code}</strong>` : html`<span class="badge warn plain">unshelved</span>` },
          { label: 'Status', render: (p) => statusBadge(p.status_code, p.status_label) },
          { label: 'To zone', key: 'delivery_zone_name' },
          { label: 'Updated', render: (p) => timeAgo(p.updated_at) },
        ], packages, { emptyMsg: 'No packages at this warehouse.' })}
      </div>
      <div class="card"><div class="card-head"><h3>Capacity heatmap</h3><div class="legend"><span><i style="background:rgba(34,211,238,.28)"></i>occupied</span><span><i></i>free</span></div></div>
        ${heatmap(locations)}</div>
    </div>
    <div class="card"><div class="card-head"><h3>Movement history</h3><span class="card-sub">Last 100 movements</span></div>
      ${table([
        { label: 'When', render: (m) => fmtDateTime(m.created_at) },
        { label: 'Tracking', render: (m) => html`<span class="mono">${m.tracking_number}</span>` },
        { label: 'Movement', render: (m) => m.movement_type.replace('_', ' ') },
        { label: 'Place', render: (m) => m.location_code || '—' },
        { label: 'Notes', key: 'notes' },
        { label: 'By', render: (m) => m.user_name || '—' },
      ], movements, { emptyMsg: 'No movements recorded.' })}</div>`.s;
  view.querySelector('#wh-pick').addEventListener('change', (e) => { setWh(e.target.value); inventory(ctx); });
  view.querySelector('#st').addEventListener('change', (e) => navigate(`#/warehouse/inventory${e.target.value ? '?status=' + e.target.value : ''}`));
}

export function heatmap(locations) {
  const aisles = {};
  for (const l of locations) (aisles[l.zone_label] ||= []).push(l);
  return html`${Object.entries(aisles).map(([aisle, ls]) => html`<div class="heat-aisle">${aisle} · ${ls.filter((l) => l.occupied).length}/${ls.length}</div>
    <div class="heatmap">${ls.map((l) => html`<div class="heat-cell ${!l.is_active ? 'inactive' : l.occupied >= l.capacity ? 'full' : ''}" title="${l.code}${l.packages ? ': ' + l.packages : l.is_active ? ' (free)' : ' (inactive)'}">${l.code}</div>`)}</div>`)}`;
}

// ---------- Transfers ----------
export async function transfers(ctx) {
  const { view, user, query } = ctx;
  const status = query.get('status') || 'open';
  const [{ transfers: rows }, { warehouses }, drivers] = await Promise.all([
    api.get(`/warehouse/transfers${status ? `?status=${status}` : ''}`),
    api.get('/warehouse/warehouses'),
    driversList(),
  ]);
  view.innerHTML = html`
    <div class="page-head"><div><h2>Warehouse transfers</h2><p>Request → assign driver → driver pickup → arrival scan at the receiving warehouse.</p></div>
      <button class="btn btn-primary" id="new-tr">⇆ New transfer</button></div>
    <div class="card">
      <div class="tabs">${[['open', 'Open'], ['RECEIVED', 'Received'], ['CANCELLED', 'Cancelled'], ['', 'All']].map(([v, l]) => html`<button class="${v === status ? 'active' : ''}" data-status="${v}">${l}</button>`)}</div>
      ${table([
        { label: 'Transfer', render: (t) => html`<strong>${t.transfer_number}</strong><div class="small mono">${t.tracking_number}</div>` },
        { label: 'Route', render: (t) => html`${t.from_warehouse_name} → ${t.to_warehouse_name}<div class="small muted">${t.reason || ''}</div>` },
        { label: 'Driver', render: (t) => t.driver_name || html`<span class="muted">unassigned</span>` },
        { label: 'Status', render: (t) => badge(t.status) },
        { label: 'Timeline', render: (t) => html`<div class="small">Requested ${fmtDateTime(t.requested_at)}${t.dispatched_at ? html`<br>Left ${fmtDateTime(t.dispatched_at)}` : ''}${t.received_at ? html`<br>Arrived ${fmtDateTime(t.received_at)}` : ''}</div>` },
        { label: 'Actions', render: (t) => html`<div class="btn-row">
          ${['REQUESTED', 'DRIVER_ASSIGNED'].includes(t.status) ? html`<button class="btn btn-sm" data-assign="${t.id}">${t.driver_id ? 'Change driver' : 'Assign driver'}</button>` : ''}
          ${t.status === 'DRIVER_ASSIGNED' ? html`<button class="btn btn-sm" data-dispatch="${t.id}">Record pickup</button>` : ''}
          ${t.status === 'IN_TRANSIT' ? html`<a class="btn btn-sm btn-primary" href="#/warehouse?tn=${t.tracking_number}">Receive</a>` : ''}
          ${['REQUESTED', 'DRIVER_ASSIGNED'].includes(t.status) ? html`<button class="btn btn-sm btn-danger" data-cancel="${t.id}">Cancel</button>` : ''}
        </div>` },
      ], rows, { emptyMsg: 'No transfers in this view.' })}
    </div>`.s;
  view.querySelectorAll('[data-status]').forEach((b) => b.addEventListener('click', () => navigate(`#/warehouse/transfers?status=${b.dataset.status}`)));
  const reload = () => transfers(ctx);
  view.querySelector('#new-tr').addEventListener('click', () => {
    modal('New warehouse transfer', html`<form novalidate>
      ${field('Tracking number', html`<input name="tracking_number" class="scan-input" placeholder="HK…LM">`, { req: true, help: 'The package must be checked in at a warehouse.' })}
      ${field('Destination warehouse', html`<select name="to_warehouse_id">${options(warehouses, '', { placeholder: '— choose —' })}</select>`, { req: true })}
      ${field('Driver (optional)', html`<select name="driver_id">${options(drivers, '', { labelKey: (d) => `${d.full_name} · ${d.vehicle_plate}`, placeholder: '— assign later —' })}</select>`)}
      ${field('Reason', html`<input name="reason" maxlength="255">`)}
      <div class="btn-row"><button type="button" class="btn" data-close>Cancel</button><button class="btn btn-primary">Request transfer</button></div></form>`, {
      onMount: (m, close) => m.querySelector('form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const body = formData(e.target);
        body.tracking_number = body.tracking_number.toUpperCase();
        try { const r = await api.post('/warehouse/transfers', body); toast(`Transfer ${r.transfer.transfer_number} created.`, 'success'); close(true); reload(); }
        catch (err) { showErrors(e.target, err); }
      }),
    });
  });
  view.onclick = async (e) => {
    const d = e.target.dataset;
    if (d.assign) {
      modal('Assign transfer driver', html`<form novalidate>${field('Driver', html`<select name="driver_id">${options(drivers, '', { labelKey: (x) => `${x.full_name} · ${x.vehicle_plate} (${x.availability.replace('_', ' ')}, ${x.active_tasks + x.active_transfers} open jobs)`, placeholder: '— choose —' })}</select>`, { req: true })}
        <div class="btn-row"><button type="button" class="btn" data-close>Cancel</button><button class="btn btn-primary">Assign</button></div></form>`, {
        onMount: (m, close) => m.querySelector('form').addEventListener('submit', async (ev) => {
          ev.preventDefault();
          try { await api.post(`/warehouse/transfers/${d.assign}/assign-driver`, formData(ev.target)); toast('Driver assigned.', 'success'); close(true); reload(); }
          catch (err) { showErrors(ev.target, err); }
        }),
      });
    }
    if (d.dispatch) await busy(e.target, () => api.post(`/warehouse/transfers/${d.dispatch}/dispatch`), 'Transfer pickup recorded — parcel in transit.').then(reload).catch(() => {});
    if (d.cancel) await busy(e.target, () => api.post(`/warehouse/transfers/${d.cancel}/cancel`), 'Transfer cancelled.').then(reload).catch(() => {});
  };
}
