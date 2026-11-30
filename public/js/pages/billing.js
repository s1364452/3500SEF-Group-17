import { api } from '../api.js';
import { html, raw, table, bindRows, stat, badge, fmtDate, fmtDateTime, fmtMoney, toast, busy, formData, showErrors, confirmDialog } from '../ui.js';
import { navigate } from '../app.js';

export async function list(ctx) {
  const { view, user, query } = ctx;
  const status = query.get('status') || '';
  const isFinance = user.role === 'finance';
  const staff = user.role !== 'customer';
  const [{ bills, summary }, unbilled] = await Promise.all([
    api.get(`/billing/bills${status ? `?status=${status}` : ''}`),
    staff ? api.get('/billing/unbilled') : Promise.resolve({ orders: [] }),
  ]);
  view.innerHTML = html`
    <div class="page-head"><div><h2>${staff ? 'Billing & invoices' : 'My invoices'}</h2><p>${staff ? 'Review delivery charges and billing status.' : 'Invoices are issued automatically once a delivery is completed.'}</p></div>
      ${staff ? html`<a class="btn" href="#/billing/pricing">⚙ Pricing rules</a>` : ''}</div>
    ${summary ? html`<div class="grid grid-4" style="margin-bottom:1rem">
      ${stat('Invoices', summary.invoices)}
      ${stat('Total billed', fmtMoney(summary.billed), { tone: 'accent' })}
      ${stat('Collected', fmtMoney(summary.paid), { tone: 'good' })}
      ${stat('Outstanding', fmtMoney(summary.outstanding), { tone: 'warn', hint: `${summary.overdue || 0} overdue` })}
    </div>` : ''}
    <div class="card">
      <div class="tabs">${[['', 'All'], ['UNPAID', 'Unpaid'], ['PAID', 'Paid'], ['VOID', 'Void']].map(([v, l]) => html`<button data-s="${v}" class="${v === status ? 'active' : ''}">${l}</button>`)}</div>
      <div id="bills"></div>
    </div>
    ${staff ? html`<div class="card"><div class="card-head"><h3>Orders without an invoice (${unbilled.orders.length})</h3><span class="card-sub">Invoices are created automatically on completion; generate early for account customers.</span></div>
      ${table([
        { label: 'Order', render: (o) => html`<a href="#/orders/${o.id}">${o.order_number}</a>` },
        { label: 'Customer', key: 'customer_name' },
        { label: 'Status', render: (o) => badge(o.status) },
        { label: 'Created', render: (o) => fmtDate(o.created_at) },
        { label: '', render: (o) => html`<button class="btn btn-sm" data-gen="${o.id}">Generate invoice</button>` },
      ], unbilled.orders, { emptyMsg: 'Every active order has an invoice.' })}</div>` : ''}`.s;
  const box = view.querySelector('#bills');
  box.innerHTML = table([
    { label: 'Invoice', render: (b) => html`<a href="#/billing/${b.id}"><strong>${b.invoice_number}</strong></a><div class="small muted">${b.order_number}</div>` },
    ...(staff ? [{ label: 'Customer', render: (b) => html`${b.customer_name}<div class="small muted">${b.company_name || ''}</div>` }] : []),
    { label: 'Issued', render: (b) => fmtDate(b.issued_at) },
    { label: 'Due', render: (b) => fmtDate(b.due_date) },
    { label: 'Total', render: (b) => fmtMoney(b.total), num: true },
    { label: 'Status', render: (b) => badge(b.status) },
    ...(isFinance ? [{ label: '', render: (b) => b.status === 'VOID' ? '' : html`<button class="btn btn-sm ${b.status === 'PAID' ? '' : 'btn-success'}" data-mark="${b.id}" data-to="${b.status === 'PAID' ? 'UNPAID' : 'PAID'}">Mark ${b.status === 'PAID' ? 'unpaid' : 'paid'}</button>` }] : []),
  ], bills, { emptyMsg: 'No invoices yet.', onRow: true }).s;
  bindRows(box, bills, (b) => navigate(`#/billing/${b.id}`));
  view.querySelectorAll('[data-s]').forEach((b) => b.addEventListener('click', () => navigate(`#/billing${b.dataset.s ? '?status=' + b.dataset.s : ''}`)));
  view.onclick = async (e) => {
    const d = e.target.dataset;
    if (d.mark) await busy(e.target, () => api.post(`/billing/bills/${d.mark}/status`, { status: d.to }), `Invoice marked ${d.to.toLowerCase()}.`).then(() => list(ctx)).catch(() => {});
    if (d.gen) await busy(e.target, () => api.post(`/billing/orders/${d.gen}/generate`), 'Invoice generated.').then((r) => navigate(`#/billing/${r.bill_id}`)).catch(() => {});
  };
}

export async function detail(ctx) {
  const { view, params, user, setTitle } = ctx;
  const { bill: b, items, order: o, packages } = await api.get(`/billing/bills/${params.id}`);
  setTitle(`Invoice ${b.invoice_number}`);
  const isFinance = user.role === 'finance';
  view.innerHTML = html`
    <div class="page-head no-print"><div><a href="#/billing" class="small">← All invoices</a></div>
      <div class="btn-row">
        <button class="btn" data-act="print">🖶 Print</button>
        ${isFinance && b.status !== 'VOID' ? html`<button class="btn ${b.status === 'PAID' ? '' : 'btn-success'}" data-act="${b.status === 'PAID' ? 'UNPAID' : 'PAID'}">Mark ${b.status === 'PAID' ? 'unpaid' : 'paid'}</button>` : ''}
        ${isFinance && b.status === 'UNPAID' ? html`<button class="btn" data-act="recalc">↻ Recalculate</button><button class="btn btn-danger" data-act="VOID">Void</button>` : ''}
      </div></div>
    <div class="card">
      <div class="invoice-head">
        <div><div class="brand" style="border:0;padding:0"><div class="brand-mark">LMS</div><div><div class="brand-name">LMS Logistics (Demo)</div><div class="small muted">12/F Logistics Tower, Kwun Tong, Hong Kong</div></div></div></div>
        <div class="right"><h2 class="mono">${b.invoice_number}</h2>${badge(b.status)}
          <div class="small muted" style="margin-top:.4rem">Issued ${fmtDate(b.issued_at)} · Due ${fmtDate(b.due_date)}${b.paid_at ? ` · Paid ${fmtDateTime(b.paid_at)}` : ''}</div></div>
      </div>
      <hr>
      <div class="grid grid-3 small">
        <div><div class="card-sub">Bill to</div><strong>${b.customer_name}</strong>${b.company_name ? html`<br>${b.company_name}` : ''}<br>${b.customer_email}</div>
        <div><div class="card-sub">Shipment</div>${user.role === 'customer' || user.role === 'manager' || user.role === 'finance' ? html`<a href="#/orders/${o.id}">${o.order_number}</a>` : o.order_number}<br>${o.pickup_zone_name} → ${o.delivery_zone_name}<br>${o.service_level === 'express' ? 'Express' : 'Standard'} service</div>
        <div><div class="card-sub">Packages</div>${packages.map((p) => html`<div class="mono">${p.tracking_number}</div><div class="muted">${p.weight_kg} kg · ${p.length_cm}×${p.width_cm}×${p.height_cm} cm</div>`)}</div>
      </div>
      <div class="table-wrap" style="margin-top:1.2rem"><table>
        <thead><tr><th>#</th><th>Description</th><th class="num">Qty</th><th class="num">Unit</th><th class="num">Amount</th></tr></thead>
        <tbody>
          ${items.map((it) => html`<tr><td>${it.line_no}</td><td>${it.description}</td><td class="num">${Number(it.quantity)}</td><td class="num">${fmtMoney(it.unit_price)}</td><td class="num">${fmtMoney(it.amount)}</td></tr>`)}
          <tr><td></td><td colspan="3">Delivery charges</td><td class="num">${fmtMoney(b.subtotal)}</td></tr>
          <tr><td></td><td colspan="3">Surcharges & fees</td><td class="num">${fmtMoney(b.surcharges)}</td></tr>
          <tr class="invoice-total"><td></td><td colspan="3">Total (HKD)</td><td class="num">${fmtMoney(b.total)}</td></tr>
        </tbody></table></div>
      <p class="help" style="margin-top:.8rem">Demonstration pricing for a university project — not real commercial rates. No payment gateway is connected.</p>
    </div>`.s;
  view.onclick = async (e) => {
    const act = e.target.dataset.act;
    if (!act) return;
    if (act === 'print') return window.print();
    if (act === 'recalc') return busy(e.target, () => api.post(`/billing/orders/${o.id}/generate`), 'Invoice recalculated with current rates.').then(() => detail(ctx)).catch(() => {});
    if (act === 'VOID' && !(await confirmDialog('Void invoice', 'A void invoice cannot be changed again.', { danger: true, confirmText: 'Void invoice' }))) return;
    await busy(e.target, () => api.post(`/billing/bills/${b.id}/status`, { status: act }), `Invoice marked ${act.toLowerCase()}.`).then(() => detail(ctx)).catch(() => {});
  };
}

export async function pricing(ctx) {
  const { view, user } = ctx;
  const { zones, settings } = await api.get('/billing/pricing');
  const edit = user.role === 'finance';
  const dis = edit ? '' : raw('disabled');
  view.innerHTML = html`
    <div class="alert info">Demonstration pricing only. Per package: <strong>zone base fee</strong> (includes 1 kg) + <strong>per-kg fee</strong> × (chargeable kg − 1). Chargeable weight = max(actual, L×W×H ÷ divisor), rounded up to 0.5 kg. Then cross-zone, express, fragile and insurance fees; fuel surcharge applies to the subtotal.</div>
    <form id="pf" novalidate>
      <div class="grid grid-2">
        <div class="card"><h3>Delivery zones</h3><div class="table-wrap"><table>
          <thead><tr><th>Zone</th><th>Base fee (HK$)</th><th>Per kg (HK$)</th><th>Transit days</th></tr></thead>
          <tbody>${zones.map((z, i) => html`<tr><td>${z.name}<input type="hidden" name="zones.${i}.id" value="${z.id}"></td>
            <td><input name="zones.${i}.base_fee" type="number" step="0.5" min="0" value="${z.base_fee}" ${dis}></td>
            <td><input name="zones.${i}.per_kg_fee" type="number" step="0.5" min="0" value="${z.per_kg_fee}" ${dis}></td>
            <td><input name="zones.${i}.transit_days" type="number" step="1" min="0" value="${z.transit_days}" ${dis}></td></tr>`)}</tbody></table></div></div>
        <div class="card"><h3>Surcharges & settings</h3><div class="stack">
          ${settings.map((s) => html`<div class="field"><label>${s.label}</label><input name="settings.${s.setting_key}" type="number" step="any" min="0" value="${Number(s.value)}" ${dis}><div class="field-error"></div></div>`)}
        </div></div>
      </div>
      ${edit ? html`<div class="btn-row" style="margin-top:1rem"><button class="btn btn-primary">Save pricing rules</button><span class="help">Changes apply to new quotes and unpaid invoices when recalculated.</span></div>` : html`<p class="help">Only Finance staff can change pricing.</p>`}
    </form>`.s;
  view.querySelector('#pf').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = { zones: [], settings: {} };
    for (const [k, v] of Object.entries(formData(e.target))) {
      const z = k.match(/^zones\.(\d+)\.(.+)$/);
      if (z) (body.zones[z[1]] ||= {})[z[2]] = v;
      else if (k.startsWith('settings.')) body.settings[k.slice(9)] = v;
    }
    try { await api.put('/billing/pricing', body); toast('Pricing rules saved.', 'success'); }
    catch (err) { showErrors(e.target, err); }
  });
}
