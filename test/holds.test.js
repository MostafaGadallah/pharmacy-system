'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const holds = require('../src/services/holds');
const { recordSale, resolveBarcode } = require('../src/services/sales');
const register = require('../src/services/register');
const { makeDb, stockItem } = require('./helpers');

function stocked(db, qty = 5, expiry = '2027-05') {
  return stockItem(db, { barcode: '6221000000109', pricePiasters: 4000, lots: [{ qty, expiry, batchNo: 'HLD-1' }] });
}

test('a hold takes units out of what can be sold, without touching the ledger', () => {
  const db = makeDb();
  const { item } = stocked(db, 5);
  const before = db.prepare('SELECT COUNT(*) AS n FROM stock_movements').get().n;

  const hold = holds.createHold(db, { itemId: item.id, qty: 3, userId: 1 });
  assert.equal(hold.qty, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM stock_movements').get().n, before, 'a hold is not a movement');
  assert.equal(db.prepare('SELECT qty_on_hand FROM batches WHERE item_id = ?').get(item.id).qty_on_hand, 5);

  const scan = resolveBarcode(db, '6221000000109');
  assert.equal(scan.onHand, 5);
  assert.equal(scan.held, 3);
  assert.equal(scan.available, 2);
});

test('held units cannot be sold to someone else', () => {
  const db = makeDb();
  const { item } = stocked(db, 5);
  holds.createHold(db, { itemId: item.id, qty: 3 });
  assert.throws(() => recordSale(db, { lines: [{ itemId: item.id, qty: 4 }], source: 'walk_in' }), /insufficient_stock/);
  const sale = recordSale(db, { lines: [{ itemId: item.id, qty: 2 }], source: 'walk_in' });
  assert.equal(sale.totals.totalPiasters, 8000);
  assert.equal(db.prepare('SELECT qty_on_hand FROM batches WHERE item_id = ?').get(item.id).qty_on_hand, 3);
});

test('releasing a hold puts the units back on sale', () => {
  const db = makeDb();
  const { item } = stocked(db, 5);
  const hold = holds.createHold(db, { itemId: item.id, qty: 3 });
  const released = holds.releaseHold(db, { holdId: hold.holdIds[0], userId: 1, reason: 'العميل مجاش' });
  assert.equal(released.qty, 3);
  assert.equal(resolveBarcode(db, '6221000000109').available, 5);
  const sale = recordSale(db, { lines: [{ itemId: item.id, qty: 5 }], source: 'walk_in' });
  assert.equal(sale.totals.totalPiasters, 20000);
});

test('a hold spans batches in expiry order', () => {
  const db = makeDb();
  const { item } = stockItem(db, {
    barcode: '6221000000116',
    lots: [
      { qty: 2, expiry: '2026-12', unitPricePiasters: 1000, batchNo: 'H-A' },
      { qty: 4, expiry: '2027-04', unitPricePiasters: 1000, batchNo: 'H-B' },
    ],
  });
  holds.createHold(db, { itemId: item.id, qty: 5 });
  const rows = db.prepare("SELECT b.batch_no, h.qty FROM holds h JOIN batches b ON b.id = h.batch_id ORDER BY h.id").all();
  assert.deepEqual(rows.map((r) => [r.batch_no, r.qty]), [['H-A', 2], ['H-B', 3]]);
});

test('an expired hold releases itself and the units return to sale', () => {
  const db = makeDb();
  const { item } = stocked(db, 4);
  holds.createHold(db, { itemId: item.id, qty: 4 });
  assert.equal(resolveBarcode(db, '6221000000109').available, 0);
  db.prepare('UPDATE holds SET expires_at = ?').run(new Date(Date.now() - 60000).toISOString());
  assert.equal(holds.sweepExpiredHolds(db), 1);
  assert.equal(resolveBarcode(db, '6221000000109').available, 4);
  assert.equal(db.prepare("SELECT release_reason FROM holds").get().release_reason, 'expired');
});

test('the hold duration comes from settings and can be set per hold', () => {
  const db = makeDb();
  const { item } = stocked(db, 6);
  db.prepare("UPDATE settings SET value = '6' WHERE key = 'hold_hours'").run();
  assert.equal(holds.holdHours(db), 6);
  const hold = holds.createHold(db, { itemId: item.id, qty: 1 });
  const hours = (new Date(hold.expiresAt) - Date.now()) / 3600000;
  assert.ok(hours > 5.5 && hours < 6.5, `expected about 6 hours, got ${hours}`);
});

test('an expired batch releases any hold sitting on it', () => {
  const db = makeDb();
  const { item } = stockItem(db, { barcode: '6221000000123', lots: [{ qty: 3, expiry: '2026-11', batchNo: 'EXP-H' }] });
  holds.createHold(db, { itemId: item.id, qty: 2 });
  register.scanExpired(db, { asOfMonth: '2026-12', userId: 1 });
  assert.equal(holds.activeHolds(db).length, 0);
  assert.equal(db.prepare('SELECT release_reason FROM holds').get().release_reason, 'batch_expired');
});
