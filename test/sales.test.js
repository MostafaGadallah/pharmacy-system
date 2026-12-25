'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveBarcode, recordSale, quoteSale } = require('../src/services/sales');
const { makeDb, stockItem, addCustomer } = require('./helpers');

function twoLotItem(db) {
  return stockItem(db, {
    barcode: '6221000000017',
    pricePiasters: 2000,
    lots: [
      { qty: 3, expiry: '2027-03', unitPricePiasters: 900 },
      { qty: 4, expiry: '2026-12', unitPricePiasters: 1000 },
    ],
  });
}

test('phase 2 check: scanning shows the on-hand split by batch, earliest expiry first', () => {
  const db = makeDb();
  const { item } = twoLotItem(db);
  const found = resolveBarcode(db, '6221000000017');
  assert.equal(found.item.id, item.id);
  assert.equal(found.available, 7);
  assert.deepEqual(found.batches.map((b) => b.expiry_month), ['2026-12', '2027-03']);
  assert.equal(found.item.pricePiasters, 2000);
});

test('phase 2 check: a sale of 7 takes 4 from the earliest batch then 3', () => {
  const db = makeDb();
  const { item } = twoLotItem(db);
  const result = recordSale(db, { lines: [{ itemId: item.id, qty: 7 }], source: 'walk_in', userId: 1 });

  assert.equal(result.totals.totalPiasters, 14000);
  const allocations = db.prepare('SELECT a.*, b.expiry_month FROM batch_allocations a JOIN batches b ON b.id = a.batch_id ORDER BY a.id').all();
  assert.deepEqual(allocations.map((a) => [a.expiry_month, a.qty]), [['2026-12', 4], ['2027-03', 3]]);
  assert.equal(db.prepare("SELECT SUM(qty_on_hand) AS n FROM batches WHERE item_id = ?").get(item.id).n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM stock_movements WHERE type = ?').get('sale').n, 2);
});

test('phase 2 check: margin is revenue minus the cost of the units actually taken', () => {
  const db = makeDb();
  const { item } = twoLotItem(db);
  const result = recordSale(db, { lines: [{ itemId: item.id, qty: 7 }], source: 'walk_in', userId: 1 });
  assert.equal(result.totals.costPiasters, 4 * 1000 + 3 * 900);
  assert.equal(result.totals.marginPiasters, 14000 - 6700);
  const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(result.saleId);
  assert.equal(sale.margin_piasters, 14000 - 6700);
  const line = db.prepare('SELECT * FROM sale_lines WHERE sale_id = ?').get(result.saleId);
  assert.equal(line.cost_piasters, 6700);
  assert.equal(line.margin_piasters, 7300);
});

test('phase 2 check: a delivery sale needs an address, a walk-in completes at payment', () => {
  const db = makeDb();
  const { item } = twoLotItem(db);
  assert.throws(() => recordSale(db, { lines: [{ itemId: item.id, qty: 1 }], source: 'delivery', address: '  ' }), /delivery_address_required/);

  const walkIn = recordSale(db, { lines: [{ itemId: item.id, qty: 1 }], source: 'walk_in' });
  assert.equal(walkIn.status, 'completed');

  const delivery = recordSale(db, { lines: [{ itemId: item.id, qty: 1 }], source: 'delivery', address: '١٢ شارع الهرم، الجيزة' });
  assert.equal(delivery.status, 'pending');
  const row = db.prepare('SELECT * FROM sales WHERE id = ?').get(delivery.saleId);
  assert.equal(row.address_text, '١٢ شارع الهرم، الجيزة');
  assert.equal(row.source, 'delivery');
});

test('phase 2 check: a 10% customer discount lands on the line, the total and the margin', () => {
  const db = makeDb();
  const { item } = twoLotItem(db);
  const customerId = addCustomer(db, { name: 'دكتور سامي', discountBp: 1000 });
  const result = recordSale(db, { lines: [{ itemId: item.id, qty: 2 }], customerId, source: 'walk_in', role: 'pharmacist' });

  assert.equal(result.totals.subtotalPiasters, 4000);
  assert.equal(result.totals.discountPiasters, 400);
  assert.equal(result.totals.totalPiasters, 3600);
  assert.equal(result.totals.costPiasters, 2000);
  assert.equal(result.totals.marginPiasters, 1600);
  const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(result.saleId);
  assert.equal(sale.customer_id, customerId);
  assert.equal(sale.discount_bp, 1000);
});

test('a pharmacist cannot give more than the role cap, the owner can', () => {
  const db = makeDb();
  const { item } = twoLotItem(db);
  const customerId = addCustomer(db, { name: 'خصم كبير', discountBp: 2000 });
  const pharmacist = quoteSale(db, { lines: [{ itemId: item.id, qty: 1 }], customerId, role: 'pharmacist' });
  assert.equal(pharmacist.totals.discountBp, 1500);
  const owner = quoteSale(db, { lines: [{ itemId: item.id, qty: 1 }], customerId, role: 'owner' });
  assert.equal(owner.totals.discountBp, 2000);
});

test('a sale bigger than the shelf is refused and nothing is written', () => {
  const db = makeDb();
  const { item } = twoLotItem(db);
  assert.throws(() => recordSale(db, { lines: [{ itemId: item.id, qty: 8 }], source: 'walk_in' }), /insufficient_stock/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sales').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM stock_movements WHERE type = ?').get('sale').n, 0);
});

test('an unknown source is refused', () => {
  const db = makeDb();
  const { item } = twoLotItem(db);
  assert.throws(() => recordSale(db, { lines: [{ itemId: item.id, qty: 1 }], source: 'carrier_pigeon' }), /source_invalid/);
});
