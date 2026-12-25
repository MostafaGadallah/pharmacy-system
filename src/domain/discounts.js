'use strict';

// A customer carries a discount. Whoever is at the till caps how much of it can be given,
// so a purchasing account cannot quietly sell at the owner's discount.
const ROLE_CAPS_BP = { owner: 10000, pharmacist: 1500, purchasing: 0 };

function capForRole(role) {
  return Object.prototype.hasOwnProperty.call(ROLE_CAPS_BP, role) ? ROLE_CAPS_BP[role] : 0;
}

function effectiveDiscountBp({ customerBp = 0, role = 'pharmacist' } = {}) {
  if (!Number.isInteger(customerBp) || customerBp < 0) throw new Error('customer_discount_invalid');
  return Math.min(customerBp, capForRole(role));
}

function discountFor(grossPiasters, bp) {
  if (!Number.isInteger(grossPiasters) || grossPiasters < 0) throw new Error('gross_invalid');
  if (!Number.isInteger(bp) || bp < 0 || bp > 10000) throw new Error('discount_bp_invalid');
  return Math.floor((grossPiasters * bp) / 10000);
}

module.exports = { capForRole, effectiveDiscountBp, discountFor, ROLE_CAPS_BP };
