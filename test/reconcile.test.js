'use strict';

// A busy day, then ask the books whether they agree with themselves.
//
// Every number this system shows is derived from the ledger or from the sales themselves. This
// test walks one day through every path that moves stock or money, then checks the four
// relationships that must hold no matter what happened: batches against their movements, the
// customer's balance against the sales that still owe, the distributor's due against the invoices
// nobody paid, and the margin report against the sales it summarises.

const test = require('node:test');
const assert = require('node:assert/strict');
const { makeDb, stockItem, addCustomer } = require('./helpers');
const { ingestInvoice } = require('../src/services/invoices');
const { recordSale, recordReturn } = require('../src/services/sales');
const counts = require('../src/services/counts');
const claims = require('../src/services/claims');
const dues = require('../src/services/dues');
const credit = require('../src/services/credit');
const holds = require('../src/services/holds');
const margin = require('../src/services/margin');
const recompute = require('../src/services/recompute');

const MONTH = new Date().toISOString().slice(0, 7);

function day() {
  const db = makeDb();
  const supplier = db.prepare("SELECT * FROM suppliers WHERE code = 'NILE'").get();
  const fresh = stockItem(db, {
    barcode: '6221000000210',
    pricePiasters: 4000,
    lots: [
      { qty: 20, expiry: '2027-06', unitPricePiasters: 2500, batchNo: 'F-1' },
      { qty: 10, expiry: '2028-01', unitPricePiasters: 2600, batchNo: 'F-2' },
    ],
  });
  const expired = stockItem(db, {
    barcode: '6221000000211',
    pricePiasters: 5000,
    lots: [{ qty: 6, expiry: '2026-09', unitPricePiasters: 3000, batchNo: 'E-1' }],
  });
  const customerId = addCustomer(db, { name: 'عميل النهاردة', phone: '01000000002' });
  return { db, supplier, fresh, expired, customerId };
}

test('a day of trading leaves the books agreeing with themselves', () => {
  const { db, supplier, fresh, expired, customerId } = day();

  // A purchase invoice with a header discount, a line discount and bonus units.
  const invoice = ingestInvoice(db, {
    supplierId: supplier.id,
    invoiceNo: 'DAY-1',
    invoiceDate: new Date().toISOString().slice(0, 10),
    headerDiscountPiasters: 500,
    lines: [{
      supplierCode: 'DAY-CODE',
      nameEn: 'DAY ITEM',
      qty: 12,
      bonusQty: 1,
      unitPricePiasters: 2000,
      lineDiscountPiasters: 200,
      batchNo: 'DAY-LOT',
      expiryMonth: '2027-12',
    }],
    source: 'manual',
    userId: 1,
  });
  assert.ok(invoice.invoiceId);

  // A cash sale, a credit sale paid partly, a delivery order, and a return.
  const cash = recordSale(db, { lines: [{ itemId: fresh.item.id, qty: 3 }], source: 'walk_in', paymentMethod: 'cash', userId: 1 });
  const creditSale = recordSale(db, { lines: [{ itemId: fresh.item.id, qty: 4 }], source: 'walk_in', paymentMethod: 'credit', customerId, paidNowPiasters: 5000, userId: 1 });
  const delivery = recordSale(db, { lines: [{ itemId: fresh.item.id, qty: 1 }], source: 'delivery', address: 'شارع التحرير', paymentMethod: 'cash', userId: 1 });
  const line = db.prepare('SELECT * FROM sale_lines WHERE sale_id = ?').get(cash.saleId);
  recordReturn(db, { saleId: cash.saleId, items: [{ saleLineId: line.id, qty: 1 }], userId: 1 });

  // A hold, then a count that finds two units missing and one extra elsewhere.
  holds.createHold(db, { itemId: fresh.item.id, qty: 2, hours: 4, userId: 1 });
  const count = counts.startCount(db, { userId: 1, scopeType: 'items', itemIds: [fresh.item.id, expired.item.id] });
  const freshBatch = db.prepare("SELECT * FROM batches WHERE batch_no = 'F-1'").get();
  counts.recordCountLine(db, { countId: count.id, batchId: freshBatch.id, countedQty: freshBatch.qty_on_hand - 2, causeCode: 'unrecorded_sale', userId: 1 });
  counts.closeCount(db, { countId: count.id, userId: 1 });

  // An expired batch claimed, one line refused, a credit note, and a supplier payment.
  const expiredBatch = db.prepare("SELECT * FROM batches WHERE batch_no = 'E-1'").get();
  const claim = claims.createClaim(db, { supplierId: supplier.id, lines: [{ batchId: expiredBatch.id, qty: 4 }], userId: 1, budgetOverrideNote: 'اختبار' });
  claims.sendClaim(db, { claimId: claim.id, userId: 1 });
  const claimLine = db.prepare('SELECT * FROM supplier_claim_lines WHERE claim_id = ?').get(claim.id);
  claims.rejectLine(db, { lineId: claimLine.id, qty: 1, reason: 'المندوب رفض', userId: 1 });
  claims.addCreditNote(db, { claimId: claim.id, noteNo: 'DAY-CN', amountPiasters: 1000, userId: 1 });
  dues.recordSupplierPayment(db, { supplierId: supplier.id, amountPiasters: 20000, userId: 1 });

  // 1. Every batch holds exactly what its movements say.
  const drift = recompute.findDrift(db);
  assert.deepEqual(drift, [], `drift: ${JSON.stringify(drift)}`);

  // 2. The customer owes exactly what their sales still owe, and the payments add up.
  const dueSum = db.prepare('SELECT COALESCE(SUM(due_piasters),0) AS n FROM sales WHERE customer_id = ? AND status <> \'cancelled\'').get(customerId).n;
  assert.equal(credit.balance(db, customerId), dueSum);
  const paidRows = credit.payments(db, customerId).reduce((sum, p) => sum + p.amount_piasters, 0);
  const paidOnSales = db.prepare('SELECT COALESCE(SUM(paid_piasters),0) AS n FROM sales WHERE customer_id = ?').get(customerId).n;
  assert.equal(paidRows, paidOnSales, 'every piaster the customer paid is a payment row');

  // 3. The distributor is owed exactly the invoices nobody paid for.
  const [supplierDues] = dues.supplierDues(db, supplier.id);
  const invoicesTotal = db.prepare('SELECT COALESCE(SUM(total_piasters),0) AS n FROM purchase_invoices WHERE supplier_id = ?').get(supplier.id).n;
  const paid = db.prepare('SELECT COALESCE(SUM(amount_piasters),0) AS n FROM supplier_payments WHERE supplier_id = ?').get(supplier.id).n;
  const credited = db.prepare('SELECT COALESCE(SUM(amount_piasters),0) AS n FROM supplier_credit_notes WHERE supplier_id = ?').get(supplier.id).n;
  assert.equal(supplierDues.due, Math.max(0, invoicesTotal - paid - credited));
  const bucketSum = Object.values(supplierDues.buckets).reduce((a, b) => a + b, 0);
  assert.equal(bucketSum, supplierDues.due, 'the buckets are the due, split by age');

  // 4. The margin report is the sales, net of the returns, and nothing else.
  const report = margin.monthMargin(db, MONTH);
  const salesNet = db.prepare("SELECT COALESCE(SUM(l.net_piasters),0) AS n FROM sale_lines l JOIN sales s ON s.id = l.sale_id WHERE s.status <> 'cancelled'").get().n;
  const refunds = db.prepare('SELECT COALESCE(SUM(refund_piasters),0) AS n FROM customer_returns').get().n;
  assert.equal(report.revenue, salesNet - refunds);
  assert.equal(report.margin, report.revenue - report.cost);

  // 5. The claim's outstanding is its value less what was refused and what was credited.
  const finalClaim = claims.getClaim(db, claim.id);
  assert.equal(finalClaim.outstanding, finalClaim.total_piasters - finalClaim.rejectedValue - finalClaim.credited);

  // And the cancelled delivery puts its units back: cancel it and re-check the ledger.
  const { cancelSale } = require('../src/services/sales');
  cancelSale(db, delivery.saleId, 1);
  assert.deepEqual(recompute.findDrift(db), [], 'cancelling a delivery leaves no drift');
});
