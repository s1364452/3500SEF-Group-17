# Live demonstration script (3–5 minutes)

## Before the presentation (5 minutes before)

```bash
npm run db:up
```

(or `npm run mysql:start` without Docker)

```bash
npm run db:reset
```

```bash
npm start
```

Open http://localhost:3500. All passwords are **`Demo@1234`**; the login page has one-click buttons that fill in
each demo account, so switching roles takes two clicks (Log out → account button → Sign in).

**Tip — run roles side by side:** sessions are per browser, so you can keep the customer in a normal Chrome
window, the warehouse/manager in an incognito window, and the driver in Safari (or Chrome's device toolbar at
phone size to show the mobile-first driver view). Every screen reads from MySQL, so a change made in one window
shows up in the others after a refresh (click the current menu item to reload it).

If something goes wrong mid-demo: log in as the manager and press **↺ Reset demo data** on the dashboard (or run `npm run db:reset`), then log in again (≈2 seconds). Every change — including cancelled orders — goes back to the original demo state.

---

## Part 1 — Happy path: order to delivery (≈3 minutes)

| # | Account | What to do | What to point out |
|---|---|---|---|
| 1 | **Customer** `customer@lms.demo` | Dashboard → **＋ New delivery order**. Sender is pre-filled. Recipient: any name, phone `9876 1234`, delivery zone **Kowloon**, an address. Package: "Demo parcel", 2.4 kg, 30×25×15 cm. | The **price estimate** updates live (base fee, per-kg, fuel surcharge). Try submitting with the recipient name empty → field error, nothing saved. |
| 2 | Customer | **Submit order**. | The popup shows the generated **order number** (`ORD-…`) and **tracking number** (`HK…LM`). Copy the tracking number. Order is now "Created". |
| 3 | **Warehouse** `warehouse@lms.demo` | *Scan & check-in*: paste the tracking number, press Enter. Choose a storage place (the list only offers free places, e.g. `B-02`) → **Confirm arrival**. | Status becomes *Stored at Warehouse*; movement history shows CHECK IN and STORE. (Storing before arrival, or into a full/other-warehouse place, is rejected by the backend.) |
| 4 | **Manager** `manager@lms.demo` | Dashboard (live KPIs, occupancy, drivers) → **Assign drivers**. Tick the new parcel, choose **Chan Tai Man**, **Confirm assignment**. | Only stored parcels are listed; off-duty Ng Wing Sze is not offered. A delivery task `DLV-…` is created and the driver is notified. |
| 5 | **Driver** `driver@lms.demo` (phone-sized window if possible) | *My deliveries* → tap the new task card → **Confirm parcel pickup** → **Mark in transit** → **Out for delivery**. | Recipient details, tap-to-call phone, **Directions** button (Google Maps). Pickup records the warehouse dispatch. |
| 6 | Driver | **Record successful delivery** → sign on the signature pad (optionally add a photo) → **Confirm delivery**. | Proof of delivery with timestamp is saved. Delivering without a signature/photo is rejected. |
| 7 | **Customer** | Notification bell shows new updates → *Track parcel* (or click the notification). | Full **tracking history** newest-first: Order Created → Received → Stored → Assigned → Picked Up → In Transit → Out for Delivery → Delivered, with times and locations. Click **Confirm receipt**. |
| 8 | Customer | *My orders* → the order → **View invoice**. | The **invoice was generated automatically** when delivery completed (activity diagram), itemised, in HK$. |
| 9 | **Finance** `finance@lms.demo` (optional) | *Invoices* → **Mark paid** on the new invoice. | Billing status + collected/outstanding totals update. *Pricing rules* shows the configurable demo rates. |

## Part 2 — Failed delivery → return (≈1 minute)

The seed data already contains these cases, so no setup is needed:

| # | Account | What to do | What to point out |
|---|---|---|---|
| 10 | **Manager** | *Failed & returns*. | Parcels in **Failed Delivery** (e.g. "Building access denied") and **Return Pending** (rejected as damaged). They are never counted as delivered. For the failed one click **Schedule redelivery** (pick a driver) or **Return to sender**. |
| 11 | **Driver** `driver@lms.demo` | Open the task that is *Out for delivery* (Cindy Au) → **Record failed attempt / rejection** → reason "Recipient refused the package" (the *rejected* box ticks itself) → submit. | The system immediately creates a **return** (`RTN-…`): status Failed Delivery → Return Pending, and the manager is notified. |
| 12 | **Warehouse** | *Scan & check-in* → Outgoing → **Returns** tab → **Returned to sender**. | Package becomes *Returned to Sender*; the order shows "Returned" and is billed. |

## Part 3 — Security check (≈20 seconds)

| # | Account | What to do | What to point out |
|---|---|---|---|
| 13 | **Customer** | Type `http://localhost:3500/#/manager` in the address bar. | **403 Access denied** page. The API itself also returns 403 (the backend checks the role on every request — hiding buttons is not the protection). |

## Extra things to show if time allows

- **Manager → Warehouses**: capacity heatmap per aisle; add or deactivate storage places.
- **Warehouse → Transfers**: a transfer in transit Tsing Yi → Kwun Tong, and one waiting for a driver (sequence diagram: request → assign driver → driver pickup → arrival scan).
- **Manager → Task board**: move tasks between To do / In progress / Done; staff see them under *My tasks*.
- **Driver → Report incident** → appears under **Manager → Incidents**.
- **Reports**: orders per day, packages by status, occupancy, driver delivery counts, failure reasons, revenue.
- **Manager → Activity log**: every change made during the demo, with user and time.
- **Public tracking** (logged out): `#/track` shows status and history but hides personal details.

## Tests to mention

```bash
npm test
```

53 API tests against a real MySQL test database (prints the measured tracking-API response time).

```bash
npm run test:e2e
```

Playwright replays Parts 1–3 in a real browser automatically and saves screenshots in `test-results/e2e/`.
