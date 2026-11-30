// Small rendering toolkit: auto-escaping templates, formatting, toasts, modals, forms.

class Raw { constructor(s) { this.s = s; } toString() { return this.s; } }
export const raw = (s) => new Raw(String(s ?? ''));

export function esc(v) {
  return String(v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function val(v) {
  if (v instanceof Raw) return v.s;
  if (Array.isArray(v)) return v.map(val).join('');
  if (v === null || v === undefined || v === false) return '';
  return esc(v);
}
/** Tagged template: interpolated values are HTML-escaped unless wrapped in raw()/html``. */
export function html(strings, ...values) {
  let out = '';
  strings.forEach((s, i) => { out += s + (i < values.length ? val(values[i]) : ''); });
  return new Raw(out);
}

// ---------- formatting ----------
const HKT = 'Asia/Hong_Kong';
export const fmtDateTime = (d) => d ? new Date(d).toLocaleString('en-HK', { timeZone: HKT, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '—';
export const fmtDate = (d) => {
  if (!d) return '—';
  const date = typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(d + 'T00:00:00+08:00') : new Date(d);
  return date.toLocaleDateString('en-HK', { timeZone: HKT, day: '2-digit', month: 'short', year: 'numeric' });
};
export const fmtMoney = (n) => `HK$${Number(n || 0).toLocaleString('en-HK', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const fmtKg = (n) => `${Number(n).toFixed(1)} kg`;
export function timeAgo(d) {
  const s = Math.round((Date.now() - new Date(d).getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}
export const isoDate = (d = new Date()) => new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 10); // HK date

// ---------- status badges ----------
const STAGE = {
  ORDER_CREATED: 'order', RECEIVED_AT_WAREHOUSE: 'warehouse', STORED: 'warehouse', TRANSFER_IN_TRANSIT: 'warehouse',
  ASSIGNED: 'delivery', PICKED_UP: 'delivery', IN_TRANSIT: 'delivery', OUT_FOR_DELIVERY: 'delivery',
  DELIVERED: 'completed', RETURNED: 'neutral', CANCELLED: 'neutral', FAILED_DELIVERY: 'exception', RETURN_PENDING: 'exception',
};
export const stageOf = (code) => STAGE[code] || 'neutral';
export const statusBadge = (code, label) => html`<span class="badge ${stageOf(code)}">${label || code.replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase())}</span>`;

const ORDER_BADGE = {
  CREATED: ['order', 'Created'], PROCESSING: ['warehouse', 'Processing'], IN_DELIVERY: ['delivery', 'In delivery'],
  DELIVERED: ['completed', 'Delivered'], EXCEPTION: ['exception', 'Exception'], RETURNED: ['neutral', 'Returned'], CANCELLED: ['neutral', 'Cancelled'],
};
export const orderBadge = (s) => { const [c, l] = ORDER_BADGE[s] || ['neutral', s]; return html`<span class="badge ${c}">${l}</span>`; };

const GENERIC = {
  PAID: 'good', UNPAID: 'warn', VOID: 'neutral', OPEN: 'bad', RESOLVED: 'good',
  REQUESTED: 'warn', DRIVER_ASSIGNED: 'delivery', IN_TRANSIT: 'delivery', RECEIVED: 'good', CANCELLED: 'neutral',
  ASSIGNED: 'delivery', PICKED_UP: 'delivery', OUT_FOR_DELIVERY: 'delivery', DELIVERED: 'good', FAILED: 'bad',
  available: 'good', on_duty: 'delivery', off_duty: 'neutral', PENDING: 'warn', COMPLETED: 'good',
  HIGH: 'bad', MEDIUM: 'warn', LOW: 'neutral', NORMAL: 'delivery', TODO: 'neutral', IN_PROGRESS: 'delivery', DONE: 'good',
};
export const badge = (s, label) => html`<span class="badge ${GENERIC[s] || 'neutral'}">${label || String(s).replace(/_/g, ' ').toLowerCase().replace(/^\w/, (c) => c.toUpperCase())}</span>`;

// ---------- feedback ----------
export function toast(message, type = 'info', ms = 4000) {
  let box = document.querySelector('.toasts');
  if (!box) { box = document.createElement('div'); box.className = 'toasts'; box.setAttribute('role', 'status'); document.body.appendChild(box); }
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  box.appendChild(el);
  setTimeout(() => el.remove(), ms);
}

export const loading = () => html`<div class="loading-row"><div class="spinner" aria-label="Loading"></div></div>`;
export const empty = (msg, icon = '📭') => html`<div class="empty"><span class="big">${icon}</span>${msg}</div>`;
export const errorBox = (err) => html`<div class="alert error">${err.message || err}</div>`;

/** Opens a modal; content is html``. Resolves with the value passed to close(). */
export function modal(title, content, { onMount } = {}) {
  return new Promise((resolve) => {
    const back = document.createElement('div');
    back.className = 'modal-backdrop';
    back.innerHTML = html`<div class="modal" role="dialog" aria-modal="true" aria-label="${title}"><h2>${title}</h2>${content}</div>`.s;
    document.body.appendChild(back);
    const close = (v) => { back.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
    const onKey = (e) => { if (e.key === 'Escape') close(null); };
    document.addEventListener('keydown', onKey);
    back.addEventListener('click', (e) => { if (e.target === back || e.target.closest('[data-close]')) close(null); });
    onMount?.(back.querySelector('.modal'), close);
    back.querySelector('input, select, textarea, button')?.focus();
  });
}

export async function confirmDialog(title, message, { confirmText = 'Confirm', danger = false } = {}) {
  return modal(title, html`<p>${message}</p><div class="btn-row"><button class="btn" data-close>Cancel</button>
    <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-ok>${confirmText}</button></div>`, {
    onMount: (m, close) => m.querySelector('[data-ok]').addEventListener('click', () => close(true)),
  });
}

// ---------- forms ----------
export function formData(form) {
  const out = {};
  for (const el of form.elements) {
    if (!el.name || el.disabled) continue;
    if (el.type === 'checkbox') out[el.name] = el.checked;
    else if (el.type === 'radio') { if (el.checked) out[el.name] = el.value; }
    else out[el.name] = el.value;
  }
  return out;
}

export function clearErrors(form) {
  form.querySelectorAll('.field.invalid').forEach((f) => f.classList.remove('invalid'));
  form.querySelectorAll('.field-error').forEach((e) => { e.textContent = ''; });
  form.querySelector('.form-alert')?.remove();
}

/** Maps API validation details { field: message } onto inputs named field. */
export function showErrors(form, err) {
  clearErrors(form);
  const details = err.details && typeof err.details === 'object' ? err.details : {};
  let shown = 0;
  for (const [name, msg] of Object.entries(details)) {
    if (typeof msg !== 'string') continue;
    const input = form.querySelector(`[name="${CSS.escape(name)}"]`);
    const field = input?.closest('.field');
    if (field) {
      field.classList.add('invalid');
      let e = field.querySelector('.field-error');
      if (!e) { e = document.createElement('div'); e.className = 'field-error'; field.appendChild(e); }
      e.textContent = msg;
      shown++;
    }
  }
  const alert = document.createElement('div');
  alert.className = 'alert error form-alert';
  alert.textContent = err.message + (shown === 0 && Object.keys(details).length ? ` (${Object.values(details).filter((v) => typeof v === 'string').join(' ')})` : '');
  form.prepend(alert);
  form.querySelector('.field.invalid input, .field.invalid select, .field.invalid textarea')?.focus();
}

/** Disables a button while an async action runs; shows success/error toasts. */
export async function busy(btn, fn, successMsg) {
  const label = btn?.innerHTML;
  if (btn) { btn.disabled = true; btn.innerHTML = 'Working…'; }
  try {
    const r = await fn();
    if (successMsg) toast(successMsg, 'success');
    return r;
  } catch (err) {
    toast(err.message, 'error', 6000);
    throw err;
  } finally {
    if (btn && btn.isConnected) { btn.disabled = false; btn.innerHTML = label; }
  }
}

export const field = (label, input, { req = false, help = '', cls = '' } = {}) =>
  html`<div class="field ${cls}"><label>${label}${req ? raw(' <span class="req">*</span>') : ''}</label>${input}${help ? html`<div class="help">${help}</div>` : ''}<div class="field-error"></div></div>`;

export const options = (items, selected, { valueKey = 'id', labelKey = 'name', placeholder } = {}) => html`
  ${placeholder !== undefined ? html`<option value="">${placeholder}</option>` : ''}
  ${items.map((it) => html`<option value="${it[valueKey]}" ${String(it[valueKey]) === String(selected ?? '') ? raw('selected') : ''}>${typeof labelKey === 'function' ? labelKey(it) : it[labelKey]}</option>`)}`;

export function stat(label, value, { tone = '', hint = '', href } = {}) {
  const inner = html`<div class="label">${label}</div><div class="value">${value}</div>${hint ? html`<div class="hint">${hint}</div>` : ''}`;
  return href ? html`<a class="stat ${tone}" href="${href}">${inner}</a>` : html`<div class="stat ${tone}">${inner}</div>`;
}

export function table(columns, rows, { emptyMsg = 'No records found.', onRow } = {}) {
  if (!rows.length) return empty(emptyMsg);
  return html`<div class="table-wrap"><table>
    <thead><tr>${columns.map((c) => html`<th class="${c.num ? 'num' : ''}">${c.label}</th>`)}</tr></thead>
    <tbody>${rows.map((r, i) => html`<tr ${onRow ? raw(`class="clickable" data-row="${i}" tabindex="0"`) : ''}>${columns.map((c) => html`<td class="${c.num ? 'num' : ''} ${c.cls || ''}">${c.render ? c.render(r) : r[c.key] ?? '—'}</td>`)}</tr>`)}</tbody>
  </table></div>`;
}

/** Makes table rows clickable (onRow from table()). */
export function bindRows(root, rows, fn) {
  root.querySelectorAll('tr[data-row]').forEach((tr) => {
    const go = (e) => { if (!e.target.closest('a, button, input, select')) fn(rows[Number(tr.dataset.row)]); };
    tr.addEventListener('click', go);
    tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(e); });
  });
}

export const mapsLink = (address) => `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(address + ', Hong Kong')}`;
