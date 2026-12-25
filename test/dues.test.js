'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dues = require('../src/services/dues');
const margin = require('../src/services/margin');
const { recordSale } = require('../src/services/sales');
const { makeDb, stockItem } = require('./helpers');
const { ingestInvoice } = require('../src/services/invoices');

function invoice(db, { invoiceNo, date, qty = 10, unitPrice = 10000, code = 'NILE' }) {
  return ingestInvoice(db, {
    supplierCode: code,
    invoiceNo,
    invoiceDate: date,
    headerDiscountPiasters: 0,
    lines: [{ supplierCode: `${code}-${invoiceNo}`, nameEn: `Item ${invoiceNo}`, barcode: null, qty, bonusQty: 0, unitPricePiasters: unitPrice, lineDiscountPiasters: 0, batchNo: `B-${invoiceNo}`, expiryMonth: '2027-12' }],
  });
}

function daysAgo(n) {
  return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
}

test('dues check: payments settle the oldest invoice first, and the ageing buckets follow', () => {
  const db = makeDb();
  const supplier = db.prepare("SELECT * FROM suppliers WHERE code = 'NILE'").get();
  invoice(db, { invoiceNo: 'OLD', date: daysAgo(100), qty: 10, unitPrice: 10000 }); // 1,000.00
  invoice(db, { invoiceNo: 'NEW', date: daysAgo(10), qty: 10, unitPrice: 5000 }); // 500.00
  dues.recordSupplierPayment(db, { supplierId: supplier.id, amountPiasters: 40000, userId: 1 }); // 400.00

  const [row] = dues.supplierDues(db, supplier.id);
  assert.equal(row.purchases, 150000);
  assert.equal(row.paid, 40000);
  assert.equal(row.due, 110000);
  assert.equal(row.invoices.length, 2);
  assert.equal(row.invoices[0].invoice_no, 'OLD', 'the old invoice is still the one carrying the debt');
  assert.equal(row.invoices[0].outstanding, 60000, '1,000.00 less the whole payment');
  assert.equal(row.invoices[1].outstanding, 50000, 'the new invoice is untouched');
  assert.equal(row.buckets.over_90, 60000);
  assert.equal(row.buckets['0_30'], 50000);
  assert.equal(row.buckets['31_60'], 0);
});

test('dues check: credit notes reduce what is owed just like a payment', () => {
  const db = makeDb();
  const supplier = db.prepare("SELECT * FROM suppliers WHERE code = 'NILE'").get();
  invoice(db, { invoiceNo: 'ONE', date: daysAgo(5), qty: 10, unitPrice: 10000 });
  db.prepare('INSERT INTO supplier_credit_notes (supplier_id, claim_id, note_no, amount_piasters, occurred_at, user_id) VALUES (?, NULL, ?, ?, ?, 1)')
    .run(supplier.id, 'CN-1', 25000, new Date().toISOString());
  const [row] = dues.supplierDues(db, supplier.id);
  assert.equal(row.credited, 25000);
  assert.equal(row.due, 75000);
  assert.equal(row.invoices[0].outstanding, 75000);
});

test('dues check: a payment bigger than the debt is kept as unapplied rather than lost', () => {
  const db = makeDb();
  const supplier = db.prepare("SELECT * FROM suppliers WHERE code = 'NILE'").get();
  invoice(db, { invoiceNo: 'SMALL', date: daysAgo(3), qty: 10, unitPrice: 1000 });
  dues.recordSupplierPayment(db, { supplierId: supplier.id, amountPiasters: 15000 });
  const [row] = dues.supplierDues(db, supplier.id);
  assert.equal(row.due, 0, 'an overpayment is not a negative debt');
  assert.equal(row.prepaid, 5000, 'it shows as money held with the distributor');
  assert.equal(row.unapplied, 5000, 'the overpayment is visible, not swallowed');
  assert.equal(row.invoices.length, 0);
  assert.throws(() => dues.recordSupplierPayment(db, { supplierId: supplier.id, amountPiasters: 0 }), /supplier_payment_invalid/);
});

test('margin check: the report reconciles to the frozen line costs and the revenue, to the piaster', () => {
  const db = makeDb();
  const { item } = stockItem(db, { barcode: '6221000000301', pricePiasters: 5000, lots: [{ qty: 10, expiry: '2027-05', unitPricePiasters: 3000, batchNo: 'M-1' }] });
  recordSale(db, { lines: [{ itemId: item.id, qty: 3 }], source: 'walk_in' });
  recordSale(db, { lines: [{ itemId: item.id, qty: 2 }], source: 'phone' });
  const month = new Date().toISOString().slice(0, 7);
  const report = margin.monthMargin(db, month);
  const lines = db
    .prepare(
      `SELECT SUM(l.net_piasters) AS revenue, SUM(l.cost_piasters) AS cost, SUM(l.margin_piasters) AS margin, SUM(l.qty) AS units
         FROM sale_lines l JOIN sales s ON s.id = l.sale_id WHERE s.status <> 'cancelled' AND substr(s.occurred_at,1,7) = ?`
    )
    .get(month);
  assert.equal(report.revenue, lines.revenue);
  assert.equal(report.cost, lines.cost);
  assert.equal(report.margin, lines.margin);
  assert.equal(report.revenue - report.cost, report.margin);
  assert.equal(report.units, 5);
  assert.equal(report.sales, 2);
  const items = margin.itemMargins(db, month);
  assert.equal(items[0].margin, lines.margin);
});
