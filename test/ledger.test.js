'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { postMovement, LedgerError } = require('../src/services/ledger');
const { report } = require('../src/services/recompute');
const { ingestInvoice } = require('../src/services/invoices');
const { makeDb, line, invoiceInput } = require('./helpers');

function oneBatch(db, qty = 3) {
  const result = ingestInvoice(db, invoiceInput({ lines: [line({ qty, unitPricePiasters: 1000 })] }));
  const batch = db.prepare('SELECT * FROM batches WHERE purchase_invoice_line_id IN (SELECT id FROM purchase_invoice_lines WHERE invoice_id = ?)').get(result.invoiceId);
  return batch;
}

test('phase 1 check: a movement below zero is refused and nothing is written', () => {
  const db = makeDb();
  const batch = oneBatch(db, 3);
  const before = db.prepare('SELECT COUNT(*) AS n FROM stock_movements').get().n;

  assert.throws(
    () => postMovement(db, { item_id: batch.item_id, batch_id: batch.id, qty_delta: -5, type: 'adjustment' }),
    (error) => error instanceof LedgerError && error.code === 'negative_stock'
  );

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM stock_movements').get().n, before);
  assert.equal(db.prepare('SELECT qty_on_hand FROM batches WHERE id = ?').get(batch.id).qty_on_hand, 3);
  assert.equal(report(db).driftCount, 0);
});

test('an expired batch cannot be sold', () => {
  const db = makeDb();
  const result = ingestInvoice(db, invoiceInput({ lines: [line({ qty: 4, expiryMonth: '2020-01' })] }));
  const batch = db.prepare('SELECT * FROM batches WHERE purchase_invoice_line_id IN (SELECT id FROM purchase_invoice_lines WHERE invoice_id = ?)').get(result.invoiceId);
  assert.throws(
    () => postMovement(db, { item_id: batch.item_id, batch_id: batch.id, qty_delta: -1, type: 'sale' }),
    (error) => error instanceof LedgerError && error.code === 'batch_expired'
  );
});

test('the same movement key posts once', () => {
  const db = makeDb();
  const batch = oneBatch(db, 5);
  const movement = { item_id: batch.item_id, batch_id: batch.id, qty_delta: -2, type: 'adjustment', idempotency_key: 'k-1' };
  const first = postMovement(db, movement);
  const second = postMovement(db, movement);
  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM stock_movements WHERE idempotency_key = ?').get('k-1').n, 1);
  assert.equal(db.prepare('SELECT qty_on_hand FROM batches WHERE id = ?').get(batch.id).qty_on_hand, 3);
});

test('the recompute job reports drift and never repairs it', () => {
  const db = makeDb();
  const batch = oneBatch(db, 4);
  db.prepare('UPDATE batches SET qty_on_hand = qty_on_hand + 2 WHERE id = ?').run(batch.id);

  const result = report(db);
  assert.equal(result.driftCount, 1);
  assert.equal(result.drift[0].qty_on_hand, 6);
  assert.equal(result.drift[0].ledger_qty, 4);
  assert.equal(db.prepare('SELECT qty_on_hand FROM batches WHERE id = ?').get(batch.id).qty_on_hand, 6, 'the job must not fix the row');
});
