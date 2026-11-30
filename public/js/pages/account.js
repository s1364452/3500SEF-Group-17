import { api } from '../api.js';
import { html, field, options, formData, showErrors, toast, empty, timeAgo, fmtDateTime, badge, fmtDate, busy } from '../ui.js';
import { state, refreshUnread, navigate } from '../app.js';

export async function notifications(ctx) {
  const { view } = ctx;
  const { notifications: items, unread } = await api.get('/notifications');
  view.innerHTML = html`<div class="card">
    <div class="card-head"><h3>Notifications</h3><div class="btn-row"><span class="card-sub">${unread} unread</span>${unread ? html`<button class="btn btn-sm" id="all">Mark all as read</button>` : ''}</div></div>
    ${items.length ? html`<div>${items.map((n) => html`<div class="notif" data-id="${n.id}" data-link="${n.link || ''}" style="display:flex;gap:.8rem;padding:.8rem .4rem;border-bottom:1px solid var(--border);cursor:${n.link ? 'pointer' : 'default'};${n.is_read ? 'opacity:.65' : ''}">
        <span style="width:8px;height:8px;margin-top:.45rem;border-radius:50%;flex:none;background:${n.is_read ? 'transparent' : 'var(--cyan)'}"></span>
        <div style="flex:1"><div><strong>${n.title}</strong></div><div class="small" style="color:var(--text-2)">${n.message}</div></div>
        <div class="small muted nowrap" title="${fmtDateTime(n.created_at)}">${timeAgo(n.created_at)}</div></div>`)}</div>` : empty('You have no notifications yet.', '🔔')}
  </div>`.s;
  view.querySelector('#all')?.addEventListener('click', async (e) => {
    await busy(e.target, () => api.post('/notifications/read-all'), 'All notifications marked as read.').catch(() => {});
    await refreshUnread(); notifications(ctx);
  });
  view.onclick = async (e) => {
    const row = e.target.closest('.notif');
    if (!row) return;
    try { await api.post(`/notifications/${row.dataset.id}/read`); } catch { /* ignore */ }
    await refreshUnread();
    if (row.dataset.link) navigate(row.dataset.link); else notifications(ctx);
  };
}

export async function settings(ctx) {
  const { view, meta } = ctx;
  const { user: u } = await api.get('/auth/me');
  const isCustomer = u.role === 'customer';
  view.innerHTML = html`<div class="grid grid-2">
    <div class="card"><h3>Profile</h3>
      <dl class="kv small" style="margin-bottom:1rem"><dt>Email</dt><dd>${u.email}</dd><dt>Role</dt><dd>${badge('NORMAL', u.role)}</dd>
        ${u.warehouse_name ? html`<dt>Warehouse</dt><dd>${u.warehouse_name}</dd>` : ''}
        ${u.driver_id ? html`<dt>Vehicle</dt><dd>${u.vehicle_plate} · ${u.vehicle_type.replace('_', ' ')} · licence ${u.license_number}</dd>` : ''}
        <dt>Member since</dt><dd>${fmtDate(u.created_at)}</dd><dt>Last login</dt><dd>${fmtDateTime(u.last_login_at)}</dd></dl>
      <form id="pf" class="stack" novalidate>
        ${field('Full name', html`<input name="full_name" value="${u.full_name}">`, { req: true })}
        ${field('Phone', html`<input name="phone" value="${u.phone || ''}">`, { req: true })}
        ${isCustomer ? html`
          ${field('Company', html`<input name="company_name" value="${u.company_name || ''}">`)}
          ${field('Default pickup address', html`<input name="default_address" value="${u.default_address || ''}">`)}
          ${field('Default zone', html`<select name="default_zone_id">${options(meta.zones, u.default_zone_id, { placeholder: '— none —' })}</select>`)}` : ''}
        <button class="btn btn-primary">Save profile</button>
      </form></div>
    <div class="card"><h3>Change password</h3>
      <form id="pw" class="stack" novalidate>
        ${field('Current password', html`<input type="password" name="current_password" autocomplete="current-password">`, { req: true })}
        ${field('New password', html`<input type="password" name="new_password" autocomplete="new-password">`, { req: true, help: 'At least 8 characters with a letter and a number.' })}
        ${field('Confirm new password', html`<input type="password" name="confirm" autocomplete="new-password">`, { req: true })}
        <button class="btn">Change password</button>
      </form>
      <hr><p class="small muted">Passwords are stored as bcrypt hashes. Sessions expire after 12 hours.</p></div>
  </div>`.s;
  view.querySelector('#pf').addEventListener('submit', async (e) => {
    e.preventDefault();
    try { const r = await api.put('/auth/me', formData(e.target)); state.user = r.user; toast('Profile saved.', 'success'); }
    catch (err) { showErrors(e.target, err); }
  });
  view.querySelector('#pw').addEventListener('submit', async (e) => {
    e.preventDefault();
    const d = formData(e.target);
    if (d.new_password !== d.confirm) return showErrors(e.target, { message: 'Passwords do not match.', details: { confirm: 'Passwords do not match.' } });
    try { await api.put('/auth/me/password', d); toast('Password changed.', 'success'); e.target.reset(); }
    catch (err) { showErrors(e.target, err); }
  });
}

/** "Task bar" for staff: tasks assigned by the manager. */
export async function myTasks(ctx) {
  const { view } = ctx;
  const { tasks } = await api.get('/tasks');
  const next = { TODO: ['IN_PROGRESS', 'Start'], IN_PROGRESS: ['DONE', 'Mark done'], DONE: ['TODO', 'Reopen'] };
  view.innerHTML = html`<div class="card"><div class="card-head"><h3>My tasks</h3><span class="card-sub">Assigned by the logistics manager</span></div>
    ${tasks.length ? tasks.map((t) => html`<div class="kan-card prio-${t.priority}">
      <div class="card-head" style="margin:0"><div class="t">${t.title}</div><div>${badge(t.priority)} ${badge(t.status)}</div></div>
      ${t.description ? html`<div class="small muted">${t.description}</div>` : ''}
      <div class="small muted" style="margin:.3rem 0">${t.due_date ? `Due ${fmtDate(t.due_date)} · ` : ''}from ${t.created_by_name}</div>
      <button class="btn btn-sm" data-id="${t.id}" data-to="${next[t.status][0]}">${next[t.status][1]}</button></div>`) : empty('No tasks assigned to you.', '▦')}</div>`.s;
  view.onclick = async (e) => {
    const { id, to } = e.target.dataset;
    if (id) await busy(e.target, () => api.put(`/tasks/${id}`, { status: to }), 'Task updated.').then(() => myTasks(ctx)).catch(() => {});
  };
}
