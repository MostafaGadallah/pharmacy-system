-- Phase 3 addition: holds at the till. A hold is not a stock movement; it removes
-- units from what can be sold until it is released or expires.

CREATE TABLE holds (
  id             INTEGER PRIMARY KEY,
  item_id        INTEGER NOT NULL REFERENCES items(id),
  batch_id       INTEGER NOT NULL REFERENCES batches(id),
  customer_id    INTEGER REFERENCES customers(id),
  qty            INTEGER NOT NULL CHECK (qty > 0),
  note           TEXT,
  created_by     INTEGER REFERENCES users(id),
  created_at     TEXT NOT NULL,
  expires_at     TEXT NOT NULL,
  released_at    TEXT,
  release_reason TEXT
) STRICT;

CREATE INDEX idx_holds_batch ON holds(batch_id);
CREATE INDEX idx_holds_item ON holds(item_id);

INSERT INTO settings (key, value) VALUES ('hold_hours', '24');
