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
