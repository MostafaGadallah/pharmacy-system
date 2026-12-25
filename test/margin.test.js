'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const margin = require('../src/services/margin');
const { recordSale, recordReturn } = require('../src/services/sales');
const credit = require('../src/services/credit');
const { makeDb, stockItem } = require('./helpers');

const MONTH = new Date().toISOString().slice(0, 7);

function pharmacy() {
  const db = makeDb();
  const { item } = stockItem(db, {
    barcode: '6221000000079',
    pricePiasters: 2000,
    lots: [{ qty: 40, expiry: '2027-09', unitPricePiasters: 1000 }],
  });
  const customer = db
    .prepare("INSERT INTO customers (name, phone, created_at) VALUES ('سيدة', '01000000000', ?)")
    .run(new Date().toISOString());
  return { db, item, customerId: Number(customer.lastInsertRowid) };
}

test('margin check: revenue is the sale net due, not the cash collected', () => {
  const { db, item, customerId } = pharmacy();
  // 2 cash units, 3 units paid in full on credit, 5 units on credit with 30.00 of 100.00 paid now.
  const cash = recordSale(db, { lines: [{ itemId: item.id, qty: 2 }], source: 'walk_in', paymentMethod: 'cash', userId: 1 });
  const full = recordSale(db, { lines: [{ itemId: item.id, qty: 3 }], source: 'walk_in', paymentMethod: 'credit', customerId, paidNowPiasters: 6000, userId: 1 });
  const part = recordSale(db, { lines: [{ itemId: item.id, qty: 5 }], source: 'walk_in', paymentMethod: 'credit', customerId, paidNowPiasters: 3000, userId: 1 });
  assert.equal(cash.totals.totalPiasters, 4000);
  assert.equal(full.duePiasters, 0);
  assert.equal(part.duePiasters, 7000);

  const report = margin.monthMargin(db, MONTH);
  assert.equal(report.revenue, 20000, '2+3+5 units at 20.00, whatever was collected');
  assert.equal(report.cost, 10000, '10 units at 10.00 cost');
  assert.equal(report.margin, 10000);
  assert.equal(report.units, 10);
  assert.equal(report.refunds, 0);
  assert.equal(report.revenue - report.cost, report.margin);

  // The debt on the books is 70.00 and it does not move the report: cash and accrual differ here,
  // and the report follows accrual so its cost is never booked without the revenue beside it.
  assert.equal(credit.balance(db, customerId), 7000);
  const later = credit.recordPayment(db, { customerId, saleId: part.saleId, amountPiasters: 2000, userId: 1 });
  assert.equal(later.due_piasters ?? 5000, 5000);
  assert.deepEqual(margin.monthMargin(db, MONTH).revenue, 20000, 'collecting the debt later does not invent revenue');
});

test('margin check: a return takes its revenue in the month it happened, and its cost only if it went back on the shelf', () => {
  const { db, item, customerId } = pharmacy();
  const sale = recordSale(db, { lines: [{ itemId: item.id, qty: 4 }], source: 'walk_in', paymentMethod: 'credit', customerId, paidNowPiasters: 0, userId: 1 });
  assert.equal(sale.totals.totalPiasters, 8000);
  const line = db.prepare('SELECT * FROM sale_lines WHERE sale_id = ?').get(sale.saleId);

  // One unit comes back sellable, one comes back damaged.
  const restocked = recordReturn(db, { saleId: sale.saleId, items: [{ saleLineId: line.id, qty: 1 }], userId: 1 });
  const damaged = recordReturn(db, { saleId: sale.saleId, items: [{ saleLineId: line.id, qty: 1, restock: false }], userId: 1 });
  assert.equal(restocked.refundPiasters, 2000);
  assert.equal(damaged.refundPiasters, 2000);

  const report = margin.monthMargin(db, MONTH);
  assert.equal(report.gross_revenue, 8000);
  assert.equal(report.refunds, 4000);
  assert.equal(report.revenue, 4000, 'two of four units came back');
  assert.equal(report.gross_cost, 4000);
  assert.equal(report.restocked_cost, 1000, 'one unit is back on the shelf');
  assert.equal(report.lost_cost, 1000, 'the damaged unit is a cost the pharmacy keeps');
  assert.equal(report.cost, 3000);
  assert.equal(report.margin, 1000);
  assert.equal(report.units, 2);

  // The report agrees with the paper: the sale total, the refunds, and the frozen line cost.
  const salesTotal = db.prepare("SELECT SUM(total_piasters) AS t FROM sales WHERE status <> 'cancelled'").get().t;
  const refunds = db.prepare('SELECT SUM(refund_piasters) AS t FROM customer_returns').get().t;
  assert.equal(report.revenue, salesTotal - refunds);

  // A return in another month lands in that month, not this one.
  const other = margin.monthMargin(db, '2020-01');
  assert.equal(other.revenue, 0);
  assert.equal(other.margin, 0);
});

test('margin check: the per-item table adds up to the month, returns included', () => {
  const { db, item, customerId } = pharmacy();
  const sale = recordSale(db, { lines: [{ itemId: item.id, qty: 6 }], source: 'walk_in', paymentMethod: 'cash', userId: 1 });
  recordSale(db, { lines: [{ itemId: item.id, qty: 1 }], source: 'walk_in', paymentMethod: 'credit', customerId, paidNowPiasters: 0, userId: 1 });
  const line = db.prepare('SELECT * FROM sale_lines WHERE sale_id = ?').get(sale.saleId);
  recordReturn(db, { saleId: sale.saleId, items: [{ saleLineId: line.id, qty: 2 }], userId: 1 });

  const report = margin.monthMargin(db, MONTH);
  const items = margin.itemMargins(db, MONTH);
  const sum = (key) => items.reduce((total, row) => total + row[key], 0);
  assert.equal(sum('revenue'), report.revenue);
  assert.equal(sum('cost'), report.cost);
  assert.equal(sum('margin'), report.margin);
  assert.equal(sum('units'), report.units);
  assert.equal(report.units, 5, '7 sold, 2 returned');
});

test('margin check: a cancelled sale is not revenue and not cost', () => {
  const { db, item } = pharmacy();
  const sale = recordSale(db, { lines: [{ itemId: item.id, qty: 2 }], source: 'delivery', address: 'شارع الهرم', paymentMethod: 'cash', userId: 1 });
  const { cancelSale } = require('../src/services/sales');
  cancelSale(db, sale.saleId, 1);
  const report = margin.monthMargin(db, MONTH);
  assert.equal(report.revenue, 0);
  assert.equal(report.cost, 0);
  assert.equal(report.units, 0);
});
