import { api } from '../api.js';
import {
  html, raw, field, options, formData, showErrors, toast, table, statusBadge, badge, fmtDateTime, fmtDate,
  empty, modal, busy, mapsLink, stat,
} from '../ui.js';
import { navigate, state } from '../app.js';
import { timeline } from './tracking.js';

const TASK_LABEL = { ASSIGNED: 'Awaiting pickup', PICKED_UP: 'Picked up', IN_TRANSIT: 'In transit', OUT_FOR_DELIVERY: 'Out for delivery', DELIVERED: 'Delivered', FAILED: 'Failed', CANCELLED: 'Cancelled' };

// ---------------- Dashboard ----------------
export async function dashboard(ctx) {
  const { view } = ctx;
  const { driver, active, history, transfers } = await api.get('/deliveries/my');
  const today = history.filter((d) => d.completed_at && new Date(d.completed_at).toDateString() === new Date().toDateString());
  view.innerHTML = html`
    <div class="page-head"><div><h2>My deliveries</h2><p>${driver.vehicle_plate} · ${driver.vehicle_type.replace('_', ' ')}</p></div>
      <label class="small muted" style="display:flex;gap:.5rem;align-items:center">Availability
        <select id="avail" style="width:auto">${['available', 'on_duty', 'off_duty'].map((a) => html`<option value="${a}" ${a === driver.availability ? raw('selected') : ''}>${a.replace('_', ' ')}</option>`)}</select></label></div>
    <div class="grid grid-4">
      ${stat('Open tasks', active.length, { tone: 'accent' })}
      ${stat('Transfer runs', transfers.length)}
      ${stat('Delivered today', today.filter((d) => d.status === 'DELIVERED').length, { tone: 'good' })}
      ${stat('Failed today', today.filter((d) => d.status === 'FAILED').length, { tone: today.some((d) => d.status === 'FAILED') ? 'bad' : '' })}
    </div>
    <h3 style="margin:1.4rem 0 .6rem">Delivery tasks</h3>
    ${active.length ? active.map((d) => html`<a class="task-card" href="#/driver/tasks/${d.id}">
      <div class="top"><strong class="mono">${d.tracking_number}</strong>${badge(d.status, TASK_LABEL[d.status])}</div>
      <div class="addr">${d.recipient_name} — ${d.delivery_address}</div>
      <div class="small muted">${d.delivery_zone_name} · pickup at ${d.origin_warehouse_name} · ${fmtDate(d.scheduled_date)}${d.attempt_no > 1 ? ` · attempt ${d.attempt_no}` : ''}${d.service_level === 'express' ? ' · EXPRESS' : ''}${d.is_fragile ? ' · FRAGILE' : ''}</div>
    </a>`) : empty('No open delivery tasks. New assignments will appear here.', '⛟')}
    <h3 style="margin:1.4rem 0 .6rem">Warehouse transfer runs</h3>
    ${transfers.length ? transfers.map((t) => html`<div class="task-card">
      <div class="top"><strong>${t.transfer_number}</strong>${badge(t.status)}</div>
      <div class="addr mono">${t.tracking_number}</div>
      <div class="small">${t.from_warehouse_name} → ${t.to_warehouse_name}</div>
      <div class="btn-row" style="margin-top:.6rem">
        ${t.status === 'DRIVER_ASSIGNED' ? html`<button class="btn btn-primary btn-sm" data-tr-pickup="${t.id}">Confirm pickup</button>
          <a class="btn btn-sm" target="_blank" rel="noopener" href="${mapsLink(t.from_address)}">Directions to pickup ↗</a>`
          : html`<span class="small muted">Deliver to ${t.to_warehouse_name}; they will scan arrival.</span>
          <a class="btn btn-sm" target="_blank" rel="noopener" href="${mapsLink(t.to_address)}">Directions ↗</a>`}
      </div></div>`) : empty('No transfer runs assigned.', '⇆')}`.s;

  view.querySelector('#avail').addEventListener('change', async (e) => {
    try { await api.put(`/deliveries/drivers/${state.user.driver_id}/availability`, { availability: e.target.value }); toast('Availability updated.', 'success'); }
    catch (err) { toast(err.message, 'error'); }
  });
  view.onclick = async (e) => {
    const id = e.target.dataset.trPickup;
    if (id) await busy(e.target, () => api.post(`/warehouse/transfers/${id}/dispatch`), 'Pickup confirmed — transfer in transit.').then(() => dashboard(ctx)).catch(() => {});
  };
}

// ---------------- History ----------------
export async function history({ view }) {
  const { history: rows } = await api.get('/deliveries/my');
  view.innerHTML = html`<div class="card"><div class="card-head"><h3>Completed delivery history</h3><span class="card-sub">${rows.length} tasks</span></div>
    ${table([
      { label: 'Task', render: (d) => html`<a href="#/driver/tasks/${d.id}">${d.delivery_number}</a><div class="small mono">${d.tracking_number}</div>` },
      { label: 'Recipient', render: (d) => html`${d.recipient_name}<div class="small muted">${d.delivery_address}</div>` },
      { label: 'Result', render: (d) => html`${badge(d.status, TASK_LABEL[d.status])}${d.failure_reason ? html`<div class="small muted">${d.failure_reason}</div>` : ''}` },
      { label: 'Attempt', key: 'attempt_no', num: true },
      { label: 'Completed', render: (d) => fmtDateTime(d.completed_at) },
    ], rows, { emptyMsg: 'No completed deliveries yet.', onRow: true })}</div>`.s;
  view.querySelectorAll('tr[data-row]').forEach((tr) => tr.addEventListener('click', () => navigate(`#/driver/tasks/${rows[tr.dataset.row].id}`)));
}

// ---------------- Task detail ----------------
export async function taskDetail(ctx) {
  const { view, params, user, setTitle } = ctx;
  const { delivery: d, proof, events, directions } = await api.get(`/deliveries/${params.id}`);
  setTitle(`Task ${d.delivery_number}`);
  const mine = user.role === 'driver';
  const s = d.status;
  view.innerHTML = html`
    <div class="page-head"><div><h2 class="mono">${d.tracking_number}</h2><p>${d.delivery_number} · attempt ${d.attempt_no} · scheduled ${fmtDate(d.scheduled_date)}</p></div>
      <div>${badge(s, `Task: ${TASK_LABEL[s]}`)}</div></div>
    <div class="grid grid-main">
      <div class="stack">
        <div class="card"><h3>Recipient</h3>
          <dl class="kv"><dt>Name</dt><dd><strong>${d.recipient_name}</strong></dd>
            <dt>Phone</dt><dd><a href="tel:${d.recipient_phone.replace(/\s/g, '')}">${d.recipient_phone}</a></dd>
            <dt>Address</dt><dd>${d.delivery_address}<br><span class="muted">${d.delivery_zone_name}</span></dd>
            ${d.order_notes ? html`<dt>Notes</dt><dd>${d.order_notes}</dd>` : ''}</dl>
          <div class="btn-row" style="margin-top:.8rem">
            <a class="btn" target="_blank" rel="noopener" href="${directions.to_recipient}">🗺 Directions to recipient ↗</a>
            <a class="btn btn-ghost" target="_blank" rel="noopener" href="${directions.to_warehouse}">Directions to ${d.origin_warehouse_name} ↗</a>
          </div>
          <p class="help" style="margin-top:.4rem">Opens Google Maps in a new tab (no API key needed).</p>
        </div>
        ${mine ? actions(d) : ''}
        ${proof ? html`<div class="card"><h3>Proof of delivery</h3>
          <dl class="kv"><dt>Received by</dt><dd>${proof.received_by_name}</dd><dt>Delivered at</dt><dd>${fmtDateTime(proof.delivered_at)}</dd>${proof.notes ? html`<dt>Notes</dt><dd>${proof.notes}</dd>` : ''}</dl>
          <div class="grid grid-2" style="margin-top:.8rem">
            ${proof.signature_data ? html`<div><div class="card-sub">Signature</div><img class="proof-img" alt="Recipient signature" src="${proof.signature_data}"></div>` : ''}
            ${proof.photo_data ? html`<div><div class="card-sub">Photo</div><img class="proof-img" alt="Delivery photo" src="${proof.photo_data}"></div>` : ''}
          </div></div>` : ''}
        ${s === 'FAILED' ? html`<div class="alert error">Failed attempt: ${d.failure_reason}${d.was_rejected ? ' (rejected by recipient — return initiated)' : ''}</div>` : ''}
      </div>
      <div class="stack">
        <div class="card"><h3>Package</h3><dl class="kv small">
          <dt>Order</dt><dd>${d.order_number}</dd><dt>Contents</dt><dd>${d.package_description}</dd>
          <dt>Weight</dt><dd>${d.weight_kg} kg${d.is_fragile ? ' · FRAGILE' : ''}</dd><dt>Service</dt><dd>${d.service_level}</dd>
          <dt>Pickup from</dt><dd>${d.origin_warehouse_name}</dd><dt>Driver</dt><dd>${d.driver_name} · ${d.vehicle_plate}</dd></dl></div>
        <div class="card"><h3>Tracking history</h3>${timeline(events)}</div>
      </div>
    </div>`.s;
  if (mine) bindActions(view, d, () => taskDetail(ctx));
}

function actions(d) {
  const s = d.status;
  if (['DELIVERED', 'FAILED', 'CANCELLED'].includes(s)) return '';
  return html`<div class="card"><h3>Update delivery</h3><div class="big-actions">
    ${s === 'ASSIGNED' ? html`<button class="btn btn-primary btn-lg" data-do="pickup">📦 Confirm parcel pickup</button>` : ''}
    ${s === 'PICKED_UP' ? html`<button class="btn btn-lg" data-do="IN_TRANSIT">🚚 Mark in transit</button>` : ''}
    ${['PICKED_UP', 'IN_TRANSIT'].includes(s) ? html`<button class="btn btn-primary btn-lg" data-do="OUT_FOR_DELIVERY">📍 Out for delivery</button>` : ''}
    ${s === 'OUT_FOR_DELIVERY' ? html`<button class="btn btn-success btn-lg" data-do="deliver">✓ Record successful delivery</button>
      <button class="btn btn-danger btn-lg" data-do="fail">✕ Record failed attempt / rejection</button>` : ''}
    <a class="btn btn-ghost" href="#/driver/incident?delivery=${d.id}">✚ Report an incident for this task</a>
  </div></div>`;
}

function bindActions(view, d, reload) {
  view.onclick = async (e) => {
    const act = e.target.closest('[data-do]')?.dataset.do;
    if (!act) return;
    const btn = e.target.closest('[data-do]');
    if (act === 'pickup') await busy(btn, () => api.post(`/deliveries/${d.id}/pickup`), 'Pickup confirmed.').then(reload).catch(() => {});
    if (act === 'IN_TRANSIT' || act === 'OUT_FOR_DELIVERY') await busy(btn, () => api.post(`/deliveries/${d.id}/status`, { status: act }), 'Status updated.').then(reload).catch(() => {});
    if (act === 'deliver') deliverDialog(d, reload);
    if (act === 'fail') failDialog(d, reload);
  };
}

function deliverDialog(d, reload) {
  modal('Proof of delivery', html`<form novalidate>
    ${field('Received by (name)', html`<input name="received_by_name" value="${d.recipient_name}">`, { req: true })}
    <div class="field"><label>Recipient signature</label><canvas class="sig-pad" width="600" height="220" aria-label="Signature pad"></canvas>
      <div class="btn-row" style="justify-content:space-between"><span class="help">Ask the recipient to sign above.</span><button type="button" class="btn btn-sm btn-ghost" data-clear>Clear</button></div><div class="field-error" data-err="signature_data"></div></div>
    ${field('Photo (optional)', html`<input type="file" name="photo" accept="image/*" capture="environment">`, { help: 'Resized on your device before upload.' })}
    ${field('Notes', html`<input name="notes" maxlength="255" placeholder="e.g. Left with security guard">`)}
    <div class="btn-row"><button type="button" class="btn" data-close>Cancel</button><button class="btn btn-success">Confirm delivery</button></div></form>`, {
    onMount: (m, close) => {
      const canvas = m.querySelector('canvas');
      const pad = signaturePad(canvas);
      m.querySelector('[data-clear]').addEventListener('click', pad.clear);
      m.querySelector('form').addEventListener('submit', async (e) => {
        e.preventDefault();
        const f = e.target;
        const btn = f.querySelector('.btn-success');
        btn.disabled = true;
        try {
          const file = f.photo.files[0];
          const body = {
            received_by_name: f.received_by_name.value,
            notes: f.notes.value,
            signature_data: pad.isEmpty() ? null : canvas.toDataURL('image/png'),
            photo_data: file ? await resizeImage(file) : null,
          };
          await api.post(`/deliveries/${d.id}/deliver`, body);
          toast('Delivery recorded. The customer has been notified.', 'success');
          close(true); reload();
        } catch (err) { showErrors(f, err); btn.disabled = false; }
      });
    },
  });
}

const REASONS = ['Recipient not at home', 'Wrong or incomplete address', 'Building access denied', 'Recipient refused the package', 'Package damaged — recipient rejected', 'Business closed'];

function failDialog(d, reload) {
  modal('Failed delivery attempt', html`<form novalidate>
    <div class="alert warn">The package will NOT be marked delivered. It returns to ${d.origin_warehouse_name}; a rejection or a 3rd failed attempt automatically starts a return to sender.</div>
    ${field('Reason', html`<select name="reason_pick">${REASONS.map((r) => html`<option>${r}</option>`)}<option value="__other">Other…</option></select>`, { req: true })}
    ${field('Other reason', html`<input name="reason_other" maxlength="200">`, { cls: 'other-reason' })}
    <label class="check"><input type="checkbox" name="rejected"> Recipient rejected the package (start return)</label>
    ${field('Notes', html`<textarea name="notes" maxlength="500"></textarea>`)}
    <div class="btn-row"><button type="button" class="btn" data-close>Cancel</button><button class="btn btn-danger">Record failed attempt</button></div></form>`, {
    onMount: (m, close) => {
      const f = m.querySelector('form');
      const other = m.querySelector('.other-reason');
      const sync = () => {
        other.hidden = f.reason_pick.value !== '__other';
        if (/refused|rejected/i.test(f.reason_pick.value)) f.rejected.checked = true;
      };
      f.reason_pick.addEventListener('change', sync); sync();
      f.addEventListener('submit', async (e) => {
        e.preventDefault();
        const reason = f.reason_pick.value === '__other' ? f.reason_other.value : f.reason_pick.value;
        try {
          const r = await api.post(`/deliveries/${d.id}/fail`, { reason, rejected: f.rejected.checked, notes: f.notes.value });
          toast(r.return_number ? `Failed attempt recorded; return ${r.return_number} created.` : 'Failed attempt recorded; manager notified.', 'success');
          close(true); reload();
        } catch (err) { showErrors(f, { ...err, details: err.details?.reason ? { reason_other: err.details.reason } : err.details }); }
      });
    },
  });
}

function signaturePad(canvas) {
  const ctx = canvas.getContext('2d');
  ctx.lineWidth = 2.5; ctx.lineCap = 'round'; ctx.strokeStyle = '#0f172a';
  let drawing = false; let dirty = false;
  const pos = (e) => { const r = canvas.getBoundingClientRect(); return [(e.clientX - r.left) * (canvas.width / r.width), (e.clientY - r.top) * (canvas.height / r.height)]; };
  canvas.addEventListener('pointerdown', (e) => { drawing = true; canvas.setPointerCapture(e.pointerId); ctx.beginPath(); ctx.moveTo(...pos(e)); });
  canvas.addEventListener('pointermove', (e) => { if (!drawing) return; ctx.lineTo(...pos(e)); ctx.stroke(); dirty = true; });
  const end = () => { drawing = false; };
  canvas.addEventListener('pointerup', end); canvas.addEventListener('pointerleave', end);
  return { clear: () => { ctx.clearRect(0, 0, canvas.width, canvas.height); dirty = false; }, isEmpty: () => !dirty };
}

function resizeImage(file, max = 1000) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, max / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = Math.round(img.width * scale); c.height = Math.round(img.height * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(img.src);
      resolve(c.toDataURL('image/jpeg', 0.75));
    };
    img.onerror = () => reject(new Error('Could not read the photo.'));
    img.src = URL.createObjectURL(file);
  });
}

// ---------------- Incident report ----------------
export async function incident({ view, query }) {
  const [{ incidents }, mine] = await Promise.all([api.get('/incidents'), api.get('/deliveries/my')]);
  const tasks = [...mine.active, ...mine.history.slice(0, 15)];
  const pre = query.get('delivery') || '';
  view.innerHTML = html`<div class="grid grid-2">
    <div class="card"><h3>Report an incident</h3><p class="small muted">Accidents, vehicle problems, delays or damage. The manager is notified immediately.</p>
      <form id="inc" novalidate class="stack">
        ${field('Type', html`<select name="category"><option value="ACCIDENT">Accident</option><option value="VEHICLE">Vehicle breakdown</option><option value="DELAY">Major delay</option><option value="DAMAGED">Parcel damaged</option><option value="OTHER">Other</option></select>`, { req: true })}
        ${field('Severity', html`<select name="severity"><option>LOW</option><option selected>MEDIUM</option><option>HIGH</option></select>`)}
        ${field('Related task (optional)', html`<select name="delivery_id">${options(tasks, pre, { labelKey: (t) => `${t.delivery_number} · ${t.tracking_number}`, placeholder: '— none —' })}</select>`)}
        ${field('What happened?', html`<textarea name="description" maxlength="1000"></textarea>`, { req: true })}
        <button class="btn btn-danger btn-lg">Submit report</button>
      </form></div>
    <div class="card"><h3>My reports</h3>${table([
      { label: 'When', render: (i) => fmtDateTime(i.created_at) },
      { label: 'Type', render: (i) => html`${i.category.toLowerCase()} ${badge(i.severity)}` },
      { label: 'Status', render: (i) => html`${badge(i.status)}${i.resolution ? html`<div class="small muted">${i.resolution}</div>` : ''}` },
    ], incidents, { emptyMsg: 'You have not filed any reports.' })}</div></div>`.s;
  view.querySelector('#inc').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api.post('/incidents', formData(e.target)); toast('Incident reported. The manager has been notified.', 'success'); incident({ view, query }); }
    catch (err) { showErrors(e.target, err); }
  });
}
