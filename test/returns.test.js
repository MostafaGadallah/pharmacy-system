'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { recordSale, recordReturn, cancelSale, updateDeliveryStatus } = require('../src/services/sales');
const { makeDb, stockItem } = require('./helpers');

function soldSeven(db) {
  const { item } = stockItem(db, {
    barcode: '6221000000024',
    pricePiasters: 2000,
    lots: [
      { qty: 4, expiry: '2026-12', unitPricePiasters: 1000 },
      { qty: 3, expiry: '2027-03', unitPricePiasters: 900 },
    ],
  });
  const sale = recordSale(db, { lines: [{ itemId: item.id, qty: 7 }], source: 'walk_in', userId: 1 });
  const line = db.prepare('SELECT * FROM sale_lines WHERE sale_id = ?').get(sale.saleId);
  return { item, sale, line };
}

test('phase 2 check: a return of 7 goes back 4 then 3, and the earliest batch ends at zero on hand', () => {
  const db = makeDb();
  const { item, sale, line } = soldSeven(db);
  const result = recordReturn(db, { saleId: sale.saleId, items: [{ saleLineId: line.id, qty: 7 }], userId: 1 });

  assert.equal(result.refundPiasters, 14000);
  const batches = db.prepare('SELECT batch_no, expiry_month, qty_on_hand FROM batches WHERE item_id = ? ORDER BY expiry_month').all(item.id);
  assert.deepEqual(batches.map((b) => [b.expiry_month, b.qty_on_hand]), [['2026-12', 4], ['2027-03', 3]]);
  const back = db.prepare("SELECT qty_delta, batch_id FROM stock_movements WHERE type = 'customer_return' ORDER BY id").all();
  assert.deepEqual(back.map((m) => m.qty_delta), [4, 3]);
  assert.equal(db.prepare('SELECT returned_qty FROM sale_lines WHERE id = ?').get(line.id).returned_qty, 7);
});

test('returning more than was sold is refused', () => {
  const db = makeDb();
  const { sale, line } = soldSeven(db);
  assert.throws(() => recordReturn(db, { saleId: sale.saleId, items: [{ saleLineId: line.id, qty: 8 }] }), /return_exceeds_sold/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM customer_returns').get().n, 0);
});

test('a partial return leaves the rest sellable', () => {
  const db = makeDb();
  const { item, sale, line } = soldSeven(db);
  recordReturn(db, { saleId: sale.saleId, items: [{ saleLineId: line.id, qty: 2 }] });
  const onHand = db.prepare('SELECT SUM(qty_on_hand) AS n FROM batches WHERE item_id = ?').get(item.id).n;
  assert.equal(onHand, 2);
  assert.equal(db.prepare('SELECT returned_qty FROM sale_lines WHERE id = ?').get(line.id).returned_qty, 2);
});

test('a delivery can move through its statuses and cancel restocks everything', () => {
  const db = makeDb();
  const { item } = stockItem(db, { barcode: '6221000000031', pricePiasters: 1500, lots: [{ qty: 5, expiry: '2027-01', unitPricePiasters: 800 }] });
  const sale = recordSale(db, { lines: [{ itemId: item.id, qty: 3 }], source: 'delivery', address: 'الجيزة' });
  updateDeliveryStatus(db, sale.saleId, 'out_for_delivery', 1);
  assert.throws(() => updateDeliveryStatus(db, sale.saleId, 'pending', 1), /bad_transition/);
  cancelSale(db, sale.saleId, 1);
  assert.equal(db.prepare('SELECT status FROM sales WHERE id = ?').get(sale.saleId).status, 'cancelled');
  assert.equal(db.prepare('SELECT SUM(qty_on_hand) AS n FROM batches WHERE item_id = ?').get(item.id).n, 5);
});
