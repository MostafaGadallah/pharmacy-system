'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const codes = require('../src/services/supplier-codes');
const { makeDb, stockItem } = require('./helpers');

function setup() {
  const db = makeDb();
  const a = stockItem(db, { barcode: '6221000000091', pricePiasters: 5000 });
  const b = stockItem(db, { barcode: '6221000000092', pricePiasters: 7000 });
  const supplier = db.prepare("SELECT * FROM suppliers WHERE code = 'NILE'").get();
  return { db, supplier, itemA: a.item, itemB: b.item };
}

test('supplier codes check: a code binds to one item and re-binding is recorded, not silent', () => {
  const { db, supplier, itemA, itemB } = setup();
  const first = codes.setCode(db, { supplierId: supplier.id, supplierCode: 'A-101', itemId: itemA.id, userId: 1 });
  assert.equal(first.changed, true);
  assert.ok(codes.listCodes(db, supplier.id).some((row) => row.supplier_code === 'A-101'));

  const second = codes.setCode(db, { supplierId: supplier.id, supplierCode: 'A-101', itemId: itemB.id, userId: 1 });
  assert.equal(second.changed, true);
  const row = codes.listCodes(db, supplier.id).find((r) => r.supplier_code === 'A-101');
  assert.equal(row.item_id, itemB.id, 'the code now points at the second item');
  const audit = db.prepare("SELECT action, before_json, after_json FROM audit_log WHERE action = 'supplier_code.remapped'").get();
  assert.ok(audit, 're-pointing a code is an audited decision');
  assert.match(audit.before_json, new RegExp(String(itemA.id)));
  assert.match(audit.after_json, new RegExp(String(itemB.id)));
});

test('supplier codes check: the same code can point at different items for different suppliers', () => {
  const { db, supplier, itemA, itemB } = setup();
  const other = db.prepare("SELECT * FROM suppliers WHERE code <> 'NILE' LIMIT 1").get();
  codes.setCode(db, { supplierId: supplier.id, supplierCode: 'X-1', itemId: itemA.id });
  codes.setCode(db, { supplierId: other.id, supplierCode: 'X-1', itemId: itemB.id });
  assert.equal(codes.listCodes(db, supplier.id).find((r) => r.supplier_code === 'X-1').item_id, itemA.id);
  assert.equal(codes.listCodes(db, other.id).find((r) => r.supplier_code === 'X-1').item_id, itemB.id);
});

test('supplier codes check: an empty code or an unknown item is refused', () => {
  const { db, supplier, itemA } = setup();
  assert.throws(() => codes.setCode(db, { supplierId: supplier.id, supplierCode: '  ', itemId: itemA.id }), /supplier_code_required/);
  assert.throws(() => codes.setCode(db, { supplierId: supplier.id, supplierCode: 'A-1', itemId: 9999 }), /item_not_found/);
});

test('supplier codes check: removing a mapping leaves the item and its invoices alone', () => {
  const { db, supplier, itemA } = setup();
  codes.setCode(db, { supplierId: supplier.id, supplierCode: 'A-101', itemId: itemA.id });
  codes.removeCode(db, { supplierId: supplier.id, supplierCode: 'A-101', userId: 1 });
  assert.ok(!codes.listCodes(db, supplier.id).some((row) => row.supplier_code === 'A-101'));
  assert.ok(db.prepare('SELECT id FROM items WHERE id = ?').get(itemA.id), 'the item stays');
  assert.throws(() => codes.removeCode(db, { supplierId: supplier.id, supplierCode: 'A-101' }), /supplier_code_not_found/);
});

test('supplier codes check: search finds items by name or barcode and nothing on an empty query', () => {
  const { db } = setup();
  assert.equal(codes.searchItems(db, '').length, 0);
  assert.ok(codes.searchItems(db, '6221000000091').length >= 1);
  assert.ok(codes.searchItems(db, 'Item').length >= 1);
});
