'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const reorder = require('../src/services/reorder');
const { createHold } = require('../src/services/holds');
const { recordSale } = require('../src/services/sales');
const { makeDb, stockItem } = require('./helpers');

function stocked(db, qty = 10, barcode = '6221000000109', price = 2000) {
  return stockItem(db, { barcode, pricePiasters: price, lots: [{ qty, expiry: '2027-05', batchNo: 'RO-1' }] });
}

test('reorder check: an item at or under its minimum appears once in the digest, with what is left and what to order', () => {
  const db = makeDb();
  const { item } = stocked(db, 6);
  reorder.setPoints(db, { itemId: item.id, reorderMin: 10, reorderQty: 40, userId: 1 });
  const lines = reorder.digest(db);
  assert.equal(lines.length, 1, 'one line for the item, not one per batch or per day');
  assert.equal(lines[0].on_hand, 6);
  assert.equal(lines[0].minimum, 10);
  assert.equal(lines[0].suggested_qty, 40, 'the quantity the owner set wins');
});

test('reorder check: an item above its minimum is not in the digest, and an item with no minimum is never in it', () => {
  const db = makeDb();
  const a = stocked(db, 50, '6221000000116').item;
  const b = stocked(db, 2, '6221000000123').item;
  reorder.setPoints(db, { itemId: a.id, reorderMin: 10 });
  assert.equal(reorder.digest(db).length, 0, 'no minimum means no alert, and plenty of stock means no alert');
  reorder.setPoints(db, { itemId: b.id, reorderMin: 5 });
  const lines = reorder.digest(db);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].item_id, b.id);
});

test('reorder check: held units are not available, so a hold can push an item into the digest', () => {
  const db = makeDb();
  const { item } = stocked(db, 10);
  reorder.setPoints(db, { itemId: item.id, reorderMin: 8 });
  assert.equal(reorder.digest(db).length, 0, 'ten on hand is above a minimum of eight');
  createHold(db, { itemId: item.id, qty: 3, userId: 1 });
  const lines = reorder.digest(db);
  assert.equal(lines.length, 1, 'seven sellable is under eight, even though ten are on the shelf');
  assert.equal(lines[0].on_hand, 7);
});

test('reorder check: the suggested quantity covers the next fortnight at the rate the item actually sells', () => {
  const db = makeDb();
  const { item } = stocked(db, 20);
  const shift = db.prepare('INSERT INTO shifts (user_id, opened_at) VALUES (1, ?)').run(new Date(Date.now() - 86400000).toISOString());
  recordSale(db, { lines: [{ itemId: item.id, qty: 14 }], source: 'walk_in', userId: 1, shiftId: Number(shift.lastInsertRowid) });
  // 14 sold in the window: 0.47 a day, so a fortnight is 7 units of cover on top of the gap.
  reorder.setPoints(db, { itemId: item.id, reorderMin: 10 });
  const lines = reorder.digest(db);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].sold_window, 14);
  assert.equal(lines[0].suggested_qty, 10 - 6 + 7);
  assert.ok(lines[0].days_cover !== null, 'days of cover is reported when the item sells');
});

test('reorder check: points are validated', () => {
  const db = makeDb();
  const { item } = stocked(db, 5);
  assert.throws(() => reorder.setPoints(db, { itemId: item.id, reorderMin: -1 }), /reorder_min_invalid/);
  assert.throws(() => reorder.setPoints(db, { itemId: item.id, reorderQty: 0 }), /reorder_qty_invalid/);
  assert.throws(() => reorder.setPoints(db, { itemId: 9999, reorderMin: 5 }), /item_not_found/);
  const saved = reorder.setPoints(db, { itemId: item.id, reorderMin: '4', reorderQty: '12' });
  assert.equal(saved.reorder_min, 4);
  assert.equal(saved.reorder_qty, 12);
});
