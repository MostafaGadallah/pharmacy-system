'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { canClaim, capFor } = require('../src/domain/claims');

const supplier = { requires_original_invoice: 1 };
const batch = { id: 1, qty_on_hand: 10, unit_cost_piasters: 1000, status: 'expired', purchase_invoice_line_id: 5 };

test('the cap is 3% of monthly purchases', () => {
  assert.equal(capFor(100000), 3000);
  assert.equal(capFor(0), 0);
  assert.equal(capFor(33333), 999);
});

test('a claim inside the cap passes', () => {
  const result = canClaim({ batch, supplier, qty: 2, monthlyPurchasesPiasters: 100000 });
  assert.equal(result.ok, true);
  assert.equal(result.valuePiasters, 2000);
  assert.equal(result.remainingPiasters, 3000);
});

test('a claim over the cap fails unless the owner overrides with a reason', () => {
  const result = canClaim({ batch, supplier, qty: 5, monthlyPurchasesPiasters: 100000 });
  assert.equal(result.ok, false);
  assert.deepEqual(result.reasons, ['over_cap']);
  assert.equal(result.overCap, true);

  const overridden = canClaim({
    batch,
    supplier,
    qty: 5,
    monthlyPurchasesPiasters: 100000,
    override: { reason: 'الموزع وافق شفهيًا' },
  });
  assert.equal(overridden.ok, true);
});

test('a claim cannot exceed the batch or use a batch already gone', () => {
  assert.deepEqual(canClaim({ batch, supplier, qty: 11, monthlyPurchasesPiasters: 1000000 }).reasons, ['qty_exceeds_on_hand']);
  assert.deepEqual(
    canClaim({ batch: { ...batch, status: 'returned' }, supplier, qty: 1, monthlyPurchasesPiasters: 1000000 }).reasons,
    ['batch_status_returned']
  );
});
