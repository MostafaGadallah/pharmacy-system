'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeInvoice } = require('../src/domain/costing');
const { parseMoneyToPiasters, allocateProRata } = require('../src/domain/money');

test('money: parse and allocate exactly', () => {
  assert.equal(parseMoneyToPiasters('12.50'), 1250);
  assert.equal(parseMoneyToPiasters('0.07'), 7);
  assert.equal(parseMoneyToPiasters('1234'), 123400);
  assert.throws(() => parseMoneyToPiasters('1.234'));
  const parts = allocateProRata(100, [1, 1, 1]);
  assert.deepEqual(parts, [34, 33, 33]);
  assert.equal(parts.reduce((a, b) => a + b, 0), 100);
});

test('bonus units carry cost and the invoice total is exact', () => {
  const result = computeInvoice(
    [
      { qty: 10, bonusQty: 2, unitPricePiasters: 1000, lineDiscountPiasters: 0 },
      { qty: 3, bonusQty: 0, unitPricePiasters: 333, lineDiscountPiasters: 100 },
    ],
    501
  );
  assert.equal(result.subtotalPiasters, 10000 + 899);
  assert.equal(result.totalPiasters, result.subtotalPiasters - 501);
  const summed = result.lines.reduce((a, l) => a + l.unitCostPiasters * l.units + l.costRemainderPiasters, 0);
  assert.equal(summed, result.totalPiasters);
  const first = result.lines[0];
  assert.equal(first.units, 12);
  assert.ok(first.unitCostPiasters < 1000, 'bonus units must lower the unit cost');
  assert.ok(first.costRemainderPiasters >= 0);
});

test('a header discount larger than the invoice is refused', () => {
  assert.throws(() => computeInvoice([{ qty: 1, unitPricePiasters: 100 }], 101), /header_discount_exceeds_subtotal/);
});
