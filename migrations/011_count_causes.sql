-- Phase 4: a variance reason now depends on which way the variance went. A shelf holding more
-- than the books cannot be explained by an unrecorded sale, and a shelf holding less cannot be
-- explained by a delivery that never got entered, so the reason list grew three codes and the
-- service refuses a reason that does not fit the sign.
--
-- SQLite cannot alter a CHECK, so the table is rebuilt. Nothing else references stock_count_lines,
-- and every row is copied as it stands.

CREATE TABLE stock_count_lines_new (
  id                     INTEGER PRIMARY KEY,
  count_id               INTEGER NOT NULL REFERENCES stock_counts(id) ON DELETE CASCADE,
  batch_id               INTEGER NOT NULL REFERENCES batches(id),
  system_qty             INTEGER NOT NULL,
  counted_qty            INTEGER NOT NULL CHECK (counted_qty >= 0),
  reason                 TEXT,
  sale_price_piasters    INTEGER NOT NULL DEFAULT 0,
  variance_cost_piasters INTEGER,
  variance_sale_piasters INTEGER,
  cause_code             TEXT CHECK (cause_code IN (
                           'unposted_receipt', 'unapplied_return', 'over_delivery', 'entry_error',
                           'unrecorded_sale', 'dispensing_error', 'shortage', 'other'))
) STRICT;

INSERT INTO stock_count_lines_new (id, count_id, batch_id, system_qty, counted_qty, reason, sale_price_piasters, variance_cost_piasters, variance_sale_piasters, cause_code)
SELECT id, count_id, batch_id, system_qty, counted_qty, reason, sale_price_piasters, variance_cost_piasters, variance_sale_piasters, cause_code
  FROM stock_count_lines;

DROP TABLE stock_count_lines;
ALTER TABLE stock_count_lines_new RENAME TO stock_count_lines;
