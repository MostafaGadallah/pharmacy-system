'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const credit = require('../src/services/credit');
const { recordSale, recordReturn } = require('../src/services/sales');
const { makeDb, stockItem, addCustomer } = require('./helpers');

function stocked(db, qty = 20, price = 2500) {
  return stockItem(db, { barcode: '6221000000093', pricePiasters: price, lots: [{ qty, expiry: '2027-05', batchNo: 'CR-1' }] });
}

test('credit check: buying for 1,000 and paying 800 leaves 200 owed on the customer', () => {
  const db = makeDb();
  const { item } = stocked(db, 20, 1000);
  const customerId = addCustomer(db, { name: 'منى' });
  const sale = recordSale(db, {
    lines: [{ itemId: item.id, qty: 1 }],
    source: 'walk_in',
    customerId,
    paymentMethod: 'credit',
    paidNowPiasters: 800,
    userId: 1,
  });
  assert.equal(sale.totals.totalPiasters, 1000);
  assert.equal(sale.duePiasters, 200);
  const row = db.prepare('SELECT * FROM sales WHERE id = ?').get(sale.saleId);
  assert.equal(row.payment_status, 'partial');
  assert.equal(row.paid_piasters, 800);
  assert.equal(row.due_piasters, 200);
  assert.equal(credit.balance(db, customerId), 200);
  assert.equal(credit.unpaidSales(db, customerId).length, 1);
  assert.equal(credit.payments(db, customerId).length, 1, 'the 800 paid at the counter is a payment row like any other');
});

test('credit check: a credit sale needs a customer, and the amount paid cannot exceed the total', () => {
  const db = makeDb();
  const { item } = stocked(db);
  assert.throws(() => recordSale(db, { lines: [{ itemId: item.id, qty: 1 }], source: 'walk_in', paymentMethod: 'credit' }), /credit_requires_customer/);
  const customerId = addCustomer(db, { name: 'منى' });
  assert.throws(
    () => recordSale(db, { lines: [{ itemId: item.id, qty: 1 }], source: 'walk_in', customerId, paymentMethod: 'credit', paidNowPiasters: 99999 }),
    /paid_now_invalid/
  );
});

test('credit check: paying the rest clears the balance, and a payment cannot exceed what is owed', () => {
  const db = makeDb();
  const { item } = stocked(db, 20, 1000);
  const customerId = addCustomer(db, { name: 'منى' });
  const sale = recordSale(db, { lines: [{ itemId: item.id, qty: 1 }], source: 'walk_in', customerId, paymentMethod: 'credit', paidNowPiasters: 800 });
  assert.throws(() => credit.recordPayment(db, { customerId, saleId: sale.saleId, amountPiasters: 500 }), /payment_exceeds_due/);
  assert.throws(() => credit.recordPayment(db, { customerId, saleId: sale.saleId, amountPiasters: 0 }), /payment_amount_invalid/);
  const result = credit.recordPayment(db, { customerId, saleId: sale.saleId, amountPiasters: 200, method: 'cash', userId: 1 });
  assert.equal(result.due, 0);
  assert.equal(credit.balance(db, customerId), 0);
  assert.equal(db.prepare('SELECT payment_status FROM sales WHERE id = ?').get(sale.saleId).payment_status, 'paid');
});

test('credit check: money on account never touches stock or the ledger', () => {
  const db = makeDb();
  const { item } = stocked(db, 20, 1000);
  const customerId = addCustomer(db, { name: 'منى' });
  const before = db.prepare("SELECT COUNT(*) AS n FROM stock_movements WHERE type = 'adjustment'").get().n;
  const qtyBefore = db.prepare('SELECT qty_on_hand FROM batches WHERE item_id = ?').get(item.id).qty_on_hand;
  const sale = recordSale(db, { lines: [{ itemId: item.id, qty: 2 }], source: 'walk_in', customerId, paymentMethod: 'credit' });
  credit.recordPayment(db, { customerId, saleId: sale.saleId, amountPiasters: 500, method: 'cash' });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM stock_movements WHERE type = 'adjustment'").get().n, before);
  assert.equal(db.prepare('SELECT qty_on_hand FROM batches WHERE item_id = ?').get(item.id).qty_on_hand, qtyBefore - 2, 'only the sale moved stock');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM stock_movements WHERE type = 'sale'").get().n, 1);
});

test('credit check: a return on an unpaid sale reduces the debt before any cash goes back', () => {
  const db = makeDb();
  const { item } = stocked(db, 20, 1000);
  const customerId = addCustomer(db, { name: 'منى' });
  const sale = recordSale(db, { lines: [{ itemId: item.id, qty: 2 }], source: 'walk_in', customerId, paymentMethod: 'credit' });
  assert.equal(credit.balance(db, customerId), 2000);
  const line = db.prepare('SELECT * FROM sale_lines WHERE sale_id = ?').get(sale.saleId);
  recordReturn(db, { saleId: sale.saleId, items: [{ saleLineId: line.id, qty: 1 }], userId: 1 });
  assert.equal(credit.balance(db, customerId), 1000, 'the returned unit comes off what is owed, not out of the drawer');
});

test('credit check: a credit sale bills the net after the discount, and the statement shows the discount as its own line', () => {
  const db = makeDb();
  const { item } = stocked(db, 20, 1000);
  const customerId = addCustomer(db, { name: 'منى', discountBp: 500 }); // 5% on the customer
  const sale = recordSale(db, { lines: [{ itemId: item.id, qty: 1 }], source: 'walk_in', customerId, paymentMethod: 'credit', role: 'owner' });
  assert.equal(sale.totals.subtotalPiasters, 1000);
  assert.equal(sale.totals.discountPiasters, 50);
  assert.equal(sale.totals.totalPiasters, 950);
  assert.equal(sale.duePiasters, 950, 'the customer owes the net, not the gross');

  const saleRow = db.prepare('SELECT * FROM sales WHERE id = ?').get(sale.saleId);
  assert.equal(saleRow.total_piasters, 950);
  assert.equal(saleRow.due_piasters, 950);
  assert.equal(credit.balance(db, customerId), 950);

  const rows = credit.statement(db, customerId);
  const charge = rows.find((r) => r.kind === 'sale');
  assert.equal(charge.charge, 1000, 'the statement charges the gross on its own line');
  assert.equal(charge.discount, 50, 'and shows the discount as its own line');
  assert.equal(rows[rows.length - 1].balance, 950, 'the balance is the net, the same number the ledger shows');
});

test('credit check: a cash sale is paid in full and owes nothing, and the statement runs a balance', () => {
  const db = makeDb();
  const { item } = stocked(db, 20, 1000);
  const customerId = addCustomer(db, { name: 'منى' });
  const cash = recordSale(db, { lines: [{ itemId: item.id, qty: 1 }], source: 'walk_in', customerId, paymentMethod: 'cash' });
  const cashRow = db.prepare('SELECT * FROM sales WHERE id = ?').get(cash.saleId);
  assert.equal(cashRow.payment_status, 'paid');
  assert.equal(cashRow.due_piasters, 0);

  const owed = recordSale(db, { lines: [{ itemId: item.id, qty: 2 }], source: 'walk_in', customerId, paymentMethod: 'credit', paidNowPiasters: 500 });
  credit.recordPayment(db, { customerId, saleId: owed.saleId, amountPiasters: 500, method: 'card' });
  const rows = credit.statement(db, customerId);
  const payments = rows.filter((r) => r.kind === 'payment');
  const charges = rows.filter((r) => r.kind === 'sale');
  assert.equal(charges.reduce((sum, r) => sum + r.charge, 0), 3000, 'both sales are charges on the statement');
  assert.equal(payments.reduce((sum, r) => sum + r.credit, 0), 2000, 'the cash sale settled itself, then 500 at the counter and 500 by card');
  assert.equal(rows[rows.length - 1].balance, 1000, 'what is left is the 2,000 sale less the 1,000 paid against it');
  assert.equal(rows[0].kind, 'sale');
  assert.equal(rows[0].charge, 1000);
});
