-- supplier_payments already exists from the first schema (id, supplier_id, amount_piasters,
-- paid_at, reference). Dues and ageing only needed the indexes to read it by supplier and date.
CREATE INDEX IF NOT EXISTS supplier_payments_supplier ON supplier_payments (supplier_id, paid_at);
CREATE INDEX IF NOT EXISTS supplier_credit_notes_claim ON supplier_credit_notes (claim_id);
