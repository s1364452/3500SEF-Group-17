# Logistics Management System (LMS) — COMP 3500SEF Group 17

A working web application that manages the logistics process from customer order to warehouse handling,
driver delivery, tracking and billing. It is built for a live classroom demonstration: everything is
stored in **MySQL**, every button calls a real REST endpoint, and permissions are enforced by the backend.

| Layer | Technology |
|---|---|
| Frontend | HTML5, CSS3, vanilla JavaScript (ES modules, no build step) — single-page app with hash routing |
| Backend | Node.js 20+ with Express 4, RESTful JSON API |
| Database | MySQL 8.4 (Docker Compose, or a local server without Docker) |
| Security | bcrypt password hashing, httpOnly SameSite session cookie stored as a SHA-256 hash in MySQL, role-based access control on every route |
| Tests | Node built-in test runner + Supertest (API), Playwright (browser end-to-end) |

Other documents:

- [`docs/DEMO.md`](docs/DEMO.md) — 3–5 minute presentation script, account by account
- [`docs/DESIGN.md`](docs/DESIGN.md) — architecture, data model, business rules, pricing, design decisions, known limitations

---

## 1. Quick start (macOS)

Prerequisites: **Node.js 20 or newer** (`node -v`) and **either** Docker Desktop / OrbStack **or** nothing else (see option B).

```bash
cd 3500SEF-Group-17
```

```bash
npm install
```

```bash
cp .env.example .env
```

### Start MySQL — option A: Docker (recommended)

```bash
npm run db:up
```

This runs `docker compose up -d mysql` (MySQL 8.4 on port 3306, user `lms` / `lms_dev_password`, databases `lms` and `lms_test`).
Wait about 20 seconds the first time, until `docker compose ps` shows the container as `healthy`.

### Start MySQL — option B: no Docker (local server inside the project folder)

```bash
npm run mysql:install
```

Downloads the official MySQL 8.4 tarball for Apple Silicon (~165 MB, from cdn.mysql.com) into the git-ignored
`.mysql-local/` folder, initialises it and creates the same user and databases as the Docker setup. No sudo needed.
After a reboot start it again with `npm run mysql:start`; stop it with `npm run mysql:stop`.

> Use only one option at a time — both listen on port 3306. If port 3306 is already taken, change `DB_PORT` in `.env`.

### Create the schema and load demo data

```bash
npm run db:reset
```

Drops all tables, runs every migration in `database/migrations/` and seeds the demonstration data. Takes about 2 seconds.
(Separately: `npm run db:migrate` applies only new migrations; `npm run db:seed` seeds an empty database.)

### Start the application

```bash
npm start
```

Open **http://localhost:3500**. (Use `npm run dev` to auto-restart on code changes. Change the port with `PORT` in `.env`.)

### Run the tests

```bash
npm test
```

API test suite (53 tests) against the separate `lms_test` database, which it wipes and re-seeds — your demo data is not touched.

```bash
npm run test:e2e
```

Browser test of the whole demonstration workflow (Playwright, headless). Screenshots go to `test-results/e2e/`.
If Playwright reports a missing browser, run `npx playwright install chromium` once. Watch it with `HEADED=1 npm run test:e2e`.

### Reset the demo before presenting

```bash
npm run db:reset
```

Run this before every presentation to return to the known demo state (the app can stay running; just log in again).
During a demo the **Logistics manager** can do the same from the website: *Dashboard → ↺ Reset demo data*
(confirmation required; everyone is signed out). Set `ALLOW_DEMO_RESET=false` in `.env` to hide/disable it on a shared server.

### Back up the database

```bash
npm run db:backup
```

Writes `backups/lms-<timestamp>.sql` (`mysqldump`). For daily automatic backups add a cron entry — see the comment in `scripts/backup-db.sh`.

---

## 2. Demo accounts

All demo accounts use the password **`Demo@1234`** (stored only as bcrypt hashes; change it with `DEMO_PASSWORD` in `.env` before `db:reset`).
The login page has one-click buttons that fill these in.

| Role | Email | Name | Notes |
|---|---|---|---|
| Customer | `customer@lms.demo` | Emily Tsang | Individual customer used in the live demo |
| Customer | `harbourbites@lms.demo` | Jason Lam | Harbour Bites Bakery Ltd (business account) |
| Customer | `gadgets@lms.demo` | Ivy Ho | Kowloon Gadget Store |
| Customer | `surfco@lms.demo` | Tommy Fung | Sai Kung Surf Co. |
| Logistics manager | `manager@lms.demo` | Grace Leung | Also performs the Delivery Planner role |
| Warehouse staff | `warehouse@lms.demo` | Ken Wong | Kwun Tong Central Hub (KTH) |
| Warehouse staff | `warehouse.tsingyi@lms.demo` | Mandy Lau | Tsing Yi Distribution Centre (TYD) |
| Warehouse staff | `warehouse.chaiwan@lms.demo` | Patrick Cheung | Chai Wan Island Depot (CWD) |
| Driver | `driver@lms.demo` | Chan Tai Man | Van LM 3821, based at Kwun Tong |
| Driver | `driver2@lms.demo` | Lee Siu Ming | Motorcycle MC 7714, based at Chai Wan |
| Driver | `driver3@lms.demo` | Wong Ka Ho | Light truck TK 2290, based at Tsing Yi |
| Driver | `driver4@lms.demo` | Ng Wing Sze | Off duty (cannot be assigned work) |
| Finance | `finance@lms.demo` | Fiona Yip | Invoices, payment status, pricing rules |

New customers can register from the login page. Staff accounts are seeded (there is no staff sign-up).

## 3. Demo data

`npm run db:reset` creates fictional Hong Kong data: 3 warehouses with 32 storage places each, 13 accounts and
about 24 orders spread over the last two weeks, with packages in every stage — awaiting drop-off, received, stored,
in transfer between warehouses, assigned, picked up, out for delivery, delivered (with signature proof), failed
and awaiting a manager decision, rejected and pending return, returned, and cancelled — plus invoices (paid and
unpaid), an accident report, a damage report, and operational tasks.

The seeder (`database/seed.js`) creates these by calling the **real REST API** with a simulated clock, so every record
went through the same validation and business rules as the live app and all histories are consistent.

## 4. Project structure

```
3500SEF-Group-17/
├── server.js                Start the HTTP server and listen on a port (npm start)
├── app.js                   Create the Express app, configure middleware and register routes
├── package.json             Project dependencies and commands
├── .env                     Database credentials and other settings (not committed — copy .env.example)
├── config/
│   ├── db.js                Create the MySQL connection pool (+ query / transaction helpers)
│   └── config.js            Read .env into one settings object
├── middleware/auth.js       sessions, requireAuth, requireRole (RBAC)
├── routes/                  REST endpoints: auth, orders, tracking, warehouse, deliveries, billing, packages, misc
├── services/                business logic: tracking state machine, delivery, pricing, billing, notifications
├── lib/                     errors, validation, ID generators
├── public/                  frontend served by Express
│   ├── index.html, css/styles.css, img/mesh.svg
│   └── js/                  app.js (router/layout), api.js, ui.js, pages/*.js (one file per role area)
├── database/
│   ├── migrations/          001_schema.sql, 002_reference_data.sql
│   ├── migrate.js, seed.js, reset.js
│   └── docker-init/         creates lms_test when the Docker container is first started
├── tests/api/               API tests (node:test + supertest)
├── tests/e2e/run-e2e.js     Playwright end-to-end demonstration test
├── scripts/                 mysql-local.sh (no-Docker MySQL), backup-db.sh, sql.sh (SQL prompt for the local server)
├── docs/                    DEMO.md, DESIGN.md
├── docker-compose.yml, .env.example
```

## 5. Main pages by role

| Role | Pages |
|---|---|
| Public | Login · Register · Parcel tracking (with receiver confirmation using the last 4 digits of the recipient phone) |
| Customer | Dashboard · Create order (live price estimate, multiple packages) · My orders (search/filter) · Order details (edit/cancel before processing) · Tracking · Invoices · Notifications · Account |
| Warehouse | Scan & check-in (arrival, storage place, dispatch, returns, exceptions, movement history) · Inventory with capacity heatmap · Transfers · My tasks |
| Driver (mobile-first) | My deliveries + transfer runs · Task details (Google Maps directions link, pickup, status updates, signature pad + photo proof, failed attempt/rejection) · History · Incident report |
| Manager | Operations dashboard · Assign drivers · Delivery monitor · Failed deliveries & returns · Orders · Package monitor · Warehouses (heatmap + storage management) · Transfers · Incidents · Task board · Reports · Billing · Activity log |
| Finance | Invoices (mark paid/unpaid/void, generate, recalculate) · Pricing rules editor · Reports · Orders |

## 6. Troubleshooting

| Problem | Fix |
|---|---|
| `Database is unavailable` / `ECONNREFUSED` | MySQL is not running: `npm run db:up` (Docker) or `npm run mysql:start` (local) |
| `Access denied for user 'lms'` | `.env` does not match the database. With Docker, if you changed passwords after the first start, run `docker compose down -v` then `npm run db:up` |
| Port 3306 or 3500 in use | Change `DB_PORT` / `PORT` in `.env` |
| `Refusing to run tests` | Run tests with `npm test` (it sets `NODE_ENV=test`) |
| Playwright: executable doesn't exist | `npx playwright install chromium` |
| Login shows "Too many failed login attempts" | Wait 15 minutes or restart the server (in-memory limiter) |
