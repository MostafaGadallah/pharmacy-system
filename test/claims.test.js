'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const claims = require('../src/services/claims');
const { ingestInvoice } = require('../src/services/invoices');
const { makeDb, stockItem } = require('./helpers');

// The pharmacy buys from NILE every month, so the 3% pot is real money and not a rounding
// error. Without this the fixture's one small invoice would cap every claim at a few piasters
// and every test would be testing the cap instead of the thing it names.
function monthlyPurchases(db, amountPiasters = 2000000) {
  const supplier = db.prepare("SELECT * FROM suppliers WHERE code = 'NILE'").get();
  ingestInvoice(db, {
    supplierCode: 'NILE',
    invoiceNo: `VOL-${Math.random().toString(36).slice(2, 8)}`,
    invoiceDate: new Date().toISOString().slice(0, 10),
    headerDiscountPiasters: 0,
    lines: [
      {
        supplierCode: 'VOL-1',
        nameEn: 'Volume item',
        barcode: null,
        qty: amountPiasters / 1000,
        bonusQty: 0,
        unitPricePiasters: 1000,
        lineDiscountPiasters: 0,
        batchNo: 'VOL-1',
        expiryMonth: '2028-01',
      },
    ],
  });
  return supplier;
}

// One expired batch from NILE: 20 units at 10.00 cost, expiring 2026-09.
function expiredStock(db, { qty = 20, expiry = '2026-09', unitPrice = 1000, purchases = 2000000 } = {}) {
  const supplier = monthlyPurchases(db, purchases);
  const { item } = stockItem(db, {
    barcode: '6221000000205',
    pricePiasters: 2000,
    lots: [{ qty, expiry, unitPricePiasters: unitPrice, batchNo: 'EXP-1' }],
  });
  const batch = db.prepare('SELECT * FROM batches WHERE item_id = ?').get(item.id);
  return { item, batch, supplier };
}

test('claim check: the request clock is the end of the expiry month plus fifteen days, derived not typed', () => {
  assert.equal(claims.requestDueAt('2026-09'), '2026-10-15T23:59:59.999Z');
  assert.equal(claims.requestDueAt('2027-02'), '2027-03-15T23:59:59.999Z', 'February is not 30 days');
  assert.equal(claims.CLOCK_DAYS, 15);
});

test('claim check: a claim inside the 3% budget is created and counts against that month', () => {
  const db = makeDb();
  // 20,000.00 of purchases this month leaves a 600.00 pot; the batch is worth 200.00.
  const { batch, supplier } = expiredStock(db, { qty: 20, purchases: 2000000 });
  const month = new Date().toISOString().slice(0, 7);
  const before = claims.budget(db, supplier.id, month);
  assert.equal(before.cap, Math.floor((before.purchases * 300) / 10000));
  assert.ok(before.cap > 20000, 'the pot comfortably covers the claim');
  const claim = claims.createClaim(db, { supplierId: supplier.id, lines: [{ batchId: batch.id, qty: 20 }], userId: 1 });
  assert.equal(claim.total_piasters, 20000);
  assert.equal(claim.status, 'draft');
  const after = claims.budget(db, supplier.id, month);
  assert.equal(after.used, 20000, 'the claim counts against the month it was made in');
  assert.equal(after.remaining, after.cap - 20000);
});

test('claim check: a claim over the budget is refused, and the owner can override it with a reason', () => {
  const db = makeDb();
  // 2,000.00 of purchases leaves a 60.00 pot; the batch is worth 200.00, so it cannot fit.
  const { batch, supplier } = expiredStock(db, { qty: 20, purchases: 200000 });
  const month = new Date().toISOString().slice(0, 7);
  assert.ok(claims.budget(db, supplier.id, month).cap < 20000, 'the pot cannot cover the claim');
  assert.throws(() => claims.createClaim(db, { supplierId: supplier.id, lines: [{ batchId: batch.id, qty: 20 }], userId: 1 }), /claim_exceeds_budget/);
  assert.throws(
    () => claims.createClaim(db, { supplierId: supplier.id, lines: [{ batchId: batch.id, qty: 20 }], userId: 1, budgetOverrideNote: '   ' }),
    /claim_exceeds_budget/,
    'a blank reason is not a reason'
  );
  const claim = claims.createClaim(db, {
    supplierId: supplier.id,
    lines: [{ batchId: batch.id, qty: 20 }],
    userId: 1,
    budgetOverrideNote: 'المخزون منتهي والموزع وافق على الاستلام',
  });
  assert.equal(claim.total_piasters, 20000);
  assert.ok(claim.budget_override_note);
});

test('claim check: sending starts the collection clock at fifteen days, and only a draft can be sent', () => {
  const db = makeDb();
  const { batch, supplier } = expiredStock(db);
  const claim = claims.createClaim(db, { supplierId: supplier.id, lines: [{ batchId: batch.id, qty: 5 }], userId: 1, budgetOverrideNote: 'x' });
  const sentAt = '2026-12-20T10:00:00.000Z';
  const sent = claims.sendClaim(db, { claimId: claim.id, userId: 1, at: sentAt });
  assert.equal(sent.status, 'sent');
  assert.equal(sent.collection_due_at, '2027-01-04T10:00:00.000Z');
  assert.throws(() => claims.sendClaim(db, { claimId: claim.id, userId: 1 }), /claim_not_draft/);
});

test('claim check: a rejected line takes the value off the claim and leaves the stock alone', () => {
  const db = makeDb();
  const { batch, supplier } = expiredStock(db, { qty: 10 });
  const claim = claims.createClaim(db, { supplierId: supplier.id, lines: [{ batchId: batch.id, qty: 10 }], userId: 1, budgetOverrideNote: 'x' });
  const before = db.prepare('SELECT qty_on_hand FROM batches WHERE id = ?').get(batch.id).qty_on_hand;
  const line = claim.lines[0];
  const updated = claims.rejectLine(db, { lineId: line.id, qty: 4, reason: 'المندوب رفض', userId: 1 });
  assert.equal(db.prepare('SELECT qty_on_hand FROM batches WHERE id = ?').get(batch.id).qty_on_hand, before, 'the units never left, so nothing comes back');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM stock_movements WHERE type = 'supplier_return'").get().n, 0, 'a refusal is not a stock movement');
  assert.equal(updated.rejectedValue, 4000);
  assert.equal(updated.outstanding, claim.total_piasters - 4000);
  assert.equal(updated.status, 'partly_accepted');
  assert.throws(() => claims.rejectLine(db, { lineId: line.id, qty: 99 }), /reject_exceeds_line/);
  assert.throws(() => claims.rejectLine(db, { lineId: line.id, qty: 1 }), /reject_reason_required/, 'a rejection without a reason is not a record');
});

test('claim check: a credit note settles part of a claim and closing it takes the whole outstanding', () => {
  const db = makeDb();
  const { batch, supplier } = expiredStock(db, { qty: 10 });
  const claim = claims.createClaim(db, { supplierId: supplier.id, lines: [{ batchId: batch.id, qty: 10 }], userId: 1, budgetOverrideNote: 'x' });
  const partial = claims.addCreditNote(db, { claimId: claim.id, noteNo: 'CN-1', amountPiasters: 4000, userId: 1 });
  assert.equal(partial.credited, 4000);
  assert.equal(partial.outstanding, 6000);
  assert.equal(partial.status, 'credited');
  assert.throws(() => claims.addCreditNote(db, { claimId: claim.id, amountPiasters: 999999 }), /credit_note_exceeds_outstanding/);
  const closed = claims.addCreditNote(db, { claimId: claim.id, amountPiasters: 6000, userId: 1 });
  assert.equal(closed.outstanding, 0);
  assert.equal(closed.status, 'closed');
});

test('claim check: a claim cannot take more than the shelf holds, or stock from another supplier', () => {
  const db = makeDb();
  const { batch, supplier } = expiredStock(db, { qty: 5 });
  assert.throws(() => claims.createClaim(db, { supplierId: supplier.id, lines: [{ batchId: batch.id, qty: 99 }], budgetOverrideNote: 'x' }), /claim_qty_exceeds_stock/);
  const other = db.prepare("SELECT * FROM suppliers WHERE code = 'UNITED'").get();
  assert.throws(() => claims.createClaim(db, { supplierId: other.id, lines: [{ batchId: batch.id, qty: 1 }] }), /batch_not_from_supplier/);
  assert.throws(() => claims.createClaim(db, { supplierId: supplier.id, lines: [] }), /claim_lines_empty/);
});
