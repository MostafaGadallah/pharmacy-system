'use strict';

const { immediate, audit } = require('../db');

const METHODS = new Set(['cash', 'card', 'wallet']);
const nowIso = () => new Date().toISOString();

function round(value, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${label}_invalid`);
  return n;
}

// A customer's balance is derived, never stored: the sum of what their sales still owe.
// A stored balance would be a second truth that drifts the first time something is edited.
function balance(db, customerId) {
  const row = db
    .prepare("SELECT COALESCE(SUM(due_piasters), 0) AS due FROM sales WHERE customer_id = ? AND status <> 'cancelled'")
    .get(Number(customerId));
  return row?.due ?? 0;
}

function unpaidSales(db, customerId) {
  return db
    .prepare(
      `SELECT s.id, s.occurred_at, s.total_piasters, s.paid_piasters, s.due_piasters, s.payment_status, s.source,
              (SELECT COALESCE(SUM(l.qty), 0) FROM sale_lines l WHERE l.sale_id = s.id) AS units
         FROM sales s
        WHERE s.customer_id = ? AND s.status <> 'cancelled' AND s.due_piasters > 0
        ORDER BY s.occurred_at ASC, s.id ASC`
    )
    .all(Number(customerId));
}

function payments(db, customerId) {
  return db
    .prepare(
      `SELECT p.*, u.name AS staff_name FROM customer_payments p LEFT JOIN users u ON u.id = p.user_id
        WHERE p.customer_id = ? ORDER BY p.occurred_at DESC, p.id DESC`
    )
    .all(Number(customerId));
}

// The statement reads like a bank statement: every sale is a charge, every payment a credit,
// and the running balance is what the customer owes after each row.
function statement(db, customerId) {
  // A sale is charged at its gross, and any discount is its own line, so the customer can see
  // why they are asked for less than the invoice says. The running balance uses the net, which
  // is the same number the sale's due was computed from.
  const rows = db
    .prepare(
      `SELECT 'sale' AS kind, s.id AS ref, s.occurred_at AS at, s.subtotal_piasters AS charge,
              s.discount_piasters AS discount, 0 AS credit FROM sales s
        WHERE s.customer_id = ? AND s.status <> 'cancelled'
       UNION ALL
       SELECT 'payment' AS kind, p.sale_id AS ref, p.occurred_at AS at, 0 AS charge, 0 AS discount, p.amount_piasters AS credit
         FROM customer_payments p WHERE p.customer_id = ?`
    )
    .all(Number(customerId), Number(customerId))
    // Order is fixed and total: by time, then a sale before the payment that settles it when
    // both land in the same millisecond, then by reference. A comparator that only sometimes
    // answers leaves the running balance to chance.
    .sort((a, b) => {
      if (a.at !== b.at) return a.at < b.at ? -1 : 1;
      if (a.kind !== b.kind) return a.kind === 'sale' ? -1 : 1;
      return a.ref - b.ref;
    });
  let running = 0;
  return rows.map((row) => {
    running += row.charge - row.discount - row.credit;
    return { ...row, balance: running };
  });
}

function paymentStatusFor(total, paid, due) {
  if (due === 0) return 'paid';
  if (paid > 0) return 'partial';
  return 'unpaid';
}

// A payment against one sale. It cannot exceed what that sale still owes, because a payment
// larger than the debt is a refund, and a refund is a different act with its own paper trail.
function recordPayment(db, { customerId, saleId, amountPiasters, method = 'cash', userId = null, shiftId = null, note = null, at = null }) {
  const amount = Number(amountPiasters);
  if (!Number.isInteger(amount) || amount <= 0) throw new Error('payment_amount_invalid');
  if (!METHODS.has(method)) throw new Error('payment_method_invalid');
  return immediate(db, () => {
    const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(Number(saleId));
    if (!sale) throw new Error('sale_not_found');
    if (Number(sale.customer_id) !== Number(customerId)) throw new Error('sale_customer_mismatch');
    if (sale.status === 'cancelled') throw new Error('sale_cancelled');
    if (amount > sale.due_piasters) throw new Error('payment_exceeds_due');
    const paid = sale.paid_piasters + amount;
    const due = sale.due_piasters - amount;
    const info = db
      .prepare(
        'INSERT INTO customer_payments (customer_id, sale_id, amount_piasters, method, occurred_at, user_id, shift_id, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run(Number(customerId), sale.id, amount, method, at ?? nowIso(), userId, shiftId, note);
    db.prepare('UPDATE sales SET paid_piasters = ?, due_piasters = ?, payment_status = ? WHERE id = ?').run(
      paid,
      due,
      paymentStatusFor(sale.total_piasters, paid, due),
      sale.id
    );
    audit(db, { userId, action: 'customer.payment', entity: 'customer_payment', entityId: info.lastInsertRowid, after: { customer_id: Number(customerId), sale_id: sale.id, amount, due } });
    return { paymentId: Number(info.lastInsertRowid), paid, due };
  });
}

module.exports = { METHODS, balance, unpaidSales, payments, statement, recordPayment, paymentStatusFor };
