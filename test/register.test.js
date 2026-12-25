'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');
const register = require('../src/services/register');
const { recordSale } = require('../src/services/sales');
const { makeDb, stockItem } = require('./helpers');

function expiredItem(db) {
  return stockItem(db, {
    barcode: '6221000000048',
    pricePiasters: 3000,
    lots: [
      { qty: 5, expiry: '2026-11', unitPricePiasters: 1200, batchNo: 'EXP-11' },
      { qty: 6, expiry: '2027-09', unitPricePiasters: 1200, batchNo: 'FUT-09' },
    ],
  });
}

test('phase 3 check: an expired batch reaches the register with every field the decree names', () => {
  const db = makeDb();
  const { item } = expiredItem(db);
  db.prepare("UPDATE items SET manufacturer = 'شركة النيل للأدوية' WHERE id = ?").run(item.id);

  const result = register.scanExpired(db, { asOfMonth: '2026-12', userId: 1 });
  assert.equal(result.registered.length, 1);

  const entry = register.listRegister(db)[0];
  assert.match(entry.register_no, /^REG-2026-0001$/);
  assert.equal(entry.product_name_snapshot, item.name_ar || item.name_en);
  assert.equal(entry.manufacturer_snapshot, 'شركة النيل للأدوية');
  assert.equal(entry.supplier_name_snapshot, 'شركة توزيع النيل');
  assert.equal(entry.batch_no_snapshot, 'EXP-11');
  assert.equal(entry.expiry_month, '2026-11');
  assert.equal(entry.expired_on, '2026-11-30');
  assert.equal(entry.qty, 5);
  assert.equal(entry.stamped, 0);

  const batch = db.prepare("SELECT status FROM batches WHERE batch_no = 'EXP-11'").get();
  assert.equal(batch.status, 'expired');
});

test('phase 3 check: a registered batch is never sold, even when the shelf is short', () => {
  const db = makeDb();
  const { item } = expiredItem(db);
  register.scanExpired(db, { asOfMonth: '2026-12', userId: 1 });

  // 5 expired units plus 6 good ones: asking for 7 must fail rather than reach into the register.
  assert.throws(() => recordSale(db, { lines: [{ itemId: item.id, qty: 7 }], source: 'walk_in' }), /insufficient_stock/);

  const sale = recordSale(db, { lines: [{ itemId: item.id, qty: 2 }], source: 'walk_in' });
  assert.equal(sale.totals.totalPiasters, 6000);
  const allocations = db
    .prepare('SELECT b.batch_no FROM batch_allocations a JOIN batches b ON b.id = a.batch_id ORDER BY a.id')
    .all();
  assert.deepEqual(allocations.map((a) => a.batch_no), ['FUT-09']);
});

test('register numbers run in order and a second scan adds nothing', () => {
  const db = makeDb();
  stockItem(db, { barcode: '6221000000055', lots: [{ qty: 2, expiry: '2026-10', batchNo: 'A-1' }] });
  stockItem(db, { barcode: '6221000000062', lots: [{ qty: 3, expiry: '2026-09', batchNo: 'B-1' }] });

  const first = register.scanExpired(db, { asOfMonth: '2026-12', userId: 1 });
  assert.equal(first.registered.length, 2);
  const numbers = register.listRegister(db).map((e) => e.register_no).sort();
  assert.deepEqual(numbers, ['REG-2026-0001', 'REG-2026-0002']);

  const second = register.scanExpired(db, { asOfMonth: '2026-12', userId: 1 });
  assert.equal(second.registered.length, 0);
  assert.equal(register.listRegister(db).length, 2);
});

test('segregation keeps the units on hand and lists them before they are registered', () => {
  const db = makeDb();
  stockItem(db, { barcode: '6221000000079', lots: [{ qty: 4, expiry: '2026-08', batchNo: 'OLD-8' }] });
  const pending = register.unregisteredExpired(db);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].qty_on_hand, 4);
  register.scanExpired(db, { asOfMonth: '2026-12', userId: 1 });
  assert.equal(register.unregisteredExpired(db).length, 0);
  assert.equal(db.prepare("SELECT SUM(qty_on_hand) AS n FROM batches WHERE batch_no = 'OLD-8'").get().n, 4);
});

test('a register entry can be stamped, located and given its manufacturer', () => {
  const db = makeDb();
  const { item } = expiredItem(db);
  register.scanExpired(db, { asOfMonth: '2026-12', userId: 1 });
  const entry = register.listRegister(db)[0];
  register.updateEntry(db, entry.id, { stamped: true, location: 'كرتونة المرتجعات - رف ٣', manufacturer: 'النيل فارما', userId: 1 });

  const after = register.listRegister(db)[0];
  assert.equal(after.stamped, 1);
  assert.equal(after.location, 'كرتونة المرتجعات - رف ٣');
  assert.equal(after.manufacturer_snapshot, 'النيل فارما');
  assert.equal(db.prepare('SELECT manufacturer FROM items WHERE id = ?').get(item.id).manufacturer, 'النيل فارما');
  assert.equal(register.registerSummary(db).unstamped, 0);
});

test('the inspection export prints every field the decree names', async () => {
  const db = makeDb();
  expiredItem(db);
  register.scanExpired(db, { asOfMonth: '2026-12', userId: 1 });

  const html = await ejs.renderFile(path.join(__dirname, '..', 'views', 'register_export.ejs'), {
    pharmacy: 'صيدلية النور',
    entries: register.listRegister(db),
    summary: register.registerSummary(db),
    printedAt: '2026-12-25 06:00',
    money: (n) => (n / 100).toFixed(2),
  });

  for (const field of ['اسم المستحضر', 'الشركة المنتجة', 'تاريخ انتهاء الصلاحية', 'الكمية', 'مصدر التوريد', 'مكان العزل', 'ختم العبوة']) {
    assert.ok(html.includes(field), `export is missing ${field}`);
  }
  assert.ok(html.includes('REG-2026-0001'));
  assert.ok(html.includes('صيدلية النور'));
});
