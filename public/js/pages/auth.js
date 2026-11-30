import { api } from '../api.js';
import { html, field, formData, showErrors, clearErrors, options, toast } from '../ui.js';
import { onLogin, state } from '../app.js';

const DEMO = [
  ['customer@lms.demo', 'Customer'],
  ['warehouse@lms.demo', 'Warehouse staff'],
  ['manager@lms.demo', 'Logistics manager'],
  ['driver@lms.demo', 'Driver'],
  ['finance@lms.demo', 'Finance'],
  ['driver2@lms.demo', 'Driver 2'],
];

const hero = () => html`<section class="auth-hero">
  <div class="brand-sub" style="margin-bottom:.5rem">COMP 3500SEF · Group 17</div>
  <h1>Logistics Management System</h1>
  <p class="lead">One clear view from order to delivery — orders, warehouses, drivers, tracking and billing in a single platform.</p>
  <ul>
    <li>Place orders and track parcels in real time</li>
    <li>Warehouse check-in, storage and transfers</li>
    <li>Driver assignment, proof of delivery and returns</li>
    <li>Automatic itemised billing</li>
  </ul>
  <p><a class="btn" href="#/track">⌖ Track a parcel without logging in</a></p>
</section>`;

export async function login({ view }) {
  view.innerHTML = html`<div class="auth-wrap">${hero()}
    <section class="auth-panel"><div class="card auth-card">
      <h2>Sign in</h2>
      <p class="muted small">Use your account email and password.</p>
      <form id="login-form" novalidate>
        <div class="stack">
          ${field('Email', html`<input name="email" type="email" autocomplete="username" required>`, { req: true })}
          ${field('Password', html`<input name="password" type="password" autocomplete="current-password" required>`, { req: true })}
          <button class="btn btn-primary btn-block btn-lg" type="submit">Sign in</button>
        </div>
      </form>
      <p class="small" style="margin-top:1rem">New customer? <a href="#/register">Create an account</a></p>
      <hr>
      <div class="small muted">Demo accounts (password <code>Demo@1234</code>) — click to fill:</div>
      <div class="demo-list">${DEMO.map(([e, l]) => html`<button class="btn btn-ghost btn-sm" type="button" data-email="${e}"><strong>${l}</strong><br><span class="muted">${e}</span></button>`)}</div>
    </div></section></div>`.s;

  const form = view.querySelector('#login-form');
  view.querySelectorAll('[data-email]').forEach((b) => b.addEventListener('click', () => {
    form.email.value = b.dataset.email;
    form.password.value = 'Demo@1234';
    form.querySelector('button[type=submit]').focus();
  }));
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    clearErrors(form);
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const { user } = await api.post('/auth/login', formData(form));
      toast(`Welcome back, ${user.full_name}.`, 'success');
      await onLogin(user);
    } catch (err) {
      showErrors(form, err);
    } finally { btn.disabled = false; }
  });
}

export async function register({ view }) {
  const zones = state.meta.zones || [];
  view.innerHTML = html`<div class="auth-wrap">${hero()}
    <section class="auth-panel"><div class="card auth-card" style="width:min(560px,100%)">
      <h2>Create a customer account</h2>
      <p class="muted small">Staff accounts are created by the logistics manager.</p>
      <form id="reg-form" novalidate><div class="form-grid">
        ${field('Full name', html`<input name="full_name" autocomplete="name">`, { req: true, cls: 'full' })}
        ${field('Email', html`<input name="email" type="email" autocomplete="email">`, { req: true })}
        ${field('Phone', html`<input name="phone" type="tel" placeholder="9123 4567">`, { req: true })}
        ${field('Password', html`<input name="password" type="password" autocomplete="new-password">`, { req: true, help: 'At least 8 characters with a letter and a number.' })}
        ${field('Confirm password', html`<input name="confirm" type="password" autocomplete="new-password">`, { req: true })}
        ${field('Company (optional)', html`<input name="company_name">`)}
        ${field('Default zone', html`<select name="default_zone_id">${options(zones, '', { placeholder: '— optional —' })}</select>`)}
        ${field('Default pickup address (optional)', html`<input name="default_address">`, { cls: 'full' })}
        <div class="full"><button class="btn btn-primary btn-block btn-lg" type="submit">Create account</button></div>
      </div></form>
      <p class="small" style="margin-top:1rem">Already registered? <a href="#/login">Sign in</a></p>
    </div></section></div>`.s;
  const form = view.querySelector('#reg-form');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = formData(form);
    if (data.password !== data.confirm) {
      showErrors(form, { message: 'Passwords do not match.', details: { confirm: 'Passwords do not match.' } });
      return;
    }
    delete data.confirm;
    const btn = form.querySelector('button[type=submit]');
    btn.disabled = true;
    try {
      const { user } = await api.post('/auth/register', data);
      toast('Account created. Welcome!', 'success');
      await onLogin(user);
    } catch (err) {
      showErrors(form, err);
    } finally { btn.disabled = false; }
  });
}
