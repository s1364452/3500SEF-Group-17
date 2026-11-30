-- =====================================================================
-- LMS — Group 17 — Core schema (MySQL 8)
-- Normalised tables based on the class diagram: User, Customer, Order,
-- Package, Warehouse, StorageLocation, Driver, Delivery, TrackingEvent,
-- Bill, Notification, DeliveryProof, IncidentReport (+ support tables).
-- =====================================================================

-- ---------- Reference / configuration ----------

CREATE TABLE package_statuses (
  code         VARCHAR(32)  NOT NULL PRIMARY KEY,
  label        VARCHAR(64)  NOT NULL,
  description  VARCHAR(255) NOT NULL,
  stage        ENUM('order','warehouse','delivery','completed','exception') NOT NULL,
  sort_order   SMALLINT     NOT NULL,
  is_terminal  TINYINT(1)   NOT NULL DEFAULT 0
) ENGINE=InnoDB;

CREATE TABLE delivery_zones (
  id            INT UNSIGNED  NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code          VARCHAR(8)    NOT NULL UNIQUE,
  name          VARCHAR(64)   NOT NULL,
  base_fee      DECIMAL(10,2) NOT NULL,   -- HK$ per package, includes the first 1 kg
  per_kg_fee    DECIMAL(10,2) NOT NULL,   -- HK$ per additional chargeable kg
  transit_days  TINYINT UNSIGNED NOT NULL DEFAULT 2,
  CHECK (base_fee >= 0 AND per_kg_fee >= 0)
) ENGINE=InnoDB;

CREATE TABLE pricing_settings (
  setting_key   VARCHAR(48)   NOT NULL PRIMARY KEY,
  value         DECIMAL(10,4) NOT NULL,
  label         VARCHAR(128)  NOT NULL,
  updated_at    TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB;

-- ---------- Users & sessions ----------

CREATE TABLE warehouses (
  id            INT UNSIGNED  NOT NULL AUTO_INCREMENT PRIMARY KEY,
  code          VARCHAR(16)   NOT NULL UNIQUE,
  name          VARCHAR(100)  NOT NULL,
  address       VARCHAR(255)  NOT NULL,
  district      VARCHAR(64)   NOT NULL,
  zone_id       INT UNSIGNED  NOT NULL,
  phone         VARCHAR(32)   NULL,
  is_active     TINYINT(1)    NOT NULL DEFAULT 1,
  created_at    TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_wh_zone FOREIGN KEY (zone_id) REFERENCES delivery_zones(id)
) ENGINE=InnoDB;

CREATE TABLE users (
  id             INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  email          VARCHAR(190) NOT NULL UNIQUE,
  password_hash  VARCHAR(100) NOT NULL,
  full_name      VARCHAR(100) NOT NULL,
  phone          VARCHAR(32)  NULL,
  role           ENUM('customer','manager','warehouse','driver','finance') NOT NULL,
  warehouse_id   INT UNSIGNED NULL,          -- default warehouse for warehouse staff
  is_active      TINYINT(1)   NOT NULL DEFAULT 1,
  last_login_at  DATETIME     NULL,
  created_at     TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at     TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_users_role (role),
  CONSTRAINT fk_users_wh FOREIGN KEY (warehouse_id) REFERENCES warehouses(id) ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE sessions (
  token_hash   CHAR(64)     NOT NULL PRIMARY KEY,   -- SHA-256 of the random cookie token
  user_id      INT UNSIGNED NOT NULL,
  expires_at   DATETIME     NOT NULL,
  created_at   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  user_agent   VARCHAR(255) NULL,
  INDEX idx_sessions_user (user_id),
  INDEX idx_sessions_exp (expires_at),
  CONSTRAINT fk_sessions_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE customers (
  id               INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id          INT UNSIGNED NOT NULL UNIQUE,
  company_name     VARCHAR(120) NULL,
  default_address  VARCHAR(255) NULL,
  default_zone_id  INT UNSIGNED NULL,
  created_at       TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_cust_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_cust_zone FOREIGN KEY (default_zone_id) REFERENCES delivery_zones(id)
) ENGINE=InnoDB;

CREATE TABLE drivers (
  id                 INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id            INT UNSIGNED NOT NULL UNIQUE,
  license_number     VARCHAR(32)  NOT NULL UNIQUE,
  vehicle_plate      VARCHAR(16)  NOT NULL,
  vehicle_type       ENUM('van','motorcycle','light_truck') NOT NULL DEFAULT 'van',
  availability       ENUM('available','on_duty','off_duty') NOT NULL DEFAULT 'available',
  base_warehouse_id  INT UNSIGNED NULL,
  created_at         TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_drv_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_drv_wh FOREIGN KEY (base_warehouse_id) REFERENCES warehouses(id) ON DELETE SET NULL
) ENGINE=InnoDB;

-- ---------- Warehouses ----------

CREATE TABLE storage_locations (
  id            INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  warehouse_id  INT UNSIGNED NOT NULL,
  code          VARCHAR(16)  NOT NULL,            -- e.g. A-01
  zone_label    VARCHAR(32)  NOT NULL,            -- e.g. "Aisle A"
  capacity      SMALLINT UNSIGNED NOT NULL,       -- max packages in this bay
  is_active     TINYINT(1)   NOT NULL DEFAULT 1,
  UNIQUE KEY uq_loc (warehouse_id, code),
  CONSTRAINT fk_loc_wh FOREIGN KEY (warehouse_id) REFERENCES warehouses(id) ON DELETE CASCADE,
  CHECK (capacity > 0)
) ENGINE=InnoDB;

-- ---------- Orders & packages ----------

CREATE TABLE orders (
  id                       INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  order_number             VARCHAR(24)  NOT NULL UNIQUE,
  customer_id              INT UNSIGNED NOT NULL,
  sender_name              VARCHAR(100) NOT NULL,
  sender_phone             VARCHAR(32)  NOT NULL,
  pickup_address           VARCHAR(255) NOT NULL,
  pickup_zone_id           INT UNSIGNED NOT NULL,
  recipient_name           VARCHAR(100) NOT NULL,
  recipient_phone          VARCHAR(32)  NOT NULL,
  recipient_email          VARCHAR(190) NULL,
  delivery_address         VARCHAR(255) NOT NULL,
  delivery_zone_id         INT UNSIGNED NOT NULL,
  service_level            ENUM('standard','express') NOT NULL DEFAULT 'standard',
  status                   ENUM('CREATED','PROCESSING','IN_DELIVERY','DELIVERED','EXCEPTION','RETURNED','CANCELLED') NOT NULL DEFAULT 'CREATED',
  notes                    VARCHAR(500) NULL,
  estimated_delivery_date  DATE         NULL,
  created_by               INT UNSIGNED NOT NULL,
  created_at               TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at               TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_orders_customer (customer_id),
  INDEX idx_orders_status (status),
  INDEX idx_orders_created (created_at),
  CONSTRAINT fk_ord_cust FOREIGN KEY (customer_id) REFERENCES customers(id),
  CONSTRAINT fk_ord_pzone FOREIGN KEY (pickup_zone_id) REFERENCES delivery_zones(id),
  CONSTRAINT fk_ord_dzone FOREIGN KEY (delivery_zone_id) REFERENCES delivery_zones(id),
  CONSTRAINT fk_ord_creator FOREIGN KEY (created_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE packages (
  id                     INT UNSIGNED  NOT NULL AUTO_INCREMENT PRIMARY KEY,
  tracking_number        VARCHAR(24)   NOT NULL UNIQUE,
  order_id               INT UNSIGNED  NOT NULL,
  description            VARCHAR(200)  NOT NULL,
  weight_kg              DECIMAL(7,2)  NOT NULL,
  length_cm              DECIMAL(6,1)  NOT NULL,
  width_cm               DECIMAL(6,1)  NOT NULL,
  height_cm              DECIMAL(6,1)  NOT NULL,
  declared_value         DECIMAL(10,2) NOT NULL DEFAULT 0,
  is_fragile             TINYINT(1)    NOT NULL DEFAULT 0,
  status_code            VARCHAR(32)   NOT NULL DEFAULT 'ORDER_CREATED',
  current_warehouse_id   INT UNSIGNED  NULL,
  storage_location_id    INT UNSIGNED  NULL,
  delivery_attempts      TINYINT UNSIGNED NOT NULL DEFAULT 0,
  receipt_confirmed_at   DATETIME      NULL,
  created_at             TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at             TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_pkg_status (status_code),
  INDEX idx_pkg_wh (current_warehouse_id),
  CONSTRAINT fk_pkg_order FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
  CONSTRAINT fk_pkg_status FOREIGN KEY (status_code) REFERENCES package_statuses(code),
  CONSTRAINT fk_pkg_wh FOREIGN KEY (current_warehouse_id) REFERENCES warehouses(id),
  CONSTRAINT fk_pkg_loc FOREIGN KEY (storage_location_id) REFERENCES storage_locations(id),
  CHECK (weight_kg > 0 AND length_cm > 0 AND width_cm > 0 AND height_cm > 0)
) ENGINE=InnoDB;

-- Append-only history: rows are never updated or deleted by the application.
CREATE TABLE tracking_events (
  id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  package_id     INT UNSIGNED  NOT NULL,
  status_code    VARCHAR(32)   NOT NULL,
  description    VARCHAR(255)  NOT NULL,
  location_text  VARCHAR(160)  NULL,
  warehouse_id   INT UNSIGNED  NULL,
  actor_user_id  INT UNSIGNED  NULL,
  created_at     DATETIME(3)   NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_te_pkg (package_id, created_at),
  CONSTRAINT fk_te_pkg FOREIGN KEY (package_id) REFERENCES packages(id) ON DELETE CASCADE,
  CONSTRAINT fk_te_status FOREIGN KEY (status_code) REFERENCES package_statuses(code),
  CONSTRAINT fk_te_wh FOREIGN KEY (warehouse_id) REFERENCES warehouses(id),
  CONSTRAINT fk_te_actor FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB;

-- ---------- Warehouse operations ----------

CREATE TABLE warehouse_transfers (
  id                 INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  transfer_number    VARCHAR(24)  NOT NULL UNIQUE,
  package_id         INT UNSIGNED NOT NULL,
  from_warehouse_id  INT UNSIGNED NOT NULL,
  to_warehouse_id    INT UNSIGNED NOT NULL,
  -- Flow follows the sequence diagram: REQUESTED (warehouse scans & requests move)
  -- -> DRIVER_ASSIGNED (planner chooses driver) -> IN_TRANSIT (driver confirms pickup)
  -- -> RECEIVED (receiving warehouse scans arrival and storage place)
  status             ENUM('REQUESTED','DRIVER_ASSIGNED','IN_TRANSIT','RECEIVED','CANCELLED') NOT NULL DEFAULT 'REQUESTED',
  reason             VARCHAR(255) NULL,
  driver_id          INT UNSIGNED NULL,
  requested_by       INT UNSIGNED NOT NULL,
  dispatched_by      INT UNSIGNED NULL,
  received_by        INT UNSIGNED NULL,
  requested_at       DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP,
  dispatched_at      DATETIME     NULL,
  received_at        DATETIME     NULL,
  INDEX idx_tr_status (status),
  CONSTRAINT fk_tr_pkg FOREIGN KEY (package_id) REFERENCES packages(id) ON DELETE CASCADE,
  CONSTRAINT fk_tr_from FOREIGN KEY (from_warehouse_id) REFERENCES warehouses(id),
  CONSTRAINT fk_tr_to FOREIGN KEY (to_warehouse_id) REFERENCES warehouses(id),
  CONSTRAINT fk_tr_drv FOREIGN KEY (driver_id) REFERENCES drivers(id),
  CONSTRAINT fk_tr_req FOREIGN KEY (requested_by) REFERENCES users(id),
  CONSTRAINT fk_tr_by FOREIGN KEY (dispatched_by) REFERENCES users(id),
  CONSTRAINT fk_tr_rcv FOREIGN KEY (received_by) REFERENCES users(id),
  CHECK (from_warehouse_id <> to_warehouse_id)
) ENGINE=InnoDB;

-- Inventory movement ledger (check-in, storage, check-out, transfers)
CREATE TABLE inventory_movements (
  id                   BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  package_id           INT UNSIGNED NOT NULL,
  warehouse_id         INT UNSIGNED NOT NULL,
  storage_location_id  INT UNSIGNED NULL,
  movement_type        ENUM('CHECK_IN','STORE','RELOCATE','CHECK_OUT','TRANSFER_OUT','TRANSFER_IN','RETURN_OUT') NOT NULL,
  notes                VARCHAR(255) NULL,
  user_id              INT UNSIGNED NULL,
  created_at           DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_mv_wh (warehouse_id, created_at),
  INDEX idx_mv_pkg (package_id),
  CONSTRAINT fk_mv_pkg FOREIGN KEY (package_id) REFERENCES packages(id) ON DELETE CASCADE,
  CONSTRAINT fk_mv_wh FOREIGN KEY (warehouse_id) REFERENCES warehouses(id),
  CONSTRAINT fk_mv_loc FOREIGN KEY (storage_location_id) REFERENCES storage_locations(id),
  CONSTRAINT fk_mv_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB;

-- ---------- Deliveries ----------

CREATE TABLE deliveries (
  id              INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  delivery_number VARCHAR(24)  NOT NULL UNIQUE,
  package_id      INT UNSIGNED NOT NULL,
  driver_id       INT UNSIGNED NOT NULL,
  origin_warehouse_id INT UNSIGNED NOT NULL,
  assigned_by     INT UNSIGNED NOT NULL,
  attempt_no      TINYINT UNSIGNED NOT NULL DEFAULT 1,
  status          ENUM('ASSIGNED','PICKED_UP','IN_TRANSIT','OUT_FOR_DELIVERY','DELIVERED','FAILED','CANCELLED') NOT NULL DEFAULT 'ASSIGNED',
  scheduled_date  DATE         NOT NULL,
  picked_up_at    DATETIME     NULL,
  completed_at    DATETIME     NULL,
  failure_reason  VARCHAR(255) NULL,
  was_rejected    TINYINT(1)   NOT NULL DEFAULT 0,
  notes           VARCHAR(500) NULL,
  created_at      TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at      TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_del_driver (driver_id, status),
  INDEX idx_del_pkg (package_id),
  CONSTRAINT fk_del_pkg FOREIGN KEY (package_id) REFERENCES packages(id) ON DELETE CASCADE,
  CONSTRAINT fk_del_driver FOREIGN KEY (driver_id) REFERENCES drivers(id),
  CONSTRAINT fk_del_wh FOREIGN KEY (origin_warehouse_id) REFERENCES warehouses(id),
  CONSTRAINT fk_del_by FOREIGN KEY (assigned_by) REFERENCES users(id)
) ENGINE=InnoDB;

CREATE TABLE delivery_proofs (
  id                INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  delivery_id       INT UNSIGNED NOT NULL UNIQUE,
  received_by_name  VARCHAR(100) NOT NULL,
  signature_data    MEDIUMTEXT   NULL,   -- PNG data URL captured from the signature pad
  photo_data        MEDIUMTEXT   NULL,   -- optional JPEG/PNG data URL (max ~1.5 MB)
  notes             VARCHAR(255) NULL,
  delivered_at      DATETIME     NOT NULL,
  created_at        TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_proof_del FOREIGN KEY (delivery_id) REFERENCES deliveries(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE return_requests (
  id            INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  return_number VARCHAR(24)  NOT NULL UNIQUE,
  package_id    INT UNSIGNED NOT NULL,
  reason        VARCHAR(255) NOT NULL,
  status        ENUM('PENDING','COMPLETED') NOT NULL DEFAULT 'PENDING',
  created_by    INT UNSIGNED NULL,
  completed_by  INT UNSIGNED NULL,
  created_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at  DATETIME     NULL,
  CONSTRAINT fk_ret_pkg FOREIGN KEY (package_id) REFERENCES packages(id) ON DELETE CASCADE,
  CONSTRAINT fk_ret_by FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT fk_ret_cby FOREIGN KEY (completed_by) REFERENCES users(id) ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE incident_reports (
  id            INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  category      ENUM('ACCIDENT','VEHICLE','DAMAGED','MISSING','DELAY','OTHER') NOT NULL,
  severity      ENUM('LOW','MEDIUM','HIGH') NOT NULL DEFAULT 'MEDIUM',
  description   VARCHAR(1000) NOT NULL,
  package_id    INT UNSIGNED NULL,
  delivery_id   INT UNSIGNED NULL,
  warehouse_id  INT UNSIGNED NULL,
  reported_by   INT UNSIGNED NOT NULL,
  status        ENUM('OPEN','RESOLVED') NOT NULL DEFAULT 'OPEN',
  resolution    VARCHAR(500) NULL,
  resolved_by   INT UNSIGNED NULL,
  created_at    TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at   DATETIME     NULL,
  INDEX idx_inc_status (status),
  CONSTRAINT fk_inc_pkg FOREIGN KEY (package_id) REFERENCES packages(id) ON DELETE SET NULL,
  CONSTRAINT fk_inc_del FOREIGN KEY (delivery_id) REFERENCES deliveries(id) ON DELETE SET NULL,
  CONSTRAINT fk_inc_wh FOREIGN KEY (warehouse_id) REFERENCES warehouses(id) ON DELETE SET NULL,
  CONSTRAINT fk_inc_by FOREIGN KEY (reported_by) REFERENCES users(id),
  CONSTRAINT fk_inc_rby FOREIGN KEY (resolved_by) REFERENCES users(id)
) ENGINE=InnoDB;

-- ---------- Billing ----------

CREATE TABLE bills (
  id              INT UNSIGNED  NOT NULL AUTO_INCREMENT PRIMARY KEY,
  invoice_number  VARCHAR(24)   NOT NULL UNIQUE,
  order_id        INT UNSIGNED  NOT NULL UNIQUE,
  subtotal        DECIMAL(10,2) NOT NULL,
  surcharges      DECIMAL(10,2) NOT NULL,
  total           DECIMAL(10,2) NOT NULL,
  status          ENUM('UNPAID','PAID','VOID') NOT NULL DEFAULT 'UNPAID',
  issued_at       DATETIME      NOT NULL DEFAULT CURRENT_TIMESTAMP,
  due_date        DATE          NOT NULL,
  paid_at         DATETIME      NULL,
  updated_by      INT UNSIGNED  NULL,
  updated_at      TIMESTAMP     NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_bills_status (status),
  CONSTRAINT fk_bill_order FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE,
  CONSTRAINT fk_bill_by FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL,
  CHECK (total >= 0)
) ENGINE=InnoDB;

CREATE TABLE bill_items (
  id           INT UNSIGNED  NOT NULL AUTO_INCREMENT PRIMARY KEY,
  bill_id      INT UNSIGNED  NOT NULL,
  line_no      SMALLINT UNSIGNED NOT NULL,
  item_type    ENUM('DELIVERY','CROSS_ZONE','EXPRESS','FRAGILE','FUEL','INSURANCE') NOT NULL,
  description  VARCHAR(255)  NOT NULL,
  quantity     DECIMAL(8,2)  NOT NULL DEFAULT 1,
  unit_price   DECIMAL(10,2) NOT NULL,
  amount       DECIMAL(10,2) NOT NULL,
  UNIQUE KEY uq_bill_line (bill_id, line_no),
  CONSTRAINT fk_bi_bill FOREIGN KEY (bill_id) REFERENCES bills(id) ON DELETE CASCADE
) ENGINE=InnoDB;

-- ---------- Notifications & tasks ----------

CREATE TABLE notifications (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id     INT UNSIGNED NOT NULL,
  title       VARCHAR(120) NOT NULL,
  message     VARCHAR(500) NOT NULL,
  link        VARCHAR(200) NULL,
  is_read     TINYINT(1)   NOT NULL DEFAULT 0,
  created_at  DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_notif_user (user_id, is_read, created_at),
  CONSTRAINT fk_notif_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB;

CREATE TABLE ops_tasks (
  id           INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  title        VARCHAR(150) NOT NULL,
  description  VARCHAR(1000) NULL,
  assignee_id  INT UNSIGNED NULL,
  priority     ENUM('LOW','NORMAL','HIGH') NOT NULL DEFAULT 'NORMAL',
  status       ENUM('TODO','IN_PROGRESS','DONE') NOT NULL DEFAULT 'TODO',
  due_date     DATE         NULL,
  created_by   INT UNSIGNED NOT NULL,
  created_at   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at   TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_task_assignee FOREIGN KEY (assignee_id) REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT fk_task_by FOREIGN KEY (created_by) REFERENCES users(id)
) ENGINE=InnoDB;

-- Activity log for end-to-end traceability (NFR: Reliability)
CREATE TABLE audit_logs (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  user_id      INT UNSIGNED NULL,
  role         VARCHAR(16)  NULL,
  method       VARCHAR(8)   NOT NULL,
  path         VARCHAR(200) NOT NULL,
  status_code  SMALLINT UNSIGNED NOT NULL,
  ip           VARCHAR(64)  NULL,
  created_at   DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_audit_created (created_at),
  INDEX idx_audit_user (user_id)
) ENGINE=InnoDB;

-- Sequence counters for human-readable identifiers (order, tracking, invoice ...)
CREATE TABLE id_sequences (
  name        VARCHAR(32)  NOT NULL PRIMARY KEY,
  next_value  INT UNSIGNED NOT NULL
) ENGINE=InnoDB;
