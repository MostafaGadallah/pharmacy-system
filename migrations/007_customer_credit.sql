-- Credit sales. A sale already knows its total; now it knows how much of that total was
-- paid when it was made and how much is still owed, so a customer can owe money.
ALTER TABLE sales ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'paid';
ALTER TABLE sales ADD COLUMN paid_piasters INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sales ADD COLUMN due_piasters INTEGER NOT NULL DEFAULT 0;

-- Everything sold before credit existed was paid in full at the counter.
UPDATE sales SET paid_piasters = total_piasters, due_piasters = 0, payment_status = 'paid';

-- One row per payment against a sale. A payment is money, not stock: it never touches the
-- ledger, and the balance of a customer is derived from these rows plus the sales' dues.
CREATE TABLE customer_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  sale_id INTEGER NOT NULL REFERENCES sales(id),
  amount_piasters INTEGER NOT NULL,
  method TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  user_id INTEGER REFERENCES users(id),
  shift_id INTEGER REFERENCES shifts(id),
  note TEXT
) STRICT;

CREATE INDEX customer_payments_customer ON customer_payments (customer_id, occurred_at);
CREATE INDEX customer_payments_sale ON customer_payments (sale_id);
CREATE INDEX sales_customer_due ON sales (customer_id, due_piasters);
