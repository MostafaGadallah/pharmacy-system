'use strict';

const { open } = require('../src/db');
const { migrate } = require('../src/migrate');
const { seed } = require('../src/seed');

function makeDb() {
  const db = open(':memory:');
  migrate(db);
  seed(db);
  return db;
}

let seq = 0;
function line(overrides = {}) {
  seq += 1;
  return {
    supplierCode: `C${1000 + seq}`,
    nameEn: `Item ${seq}`,
    nameAr: null,
    qty: 10,
    bonusQty: 0,
    unitPricePiasters: 1500,
    lineDiscountPiasters: 0,
    batchNo: `B${seq}`,
    expiryMonth: '2027-06',
    ...overrides,
  };
}

function invoiceInput(overrides = {}) {
  return {
    supplierCode: 'NILE',
    invoiceNo: `INV-${Math.random().toString(36).slice(2, 8)}`,
    invoiceDate: '2026-12-20',
    headerDiscountPiasters: 0,
    lines: [line()],
    ...overrides,
  };
}

module.exports = { makeDb, line, invoiceInput };

const { ingestInvoice } = require('../src/services/invoices');

// Stock one item from one invoice, with several lots so FEFO has a choice.
function stockItem(db, { barcode = '6221000000001', pricePiasters = 2000, lots = [{ qty: 4, expiry: '2026-12', unitPricePiasters: 1000 }] } = {}) {
  const lines = lots.map((lot, index) => ({
    supplierCode: `S-${barcode}`,
    nameEn: `Item ${barcode}`,
    barcode,
    qty: lot.qty,
    bonusQty: 0,
    unitPricePiasters: lot.unitPricePiasters ?? 1000,
    lineDiscountPiasters: 0,
    batchNo: lot.batchNo ?? `LOT-${index + 1}`,
    expiryMonth: lot.expiry,
  }));
  const result = ingestInvoice(db, {
    supplierCode: 'NILE',
    invoiceNo: `INV-STOCK-${barcode}-${Math.random().toString(36).slice(2, 7)}`,
    invoiceDate: '2026-12-20',
    headerDiscountPiasters: 0,
    lines,
  });
  db.prepare('UPDATE items SET default_price_piasters = ? WHERE barcode = ?').run(pricePiasters, barcode);
  const item = db.prepare('SELECT * FROM items WHERE barcode = ?').get(barcode);
  return { item, invoiceId: result.invoiceId };
}

function addCustomer(db, { name = 'عميل', discountBp = 0, phone = null } = {}) {
  const info = db
    .prepare('INSERT INTO customers (name, phone, discount_bp, notes, created_at) VALUES (?, ?, ?, NULL, ?)')
    .run(name, phone, discountBp, new Date().toISOString());
  return Number(info.lastInsertRowid);
}

module.exports.stockItem = stockItem;
module.exports.addCustomer = addCustomer;
