'use strict';

const { allocateProRata } = require('./money');

// Turn invoice lines into the numbers the ledger needs.
// Bonus units are free but sellable and returnable, so they carry cost:
// the line's net cost is spread over qty + bonus_qty. Cost per unit must be an
// integer number of piasters, so the division leaves an explicit remainder
// instead of a silent rounding error.
function computeInvoice(lines, headerDiscountPiasters = 0) {
  if (!Array.isArray(lines) || lines.length === 0) throw new Error('invoice_lines_empty');
  if (!Number.isInteger(headerDiscountPiasters) || headerDiscountPiasters < 0) {
    throw new Error('header_discount_invalid');
  }

  const gross = lines.map((line, i) => {
    const qty = Number(line.qty);
    const bonusQty = Number(line.bonusQty ?? 0);
    const unitPrice = Number(line.unitPricePiasters);
    const lineDiscount = Number(line.lineDiscountPiasters ?? 0);
    if (!Number.isInteger(qty) || qty <= 0) throw new Error(`line_${i + 1}_qty_invalid`);
    if (!Number.isInteger(bonusQty) || bonusQty < 0) throw new Error(`line_${i + 1}_bonus_invalid`);
    if (!Number.isInteger(unitPrice) || unitPrice < 0) throw new Error(`line_${i + 1}_price_invalid`);
    if (!Number.isInteger(lineDiscount) || lineDiscount < 0) throw new Error(`line_${i + 1}_discount_invalid`);
    const value = qty * unitPrice - lineDiscount;
    if (value < 0) throw new Error(`line_${i + 1}_net_negative`);
    return value;
  });

  const subtotal = gross.reduce((a, b) => a + b, 0);
  if (headerDiscountPiasters > subtotal) throw new Error('header_discount_exceeds_subtotal');
  const headerParts = allocateProRata(headerDiscountPiasters, gross);

  const computed = lines.map((line, i) => {
    const units = Number(line.qty) + Number(line.bonusQty ?? 0);
    const net = gross[i] - headerParts[i];
    const unitCost = Math.floor(net / units);
    const remainder = net - unitCost * units;
    return {
      grossPiasters: gross[i],
      headerDiscountPiasters: headerParts[i],
      netPiasters: net,
      units,
      unitCostPiasters: unitCost,
      costRemainderPiasters: remainder,
    };
  });

  const total = computed.reduce((a, l) => a + l.netPiasters, 0);
  const lineCosts = computed.reduce((a, l) => a + l.unitCostPiasters * l.units + l.costRemainderPiasters, 0);
  if (total !== subtotal - headerDiscountPiasters) throw new Error('costing_total_mismatch');
  if (lineCosts !== total) throw new Error('costing_cost_mismatch');

  return { subtotalPiasters: subtotal, discountPiasters: headerDiscountPiasters, totalPiasters: total, lines: computed };
}

module.exports = { computeInvoice };
