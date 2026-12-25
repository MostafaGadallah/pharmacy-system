-- Phase 3b: counts get a scope, a worksheet, a cancel path, and a cause per line.
-- Cancellation is a closed session with no movements: the status check in 003 stays as it is.

ALTER TABLE stock_counts ADD COLUMN scope_type TEXT NOT NULL DEFAULT 'items' CHECK (scope_type IN ('zone','items','fast_movers','high_value'));
ALTER TABLE stock_counts ADD COLUMN scope_label TEXT;
ALTER TABLE stock_counts ADD COLUMN cancelled_at TEXT;
ALTER TABLE stock_counts ADD COLUMN cancelled_by INTEGER REFERENCES users(id);

ALTER TABLE stock_count_lines ADD COLUMN cause_code TEXT CHECK (cause_code IN ('unposted_receipt','unapplied_return','dispensing_error','shortage','other'));

CREATE TABLE stock_count_scope_items (
  count_id INTEGER NOT NULL REFERENCES stock_counts(id),
  item_id  INTEGER NOT NULL REFERENCES items(id),
  PRIMARY KEY (count_id, item_id)
) STRICT;
