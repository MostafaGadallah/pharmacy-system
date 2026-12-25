'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { capForRole, effectiveDiscountBp, discountFor } = require('../src/domain/discounts');

test('role caps decide how much of a customer discount can be given', () => {
  assert.equal(capForRole('owner'), 10000);
  assert.equal(capForRole('pharmacist'), 1500);
  assert.equal(capForRole('purchasing'), 0);
  assert.equal(effectiveDiscountBp({ customerBp: 2000, role: 'pharmacist' }), 1500);
  assert.equal(effectiveDiscountBp({ customerBp: 2000, role: 'owner' }), 2000);
  assert.equal(effectiveDiscountBp({ customerBp: 0, role: 'owner' }), 0);
});

test('discounts round down in piasters so a discount never overpays', () => {
  assert.equal(discountFor(10000, 1000), 1000);
  assert.equal(discountFor(999, 1500), 149);
  assert.throws(() => discountFor(100, 10001), /discount_bp_invalid/);
});
