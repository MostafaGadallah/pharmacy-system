'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ingestInvoice } = require('../src/services/invoices');
const { makeDb, line, invoiceInput } = require('./helpers');

test('phase 1 check: 20 lines with bonus create 20 batches and the costs sum to the invoice total', () => {
  const db = makeDb();
  const lines = [];
  for (let i = 0; i < 20; i += 1) {
    lines.push(
      line({
        qty: 5 + i,
        bonusQty: i < 3 ? 2 : 0,
        unitPricePiasters: 700 + i * 13,
        lineDiscountPiasters: i === 4 ? 250 : 0,
        expiryMonth: `2027-${String((i % 12) + 1).padStart(2, '0')}`,
      })
    );
  }
  const result = ingestInvoice(db, invoiceInput({ lines, headerDiscountPiasters: 12345 }));

  assert.equal(result.batchCount, 20);
  assert.equal(result.duplicate, false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM batches').get().n, 20);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM stock_movements').get().n, 20);

  const invoice = db.prepare('SELECT * FROM purchase_invoices WHERE id = ?').get(result.invoiceId);
  const summed = db
    .prepare('SELECT SUM(unit_cost_piasters * qty_on_hand + cost_remainder_piasters) AS v FROM batches')
    .get().v;
  assert.equal(summed, invoice.total_piasters);
  assert.equal(invoice.total_piasters, invoice.subtotal_piasters - invoice.discount_piasters);

  const bonusBatch = db
    .prepare('SELECT b.qty_on_hand, l.qty, l.bonus_qty, l.unit_cost_piasters FROM batches b JOIN purchase_invoice_lines l ON l.id = b.purchase_invoice_line_id ORDER BY l.line_no LIMIT 1')
    .get();
  assert.equal(bonusBatch.qty_on_hand, bonusBatch.qty + bonusBatch.bonus_qty);
});

test('phase 1 check: posting the same invoice twice creates nothing new', () => {
  const db = makeDb();
  const input = invoiceInput({ invoiceNo: 'INV-777', lines: [line(), line()] });
  const first = ingestInvoice(db, input);
  const second = ingestInvoice(db, input);

  assert.equal(first.duplicate, false);
  assert.equal(second.duplicate, true);
  assert.equal(second.invoiceId, first.invoiceId);
  assert.equal(second.replayed, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM purchase_invoices').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM batches').get().n, 2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM stock_movements').get().n, 2);
});

test('the same invoice number under a new key is still refused as a duplicate', () => {
  const db = makeDb();
  const input = invoiceInput({ invoiceNo: 'INV-888', lines: [line()] });
  ingestInvoice(db, input);
  const again = ingestInvoice(db, { ...input, idempotencyKey: 'a-different-key' });
  assert.equal(again.duplicate, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM purchase_invoices').get().n, 1);
});

test('supplier item codes become a stable mapping for the next invoice', () => {
  const db = makeDb();
  ingestInvoice(db, invoiceInput({ invoiceNo: 'INV-A', lines: [line({ supplierCode: 'X1', nameEn: 'Panadol 500' })] }));
  ingestInvoice(db, invoiceInput({ invoiceNo: 'INV-B', lines: [line({ supplierCode: 'X1', nameEn: 'اسم مختلف تماما' })] }));
  const items = db.prepare('SELECT COUNT(*) AS n FROM items').get().n;
  assert.equal(items, 1, 'the second line must reuse the item mapped to supplier code X1');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM supplier_item_codes').get().n, 1);
});

test('an invoice line without a batch or expiry is refused and leaves nothing behind', () => {
  const db = makeDb();
  assert.throws(
    () => ingestInvoice(db, invoiceInput({ lines: [line({ batchNo: '' })] })),
    /batch_missing/
  );
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM purchase_invoices').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM batches').get().n, 0);
});

test('the monthly budget records 3% of the invoice value', () => {
  const db = makeDb();
  ingestInvoice(db, invoiceInput({ invoiceDate: '2026-12-20', lines: [line({ qty: 100, unitPricePiasters: 1000 })] }));
  const budget = db.prepare('SELECT * FROM monthly_budgets').get();
  assert.equal(budget.month, '2026-12');
  assert.equal(budget.purchases_piasters, 100000);
  assert.equal(budget.cap_piasters, 3000);
});
