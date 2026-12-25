-- Phase 1 schema. Money is integer piasters. Expiry is a month, YYYY-MM.

CREATE TABLE users (
  id            INTEGER PRIMARY KEY,
  name          TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('owner','pharmacist','purchasing')),
  staff_code    TEXT NOT NULL UNIQUE,
  pin_hash      TEXT NOT NULL,
  active        INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  created_at    TEXT NOT NULL
) STRICT;

CREATE TABLE shifts (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  opened_at  TEXT NOT NULL,
  closed_at  TEXT
) STRICT;

CREATE TABLE suppliers (
  id                       INTEGER PRIMARY KEY,
  name                     TEXT NOT NULL UNIQUE,
  code                     TEXT UNIQUE,
  return_window_days       INTEGER NOT NULL DEFAULT 0 CHECK (return_window_days >= 0),
  requires_original_invoice INTEGER NOT NULL DEFAULT 1 CHECK (requires_original_invoice IN (0,1)),
  terms_note               TEXT,
  created_at               TEXT NOT NULL
) STRICT;

CREATE TABLE items (
  id                     INTEGER PRIMARY KEY,
  name_ar                TEXT,
  name_en                TEXT NOT NULL,
  active_ingredient      TEXT,
  form                   TEXT,
  strength               TEXT,
  pack_size              TEXT,
  barcode                TEXT UNIQUE,
  default_price_piasters INTEGER CHECK (default_price_piasters IS NULL OR default_price_piasters >= 0),
  is_controlled          INTEGER NOT NULL DEFAULT 0 CHECK (is_controlled IN (0,1)),
  created_at             TEXT NOT NULL
) STRICT;

CREATE TABLE supplier_item_codes (
  supplier_id   INTEGER NOT NULL REFERENCES suppliers(id),
  supplier_code TEXT NOT NULL,
  item_id       INTEGER NOT NULL REFERENCES items(id),
  PRIMARY KEY (supplier_id, supplier_code)
) STRICT;

CREATE TABLE purchase_invoices (
  id               INTEGER PRIMARY KEY,
  supplier_id      INTEGER NOT NULL REFERENCES suppliers(id),
  invoice_no       TEXT NOT NULL,
  invoice_date     TEXT NOT NULL,
  subtotal_piasters INTEGER NOT NULL CHECK (subtotal_piasters >= 0),
  discount_piasters INTEGER NOT NULL DEFAULT 0 CHECK (discount_piasters >= 0),
  total_piasters   INTEGER NOT NULL CHECK (total_piasters >= 0),
  source           TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','csv','ai')),
  created_by       INTEGER REFERENCES users(id),
  created_at       TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL UNIQUE,
  UNIQUE (supplier_id, invoice_no)
) STRICT;

CREATE TABLE purchase_invoice_lines (
  id                                INTEGER PRIMARY KEY,
  invoice_id                        INTEGER NOT NULL REFERENCES purchase_invoices(id) ON DELETE CASCADE,
  line_no                           INTEGER NOT NULL,
  item_id                           INTEGER NOT NULL REFERENCES items(id),
  raw_supplier_code                 TEXT,
  raw_name                          TEXT,
  qty                               INTEGER NOT NULL CHECK (qty > 0),
  bonus_qty                         INTEGER NOT NULL DEFAULT 0 CHECK (bonus_qty >= 0),
  unit_price_piasters               INTEGER NOT NULL CHECK (unit_price_piasters >= 0),
  line_discount_piasters            INTEGER NOT NULL DEFAULT 0 CHECK (line_discount_piasters >= 0),
  gross_piasters                    INTEGER NOT NULL CHECK (gross_piasters >= 0),
  header_discount_piasters          INTEGER NOT NULL DEFAULT 0 CHECK (header_discount_piasters >= 0),
  net_piasters                      INTEGER NOT NULL CHECK (net_piasters >= 0),
  units                             INTEGER NOT NULL CHECK (units > 0),
  unit_cost_piasters                INTEGER NOT NULL CHECK (unit_cost_piasters >= 0),
  cost_remainder_piasters           INTEGER NOT NULL DEFAULT 0 CHECK (cost_remainder_piasters >= 0),
  batch_no                          TEXT NOT NULL,
  expiry_month                      TEXT NOT NULL CHECK (expiry_month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  UNIQUE (invoice_id, line_no)
) STRICT;

CREATE TABLE batches (
  id                      INTEGER PRIMARY KEY,
  item_id                 INTEGER NOT NULL REFERENCES items(id),
  supplier_id             INTEGER NOT NULL REFERENCES suppliers(id),
  purchase_invoice_line_id INTEGER NOT NULL UNIQUE REFERENCES purchase_invoice_lines(id),
  batch_no                TEXT NOT NULL,
  expiry_month            TEXT NOT NULL CHECK (expiry_month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  qty_received            INTEGER NOT NULL CHECK (qty_received >= 0),
  qty_on_hand             INTEGER NOT NULL CHECK (qty_on_hand >= 0),
  unit_cost_piasters      INTEGER NOT NULL CHECK (unit_cost_piasters >= 0),
  cost_remainder_piasters INTEGER NOT NULL DEFAULT 0 CHECK (cost_remainder_piasters >= 0),
  received_at             TEXT NOT NULL,
  status                  TEXT NOT NULL DEFAULT 'in_stock' CHECK (status IN ('in_stock','quarantined','expired','returned','disposed'))
) STRICT;

CREATE INDEX idx_batches_item ON batches(item_id);
CREATE INDEX idx_batches_expiry ON batches(expiry_month);

CREATE TABLE stock_movements (
  id                  INTEGER PRIMARY KEY,
  item_id             INTEGER NOT NULL REFERENCES items(id),
  batch_id            INTEGER NOT NULL REFERENCES batches(id),
  qty_delta           INTEGER NOT NULL CHECK (qty_delta <> 0),
  type                TEXT NOT NULL CHECK (type IN ('purchase_receipt','sale','customer_return','supplier_return','adjustment','expiry_writeoff','disposal')),
  ref_type            TEXT,
  ref_id              INTEGER,
  unit_cost_piasters  INTEGER,
  occurred_at         TEXT NOT NULL,
  user_id             INTEGER REFERENCES users(id),
  shift_id            INTEGER REFERENCES shifts(id),
  idempotency_key     TEXT UNIQUE,
  note                TEXT
) STRICT;

CREATE INDEX idx_movements_batch ON stock_movements(batch_id);

CREATE TABLE sales (
  id              INTEGER PRIMARY KEY,
  occurred_at     TEXT NOT NULL,
  user_id         INTEGER REFERENCES users(id),
  shift_id        INTEGER REFERENCES shifts(id),
  total_piasters  INTEGER NOT NULL CHECK (total_piasters >= 0),
  payment_method  TEXT NOT NULL DEFAULT 'cash'
) STRICT;

CREATE TABLE sale_lines (
  id             INTEGER PRIMARY KEY,
  sale_id        INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
  item_id        INTEGER NOT NULL REFERENCES items(id),
  qty            INTEGER NOT NULL CHECK (qty > 0),
  unit_price_piasters INTEGER NOT NULL CHECK (unit_price_piasters >= 0)
) STRICT;

CREATE TABLE batch_allocations (
  id           INTEGER PRIMARY KEY,
  sale_line_id INTEGER NOT NULL REFERENCES sale_lines(id) ON DELETE CASCADE,
  batch_id     INTEGER NOT NULL REFERENCES batches(id),
  qty          INTEGER NOT NULL CHECK (qty > 0),
  unit_cost_piasters INTEGER NOT NULL CHECK (unit_cost_piasters >= 0)
) STRICT;

CREATE TABLE customer_returns (
  id             INTEGER PRIMARY KEY,
  sale_id        INTEGER REFERENCES sales(id),
  occurred_at    TEXT NOT NULL,
  user_id        INTEGER REFERENCES users(id),
  shift_id       INTEGER REFERENCES shifts(id),
  reason         TEXT,
  refund_piasters INTEGER NOT NULL DEFAULT 0 CHECK (refund_piasters >= 0)
) STRICT;

CREATE TABLE customer_return_lines (
  id            INTEGER PRIMARY KEY,
  return_id     INTEGER NOT NULL REFERENCES customer_returns(id) ON DELETE CASCADE,
  item_id       INTEGER NOT NULL REFERENCES items(id),
  batch_id      INTEGER NOT NULL REFERENCES batches(id),
  qty           INTEGER NOT NULL CHECK (qty > 0),
  restock       INTEGER NOT NULL DEFAULT 1 CHECK (restock IN (0,1))
) STRICT;

CREATE TABLE stock_counts (
  id          INTEGER PRIMARY KEY,
  started_at  TEXT NOT NULL,
  closed_at   TEXT,
  user_id     INTEGER REFERENCES users(id)
) STRICT;

CREATE TABLE stock_count_lines (
  id           INTEGER PRIMARY KEY,
  count_id     INTEGER NOT NULL REFERENCES stock_counts(id) ON DELETE CASCADE,
  batch_id     INTEGER NOT NULL REFERENCES batches(id),
  system_qty   INTEGER NOT NULL,
  counted_qty  INTEGER NOT NULL CHECK (counted_qty >= 0),
  reason       TEXT
) STRICT;

CREATE TABLE expiry_register_entries (
  id             INTEGER PRIMARY KEY,
  batch_id       INTEGER NOT NULL UNIQUE REFERENCES batches(id),
  qty            INTEGER NOT NULL CHECK (qty > 0),
  expired_on     TEXT NOT NULL,
  segregated_at  TEXT NOT NULL,
  stamped        INTEGER NOT NULL DEFAULT 0 CHECK (stamped IN (0,1)),
  register_no    TEXT NOT NULL UNIQUE,
  recorded_by    INTEGER REFERENCES users(id),
  notes          TEXT
) STRICT;

CREATE TABLE claims (
  id                    INTEGER PRIMARY KEY,
  supplier_id           INTEGER NOT NULL REFERENCES suppliers(id),
  month                 TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  status                TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','submitted','collected','partially_accepted','rejected','settled')),
  submitted_at          TEXT,
  collect_due_at        TEXT,
  total_claimed_piasters INTEGER NOT NULL DEFAULT 0 CHECK (total_claimed_piasters >= 0),
  created_by            INTEGER REFERENCES users(id),
  created_at            TEXT NOT NULL
) STRICT;

CREATE TABLE claim_lines (
  id                 INTEGER PRIMARY KEY,
  claim_id           INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  batch_id           INTEGER NOT NULL REFERENCES batches(id),
  qty                INTEGER NOT NULL CHECK (qty > 0),
  unit_cost_piasters INTEGER NOT NULL CHECK (unit_cost_piasters >= 0),
  claimed_piasters   INTEGER NOT NULL CHECK (claimed_piasters >= 0),
  accepted_qty       INTEGER,
  accepted_piasters  INTEGER,
  reason             TEXT
) STRICT;

CREATE TABLE claim_events (
  id         INTEGER PRIMARY KEY,
  claim_id   INTEGER NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
  at         TEXT NOT NULL,
  type       TEXT NOT NULL CHECK (type IN ('submitted','collected','receipt_uploaded','partial','rejected','settled')),
  user_id    INTEGER REFERENCES users(id),
  note       TEXT
) STRICT;

CREATE TABLE documents (
  id            INTEGER PRIMARY KEY,
  claim_id      INTEGER REFERENCES claims(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL CHECK (kind IN ('invoice_copy','request_pdf','receipt_photo','credit_note')),
  file_path     TEXT NOT NULL,
  extracted_json TEXT,
  confidence    REAL
) STRICT;

CREATE TABLE credit_notes (
  id           INTEGER PRIMARY KEY,
  supplier_id  INTEGER NOT NULL REFERENCES suppliers(id),
  note_no      TEXT NOT NULL,
  note_date    TEXT NOT NULL,
  amount_piasters INTEGER NOT NULL CHECK (amount_piasters >= 0),
  claim_id     INTEGER REFERENCES claims(id),
  status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','applied','paid')),
  UNIQUE (supplier_id, note_no)
) STRICT;

CREATE TABLE supplier_payments (
  id              INTEGER PRIMARY KEY,
  supplier_id     INTEGER NOT NULL REFERENCES suppliers(id),
  amount_piasters INTEGER NOT NULL CHECK (amount_piasters > 0),
  paid_at         TEXT NOT NULL,
  reference       TEXT
) STRICT;

CREATE TABLE monthly_budgets (
  supplier_id       INTEGER NOT NULL REFERENCES suppliers(id),
  month             TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  purchases_piasters INTEGER NOT NULL DEFAULT 0 CHECK (purchases_piasters >= 0),
  cap_piasters      INTEGER NOT NULL DEFAULT 0 CHECK (cap_piasters >= 0),
  used_piasters     INTEGER NOT NULL DEFAULT 0 CHECK (used_piasters >= 0),
  recomputed_at     TEXT NOT NULL,
  PRIMARY KEY (supplier_id, month)
) STRICT;

CREATE TABLE audit_log (
  id          INTEGER PRIMARY KEY,
  at          TEXT NOT NULL,
  user_id     INTEGER REFERENCES users(id),
  action      TEXT NOT NULL,
  entity      TEXT NOT NULL,
  entity_id   TEXT,
  before_json TEXT,
  after_json  TEXT
) STRICT;

CREATE TABLE idempotency_keys (
  key           TEXT PRIMARY KEY,
  endpoint      TEXT NOT NULL,
  request_hash  TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at    TEXT NOT NULL
) STRICT;
