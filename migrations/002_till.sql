-- Phase 2: the till. Customers, order source, frozen cost and margin.

CREATE TABLE customers (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  phone       TEXT,
  discount_bp INTEGER NOT NULL DEFAULT 0 CHECK (discount_bp >= 0 AND discount_bp <= 10000),
  notes       TEXT,
  created_at  TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX idx_customers_phone ON customers(phone) WHERE phone IS NOT NULL;

ALTER TABLE sales ADD COLUMN customer_id INTEGER REFERENCES customers(id);
ALTER TABLE sales ADD COLUMN source TEXT NOT NULL DEFAULT 'walk_in' CHECK (source IN ('walk_in','phone','delivery'));
ALTER TABLE sales ADD COLUMN status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('completed','pending','out_for_delivery','delivered','cancelled'));
ALTER TABLE sales ADD COLUMN address_text TEXT;
ALTER TABLE sales ADD COLUMN subtotal_piasters INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN discount_piasters INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN discount_bp INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN cost_piasters INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN margin_piasters INTEGER NOT NULL DEFAULT 0;

ALTER TABLE sale_lines ADD COLUMN discount_bp INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sale_lines ADD COLUMN discount_piasters INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sale_lines ADD COLUMN net_piasters INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sale_lines ADD COLUMN cost_piasters INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sale_lines ADD COLUMN margin_piasters INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sale_lines ADD COLUMN returned_qty INTEGER NOT NULL DEFAULT 0;

ALTER TABLE batch_allocations ADD COLUMN returned_qty INTEGER NOT NULL DEFAULT 0;

ALTER TABLE customer_return_lines ADD COLUMN sale_line_id INTEGER REFERENCES sale_lines(id);
ALTER TABLE customer_return_lines ADD COLUMN refund_piasters INTEGER NOT NULL DEFAULT 0;

CREATE INDEX idx_sales_occurred ON sales(occurred_at);
CREATE INDEX idx_sale_lines_sale ON sale_lines(sale_id);
CREATE INDEX idx_allocations_batch ON batch_allocations(batch_id);
