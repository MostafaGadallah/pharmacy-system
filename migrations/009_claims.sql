-- Supplier claims: the paper the pharmacy sends to a distributor for expired stock, with the
-- two clocks decree 715/2026 sets, the 3% monthly budget, rejections and credit notes.
CREATE TABLE supplier_claims (
  id                INTEGER PRIMARY KEY,
  supplier_id       INTEGER NOT NULL REFERENCES suppliers(id),
  claim_no          TEXT NOT NULL UNIQUE,
  created_at        TEXT NOT NULL,
  user_id           INTEGER REFERENCES users(id),
  status            TEXT NOT NULL DEFAULT 'draft'
                    CHECK (status IN ('draft','sent','accepted','partly_accepted','rejected','credited','closed')),
  sent_at           TEXT,
  collected_at      TEXT,
  request_due_at    TEXT NOT NULL,
  collection_due_at TEXT,
  total_piasters    INTEGER NOT NULL DEFAULT 0,
  budget_override_note TEXT,
  note              TEXT
) STRICT;

CREATE TABLE supplier_claim_lines (
  id                 INTEGER PRIMARY KEY,
  claim_id           INTEGER NOT NULL REFERENCES supplier_claims(id) ON DELETE CASCADE,
  batch_id           INTEGER NOT NULL REFERENCES batches(id),
  item_id            INTEGER NOT NULL REFERENCES items(id),
  qty                INTEGER NOT NULL CHECK (qty > 0),
  unit_cost_piasters INTEGER NOT NULL,
  amount_piasters    INTEGER NOT NULL,
  rejected_qty       INTEGER NOT NULL DEFAULT 0,
  reject_reason      TEXT
) STRICT;

CREATE TABLE supplier_credit_notes (
  id              INTEGER PRIMARY KEY,
  supplier_id     INTEGER NOT NULL REFERENCES suppliers(id),
  claim_id        INTEGER REFERENCES supplier_claims(id),
  note_no         TEXT,
  amount_piasters INTEGER NOT NULL CHECK (amount_piasters > 0),
  occurred_at     TEXT NOT NULL,
  user_id         INTEGER REFERENCES users(id)
) STRICT;

CREATE INDEX supplier_claims_supplier ON supplier_claims (supplier_id, created_at);
CREATE INDEX supplier_credit_notes_supplier ON supplier_credit_notes (supplier_id, occurred_at);
