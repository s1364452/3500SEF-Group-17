import { api } from '../api.js';
import { html, statusBadge, fmtDateTime, fmtDate, stageOf, loading, errorBox, toast, field, formData, showErrors, timeAgo } from '../ui.js';
import { state, navigate } from '../app.js';

const STEPS = ['Order created', 'At warehouse', 'Assigned', 'Picked up', 'Out for delivery', 'Delivered'];
const STEP_INDEX = {
  ORDER_CREATED: 0, RECEIVED_AT_WAREHOUSE: 1, STORED: 1, TRANSFER_IN_TRANSIT: 1, ASSIGNED: 2,
  PICKED_UP: 3, IN_TRANSIT: 3, OUT_FOR_DELIVERY: 4, DELIVERED: 5,
};

export function stepper(code) {
  let idx = STEP_INDEX[code];
  let labels = STEPS;
  let failAt = -1;
  if (code === 'FAILED_DELIVERY') { idx = 5; failAt = 5; labels = [...STEPS.slice(0, 5), 'Failed attempt']; }
  if (code === 'RETURN_PENDING' || code === 'RETURNED') { idx = 5; failAt = 5; labels = [...STEPS.slice(0, 5), code === 'RETURNED' ? 'Returned' : 'Return pending']; }
  if (code === 'CANCELLED') { idx = 0; failAt = 0; labels = ['Cancelled', ...STEPS.slice(1)]; }
  return html`<div class="stepper" aria-label="Delivery progress">${labels.map((l, i) => html`<div class="step ${i === failAt ? 'fail' : i < idx ? 'done' : i === idx ? 'current done' : ''}">${l}</div>`)}</div>`;
}

export function timeline(events) {
  if (!events.length) return html`<p class="muted">No tracking events yet.</p>`;
  return html`<ul class="timeline">${events.map((e) => html`<li>
    <span class="dot ${stageOf(e.status_code)}"></span>
    <div class="t-title">${e.status_label}</div>
    <div class="t-desc">${e.description}</div>
    <div class="t-meta">${fmtDateTime(e.created_at)}${e.location || e.location_text ? ` · ${e.location || e.location_text}` : ''}</div>
  </li>`)}</ul>`;
}

function result(t) {
  const logged = state.user;
  return html`
  <div class="card">
    <div class="card-head">
      <div>
        <div class="card-sub">Tracking number</div>
        <h2 class="mono" style="font-size:1.4rem">${t.tracking_number}</h2>
      </div>
      <div class="right">${statusBadge(t.status.code, t.status.label)}<div class="small muted" style="margin-top:.3rem">Updated ${timeAgo(t.last_updated)}</div></div>
    </div>
    ${stepper(t.status.code)}
    <div class="grid grid-3" style="margin-top:1.1rem">
      <div><div class="card-sub">Current location / stage</div><strong>${t.current_location}</strong></div>
      <div><div class="card-sub">Last update</div><strong>${fmtDateTime(t.last_updated)}</strong></div>
      <div><div class="card-sub">${t.estimated_delivery_date ? html`Estimated delivery <span class="badge warn plain">estimate</span>` : 'Delivery date'}</div>
        <strong>${t.estimated_delivery_date ? fmtDate(t.estimated_delivery_date) : t.status.is_terminal ? 'Completed' : '—'}</strong>
        ${t.estimated_delivery_date ? html`<div class="help">${t.estimate_note}</div>` : ''}</div>
    </div>
    <hr>
    <div class="grid grid-3 small">
      <div><span class="muted">Route:</span> ${t.route.from_zone} → ${t.route.to_zone}</div>
      <div><span class="muted">Service:</span> ${t.service_level === 'express' ? 'Express' : 'Standard'}</div>
      <div><span class="muted">Delivery attempts:</span> ${t.delivery_attempts}</div>
    </div>
    ${t.is_owner_view && t.order_number ? html`<hr><div class="grid grid-3 small">
      <div><span class="muted">Order:</span> ${logged?.role === 'driver' ? t.order_number : html`<a href="#/orders/${t.order_id}">${t.order_number}</a>`}</div>
      <div><span class="muted">Recipient:</span> ${t.recipient_name}</div>
      <div><span class="muted">Deliver to:</span> ${t.delivery_address}</div>
      <div><span class="muted">Contents:</span> ${t.description} (${t.weight_kg} kg)</div>
      ${t.storage_location ? html`<div><span class="muted">Storage place:</span> ${t.storage_location}</div>` : ''}
    </div>` : ''}
  </div>
  ${t.receipt_confirmed_at ? html`<div class="alert success" style="margin-top:1rem">✓ Receipt confirmed by the recipient on ${fmtDateTime(t.receipt_confirmed_at)}.</div>` : ''}
  ${t.can_confirm_receipt ? receiptBox(t) : ''}
  <div class="card"><div class="card-head"><h3>Tracking history</h3><span class="card-sub">${t.events.length} events · newest first</span></div>${timeline(t.events)}</div>`;
}

function receiptBox(t) {
  const isOwner = state.user?.role === 'customer' && t.is_owner_view;
  return html`<div class="card" id="receipt-box">
    <div class="card-head"><h3>Confirm package received</h3></div>
    ${isOwner
      ? html`<p class="muted small">Let us know the package arrived safely.</p><button class="btn btn-success" data-confirm-owner>✓ Confirm receipt</button>`
      : html`<p class="muted small">Receiver: enter the last 4 digits of the recipient phone number on this order to confirm you received it.</p>
        <form id="receipt-form" class="inline-form" novalidate>
          ${field('Last 4 digits of phone', html`<input name="phone_last4" inputmode="numeric" maxlength="4" pattern="\\d{4}" style="width:160px">`)}
          <button class="btn btn-success" type="submit">✓ Confirm receipt</button>
        </form>`}
  </div>`;
}

export async function trackPage({ view, params }) {
  const tn = (params.tn || '').toUpperCase();
  const standalone = !state.user;
  view.innerHTML = html`
    ${standalone ? html`<div class="public-top"><a href="#/login" style="display:flex;gap:.6rem;align-items:center;color:inherit"><span class="brand-mark">LMS</span><strong>Logistics Management System</strong></a><a class="btn btn-sm" href="#/login">Sign in</a></div>` : ''}
    <div class="${standalone ? 'public-body' : ''}">
      <div class="track-hero">
        <h1>Track your parcel</h1>
        <p class="muted">Enter a tracking number such as <span class="mono">HK100001234LM</span>.</p>
        <form class="track-search" id="track-form">
          <input name="tn" value="${tn}" placeholder="Tracking number" aria-label="Tracking number" autocomplete="off" required>
          <button class="btn btn-primary" type="submit">Track</button>
        </form>
      </div>
      <div id="track-result" style="margin-top:1.5rem">${tn ? loading() : ''}</div>
    </div>`.s;
  view.querySelector('#track-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = e.target.tn.value.trim().toUpperCase();
    if (v) navigate(`#/track/${encodeURIComponent(v)}`);
  });
  if (!tn) return;
  const box = view.querySelector('#track-result');
  let t;
  try {
    t = await api.get(`/tracking/${encodeURIComponent(tn)}`);
  } catch (err) {
    box.innerHTML = errorBox(err).s;
    return;
  }
  box.innerHTML = result(t).s;
  box.querySelector('[data-confirm-owner]')?.addEventListener('click', async (e) => {
    e.target.disabled = true;
    try { await api.post(`/tracking/${tn}/confirm-receipt`); toast('Thank you — receipt confirmed.', 'success'); trackPage({ view, params }); }
    catch (err) { toast(err.message, 'error'); e.target.disabled = false; }
  });
  const rf = box.querySelector('#receipt-form');
  rf?.addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api.post(`/tracking/${tn}/confirm-receipt`, formData(rf)); toast('Thank you — receipt confirmed.', 'success'); trackPage({ view, params }); }
    catch (err) { showErrors(rf, err); }
  });
}
