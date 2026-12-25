'use strict';

// Decree 715/2026: compensation for expired stock is capped at 3% of the
// pharmacy's monthly purchases from that supplier, computed from its invoices.
const CAP_BASIS_POINTS = 300; // 3.00%

function capFor(monthlyPurchasesPiasters) {
  if (!Number.isInteger(monthlyPurchasesPiasters) || monthlyPurchasesPiasters < 0) {
    throw new Error('purchases_invalid');
  }
  return Math.floor((monthlyPurchasesPiasters * CAP_BASIS_POINTS) / 10000);
}

// Pure decision function for one claim line. Phase 3 uses it from the claim builder;
// it is tested now so the rule cannot drift while the UI is being written.
function canClaim({ batch, supplier, qty, monthlyPurchasesPiasters, claimedThisMonthPiasters = 0, override = null }) {
  const reasons = [];
  if (!Number.isInteger(qty) || qty <= 0) reasons.push('qty_invalid');
  if (batch.qty_on_hand < qty) reasons.push('qty_exceeds_on_hand');
  if (!['in_stock', 'quarantined', 'expired'].includes(batch.status)) reasons.push(`batch_status_${batch.status}`);
  if (supplier?.requires_original_invoice && !batch.purchase_invoice_line_id) reasons.push('no_purchase_invoice');

  const value = qty > 0 ? qty * batch.unit_cost_piasters : 0;
  const cap = capFor(monthlyPurchasesPiasters);
  const remaining = Math.max(0, cap - claimedThisMonthPiasters);
  const overCap = value > remaining;
  if (overCap && !(override && override.reason)) reasons.push('over_cap');

  return {
    ok: reasons.length === 0,
    reasons,
    valuePiasters: value,
    capPiasters: cap,
    remainingPiasters: remaining,
    overCap,
  };
}

module.exports = { canClaim, capFor, CAP_BASIS_POINTS };
