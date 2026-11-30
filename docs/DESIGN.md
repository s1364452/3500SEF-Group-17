# LMS — Design, business rules and decisions

This document maps the implementation to the Group 17 presentation (`COMP 3500 SEF Presentation`) and records
the engineering decisions made where the presentation was silent or incomplete.

## 1. Architecture

A layered client–server architecture (Lecture 6: client–server + layered pattern), deliberately without
microservices or a frontend framework:

```
Browser (SPA: public/js)  ──HTTP/JSON──▶  Express REST API (routes/)
                                            │  middleware: security headers, session → req.user, requireRole(...)
                                            ▼
                                     Services (services/)              ◀── all business rules live here
                                     tracking state machine · delivery · pricing · billing · notifications
                                            │  mysql2 pool, explicit transactions, SELECT … FOR UPDATE
                                            ▼
                                        MySQL 8.4
```

- **Presentation layer** — one HTML page, ES-module pages per role area (`public/js/pages`). The UI hides
  actions a role cannot use, but that is cosmetic only.
- **API layer** — every route declares its roles with `requireRole(...)`; resource ownership (a customer's own
  order, a driver's own task) is checked again inside the handler. Unauthorised resource IDs return 404 to avoid
  leaking that they exist.
- **Service layer** — `transitionPackage()` is the only way a package status changes. It validates the
  transition against the state machine, updates the package, appends an immutable tracking event, recomputes
  the order status, creates the invoice when the order completes and notifies the customer — all in the
  caller's transaction.
- **Data layer** — normalised MySQL schema with foreign keys, unique keys, CHECK constraints and indexes.

## 2. Data model (from the class diagram)

| Class-diagram entity | Tables |
|---|---|
| User / Customer / Driver | `users` (role enum), `customers`, `drivers`, `sessions` |
| Order (Customer 1 → many) | `orders` |
| Package (Order 1 → many) | `packages` |
| Package update (Package 1 → many) | `tracking_events` (append-only history), `package_statuses` (status catalogue) |
| Warehouse / Storage place (1 → many; place 0..1 package) | `warehouses`, `storage_locations` (capacity; seeded as 1 package per place) |
| Warehouse move → package | `warehouse_transfers`, `inventory_movements` (check-in/store/relocate/check-out ledger) |
| Delivery → package | `deliveries`, `delivery_proofs`, `return_requests` |
| Bill (Order 1 → 0..1) | `bills` (UNIQUE order_id), `bill_items`, `delivery_zones`, `pricing_settings` |
| Supporting | `notifications`, `incident_reports`, `ops_tasks`, `audit_logs`, `id_sequences`, `schema_migrations` |

Statuses shown everywhere come from `package_statuses`. Tracking events are never updated or deleted, so the full
history survives every later status change.

## 3. Package state machine

```
ORDER_CREATED ──▶ RECEIVED_AT_WAREHOUSE ──▶ STORED ──▶ ASSIGNED ──▶ PICKED_UP ──▶ IN_TRANSIT ──▶ OUT_FOR_DELIVERY ──▶ DELIVERED
      │                 │      ▲               │  ▲         │                 └─────────────────────▶┘          │
      ▼                 ▼      │               │  └─────────┘ (unassign)                                       ▼
  CANCELLED     TRANSFER_IN_TRANSIT ◀──────────┘                                                       FAILED_DELIVERY
                                                │                                                       │        │
                                                └──────────────────────▶ RETURN_PENDING ◀───────────────┘        │
                                                                              │              ASSIGNED (redelivery)┘
    (cancelling an assignment returns the parcel to STORED, or to FAILED_DELIVERY if it was a redelivery)
                                                                              ▼
                                                                           RETURNED
```

Any other transition is rejected with HTTP 409 and a message naming the current and requested status.

## 4. Business rules (all enforced in the backend)

| # | Rule | Where |
|---|---|---|
| 1 | Order numbers (`ORD-YYYY-NNNNNN`) and tracking numbers (`HK` + 6-digit sequence + 3 random digits + `LM`) are unique: generated from a locked sequence table and protected by UNIQUE indexes | `lib/ids.js` |
| 2 | Orders need sender, recipient, pickup/delivery address and zone, and 1–10 packages with weight 0.1–70 kg and dimensions 1–200 cm | `routes/orders.js` |
| 3 | Customers may edit or cancel an order only before the warehouse receives it; managers may edit contact/address details until delivery starts; service level and pickup zone lock after receipt | `routes/orders.js` |
| 4 | Arrival must be recorded before a package is stored | `warehouse.js storeAt()` |
| 5 | A storage place must belong to the package's current warehouse, be active and have free capacity | `warehouse.js storeAt()` |
| 6 | Transfers record origin and destination; destination ≠ origin; one open transfer per package; a driver must be assigned before dispatch; only the assigned driver can confirm pickup; arrival must be scanned at the destination; the package's location changes only on arrival | `warehouse.js` |
| 7 | Only stored packages (not in an open transfer) or failed packages can be assigned; off-duty drivers cannot be assigned; scheduled date cannot be in the past | `deliveries.js /assign` |
| 8 | A package cannot be delivered before it is assigned, picked up (dispatched) and out for delivery | state machine + `/deliver` |
| 9 | Drivers can view and update only their own tasks | `assertOwnTask()` |
| 10 | Delivery confirmation requires the receiver's name and a signature or photo; the proof and timestamp are saved | `/deliver` |
| 11 | A failed or rejected delivery is never marked completed; the parcel returns to the origin depot | `failDelivery()` |
| 12 | A rejection immediately starts "Process a Return"; a 3rd failed attempt also starts a return automatically; otherwise the manager chooses redelivery or return | `failDelivery()` |
| 13 | The invoice is created automatically when every package in the order is delivered or returned (activity diagram); Finance may generate it earlier; paid or void invoices are never recalculated | `tracking.js`, `billing.js` |
| 14 | Billing uses integer cents so line items always add up exactly to the total | `pricing.js` |
| 15 | Receipt can be confirmed only after delivery, once, by the order owner or by a receiver who knows the last 4 digits of the recipient phone (5 attempts per 15 min) | `routes/tracking.js` |
| 16 | Drivers become `on_duty` while they have open tasks and `available` when they have none (unless off duty) | `refreshDriverAvailability()` |

## 5. Demonstration pricing (configurable; not real commercial rates)

Per package: **zone base fee** (includes the first 1 kg) + **zone per-kg fee × (chargeable kg − 1)**.
Chargeable weight = max(actual weight, L×W×H ÷ 5000), rounded up to the next 0.5 kg.

| Zone | Base fee | Per extra kg | Transit (working days) |
|---|---|---|---|
| Hong Kong Island | HK$38 | HK$6 | 2 |
| Kowloon | HK$35 | HK$5 | 2 |
| New Territories | HK$45 | HK$7 | 3 |
| Outlying Islands | HK$80 | HK$10 | 4 |

Plus: cross-zone fee HK$15 per package when pickup zone ≠ delivery zone · fragile handling HK$20 · insurance 1 %
of declared value · express +50 % of delivery charges · fuel surcharge 5 % of the subtotal. Invoices are due in
14 days. Finance staff can change every value on the *Pricing rules* page; unpaid invoices can be recalculated.

Worked example (also a unit test): Kowloon → HK Island, express, 2.2 kg fragile parcel declared at HK$1,000:
delivery 38 + 6 × 1.5 = 47.00; fragile 20.00; insurance 10.00; cross-zone 15.00; express 23.50; subtotal 115.50;
fuel 5.78; **total HK$121.28**.

The estimated delivery date is the order date plus the zone's transit days (express: 1 working day; Sundays
skipped). It is always labelled as an estimate.

## 6. Decisions where the presentation was incomplete

| Topic | Decision |
|---|---|
| How parcels reach the first warehouse | The customer drops the parcel off (or a courier brings it); the first recorded scan is "Received at Warehouse". First-mile pickup scheduling is out of scope. |
| Delivery Planner vs Manager | The Logistics Manager account performs the Delivery Planner role (assigning drivers to deliveries and to transfer runs). Warehouse staff may also pick a transfer driver when requesting a move. |
| "Warehouse Manager" in the UI design slide | Implemented as the Logistics Manager's *Warehouses* page (capacity heatmap + storage management) and *Task board*. |
| Storage place capacity | The class diagram says a storage place holds 0..1 package, so every seeded place has capacity 1. The schema keeps a `capacity` column so bulk areas can be added. |
| Receiver role | Handled by the customer account (owner) and by a public, phone-verified "Confirm receipt" box on the tracking page; receivers do not need accounts. |
| Bills | One bill per order (class diagram 0..1). Created at completion per the activity diagram; customers see a live estimate before that. Returned shipments are also billed. |
| Failed parcel location | After a failed attempt the driver returns the parcel to the warehouse it left from (`deliveries.origin_warehouse_id`). |
| Order status | Derived from its packages (Created → Processing → In delivery → Delivered / Exception / Returned / Cancelled) so it can never disagree with them. |
| "GPS road guide" | An external Google Maps directions link (no API key). Live GPS is a future enhancement. |
| "Data encryption" NFR | Passwords are bcrypt-hashed; session tokens are stored only as SHA-256 hashes; cookies are httpOnly + SameSite=Strict (set `COOKIE_SECURE=true` behind HTTPS). Encrypting data at rest/in transit (TLS, MySQL encryption) is a deployment concern outside this local demo. |
| "Activity logs" NFR | Every non-GET API call is written to `audit_logs` (user, role, method, path, result); managers see it on the *Activity log* page. |
| "Daily backups" NFR | `npm run db:backup` (mysqldump) plus a documented cron line. |
| "Other ordering system" (context diagram) | Not implemented; listed as a future enhancement (an API-key protected order-intake endpoint). |
| Session management | Server-side sessions in MySQL (random 256-bit token in an httpOnly cookie, 12 h lifetime) instead of JWTs, so logout truly revokes access. |
| Frontend tooling | No Vite/bundler: native ES modules are served directly, which keeps setup to `npm install && npm start`. |
| Login protection | 10 failed logins per email+IP per 15 minutes → HTTP 429 (in-memory). |

## 7. Testing (Lecture 8 / presentation slides 17–19)

| Level | What | Command |
|---|---|---|
| Unit | Pricing engine: chargeable weight, worked example, cents-exact totals | `npm test` (billing.test.js) |
| Integration | 53 API tests over a real MySQL database: order validation, unique tracking numbers (incl. concurrent creation), tracking retrieval and privacy, warehouse arrival/storage/transfers, driver assignment, valid and invalid transitions, rejection → return, 3-attempt auto return, billing accuracy and status, authentication, full RBAC matrix | `npm test` |
| System / UAT | Playwright drives the real UI through the whole presentation scenario with separate browser sessions per role, the rejection → return path, the RBAC "customer opens manager URL" case and a mobile viewport check | `npm run test:e2e` |
| Performance | The tracking API is timed over 20 requests in the test suite (asserts < 1 s; the measured figures are printed in the test output) | `npm test` |

## 8. Known limitations and future enhancements

- No live GPS tracking, route optimisation, AI predictions or real payment gateway (out of scope per brief).
- Notifications are in-app only (no e-mail/SMS); the bell refreshes every 15 seconds.
- No admin screen for creating staff accounts; staff come from the seed script.
- The login rate limiter is per-process memory (resets on restart).
- The receiver confirmation uses phone digits as a lightweight check, not strong identity verification.
- Integration with external ordering systems / local shops (the presentation's long-term evolution item).
- Tested on macOS with Chromium (Playwright) and MySQL 8.4; other browsers were not tested automatically.
