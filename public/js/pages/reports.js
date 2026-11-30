import { api } from '../api.js';
import { html, stat, table, badge, fmtMoney, isoDate } from '../ui.js';

export async function page({ view }) {
  const r = await api.get('/reports/summary');
  const t = r.totals;
  // last 14 days including days with zero orders
  const days = [];
  for (let i = 13; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000);
    const key = isoDate(d);
    const row = r.daily.find((x) => isoDate(new Date(x.day)) === key || String(x.day).slice(0, 10) === key);
    days.push({ label: key.slice(8), full: key, n: row ? Number(row.orders) : 0 });
  }
  const maxDay = Math.max(1, ...days.map((d) => d.n));
  const maxStatus = Math.max(1, ...r.byStatus.map((s) => Number(s.count)));
  const maxZone = Math.max(1, ...r.byZone.map((z) => Number(z.orders)));
  view.innerHTML = html`
    <div class="grid grid-4">
      ${stat('Total orders', t.total_orders, { tone: 'accent' })}
      ${stat('Pending deliveries', t.pending_deliveries)}
      ${stat('Completed deliveries', t.completed_deliveries, { tone: 'good' })}
      ${stat('Failed attempts', t.failed_attempts, { tone: 'bad', hint: t.success_rate != null ? `${t.success_rate}% attempt success rate` : '' })}
    </div>
    <div class="grid grid-4" style="margin-top:1rem">
      ${stat('Revenue billed', fmtMoney(r.revenue.billed))}
      ${stat('Collected', fmtMoney(r.revenue.collected), { tone: 'good' })}
      ${stat('Outstanding', fmtMoney(r.revenue.outstanding), { tone: 'warn' })}
      ${stat('Returned parcels', t.returned)}
    </div>
    <div class="grid grid-2" style="margin-top:1rem">
      <div class="card"><h3>Orders per day (last 14 days)</h3>
        <div class="chart-bars">${days.map((d) => html`<div class="col" title="${d.full}: ${d.n} orders"><span class="v">${d.n || ''}</span><span class="b" style="height:${(100 * d.n) / maxDay}%"></span><span>${d.label}</span></div>`)}</div></div>
      <div class="card"><h3>Packages by status</h3>
        ${r.byStatus.map((s) => html`<div class="hbar-row"><span class="small">${s.label}</span><div class="bar ${s.stage === 'exception' ? 'hot' : ''}"><span style="width:${(100 * s.count) / maxStatus}%"></span></div><span class="small right">${s.count}</span></div>`)}</div>
      <div class="card"><h3>Warehouse occupancy</h3>
        ${r.warehouses.map((w) => { const p = w.capacity ? Math.round((100 * w.occupied) / w.capacity) : 0; return html`<div class="hbar-row"><span class="small">${w.name}</span><div class="bar ${p > 85 ? 'hot' : ''}"><span style="width:${p}%"></span></div><span class="small right">${p}%</span></div>`; })}
        <p class="help">Occupied storage places ÷ active storage places.</p></div>
      <div class="card"><h3>Orders by delivery zone</h3>
        ${r.byZone.map((z) => html`<div class="hbar-row"><span class="small">${z.name}</span><div class="bar"><span style="width:${(100 * z.orders) / maxZone}%"></span></div><span class="small right">${z.orders}</span></div>`)}</div>
    </div>
    <div class="grid grid-2" style="margin-top:1rem">
      <div class="card"><h3>Driver delivery counts</h3>${table([
        { label: 'Driver', render: (d) => html`${d.full_name}<div class="small muted">${d.vehicle_plate}</div>` },
        { label: 'Status', render: (d) => badge(d.availability) },
        { label: 'Delivered', render: (d) => Number(d.delivered || 0), num: true },
        { label: 'Failed', render: (d) => Number(d.failed || 0), num: true },
        { label: 'Active', render: (d) => Number(d.active || 0), num: true },
      ], r.drivers)}</div>
      <div class="card"><h3>Top failure reasons</h3>${table([
        { label: 'Reason', key: 'reason' }, { label: 'Count', key: 'count', num: true },
      ], r.failureReasons, { emptyMsg: 'No failed deliveries.' })}</div>
    </div>`.s;
}
