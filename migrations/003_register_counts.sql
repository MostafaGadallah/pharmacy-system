-- Phase 3: stock counts, the expired-stock register, and the inspection export.

ALTER TABLE items ADD COLUMN manufacturer TEXT;

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;

INSERT INTO settings (key, value) VALUES ('pharmacy_name', 'صيدلية');

ALTER TABLE expiry_register_entries ADD COLUMN product_name_snapshot TEXT;
ALTER TABLE expiry_register_entries ADD COLUMN manufacturer_snapshot TEXT;
ALTER TABLE expiry_register_entries ADD COLUMN supplier_name_snapshot TEXT;
ALTER TABLE expiry_register_entries ADD COLUMN batch_no_snapshot TEXT;
ALTER TABLE expiry_register_entries ADD COLUMN location TEXT;

ALTER TABLE stock_counts ADD COLUMN status TEXT NOT NULL DEFAULT 'closed' CHECK (status IN ('open','closed'));
ALTER TABLE stock_counts ADD COLUMN note TEXT;
ALTER TABLE stock_counts ADD COLUMN period_start TEXT;
ALTER TABLE stock_counts ADD COLUMN period_end TEXT;
ALTER TABLE stock_counts ADD COLUMN decision TEXT NOT NULL DEFAULT 'pending' CHECK (decision IN ('pending','charged','logged','written_off'));
ALTER TABLE stock_counts ADD COLUMN decided_by INTEGER REFERENCES users(id);
ALTER TABLE stock_counts ADD COLUMN decided_at TEXT;
ALTER TABLE stock_counts ADD COLUMN decision_note TEXT;

ALTER TABLE stock_count_lines ADD COLUMN sale_price_piasters INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stock_count_lines ADD COLUMN variance_cost_piasters INTEGER;
ALTER TABLE stock_count_lines ADD COLUMN variance_sale_piasters INTEGER;

CREATE INDEX idx_register_expired_on ON expiry_register_entries(expired_on);
