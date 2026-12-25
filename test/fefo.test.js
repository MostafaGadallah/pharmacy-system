'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { allocateFefo, orderFefo, InsufficientStockError } = require('../src/domain/fefo');

const batches = [
  { id: 3, expiry_month: '2027-03', received_at: '2026-11-01', qty_on_hand: 10, status: 'in_stock' },
  { id: 1, expiry_month: '2027-01', received_at: '2026-10-01', qty_on_hand: 2, status: 'in_stock' },
  { id: 2, expiry_month: '2026-12', received_at: '2026-12-01', qty_on_hand: 4, status: 'in_stock' },
  { id: 4, expiry_month: '2026-11', received_at: '2026-09-01', qty_on_hand: 5, status: 'quarantined' },
];

test('fefo orders by expiry, then arrival, and skips what cannot be sold', () => {
  assert.deepEqual(orderFefo(batches).map((b) => b.id), [2, 1, 3]);
});

test('fefo splits a sale across batches', () => {
  assert.deepEqual(allocateFefo(batches, 7), [
    { batchId: 2, qty: 4, expiryMonth: '2026-12' },
    { batchId: 1, qty: 2, expiryMonth: '2027-01' },
    { batchId: 3, qty: 1, expiryMonth: '2027-03' },
  ]);
});

test('fefo refuses more than is available', () => {
  assert.throws(() => allocateFefo(batches, 17), (error) => error instanceof InsufficientStockError);
});
