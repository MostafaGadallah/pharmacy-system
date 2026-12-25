'use strict';

class InsufficientStockError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'InsufficientStockError';
    this.detail = detail;
  }
}

// Deterministic order: earliest expiry first, then the batch that arrived first,
// then id. Ties must never be decided by the database's row order.
function orderFefo(batches, asOfMonth) {
  return batches
    .filter((b) => b.status === 'in_stock' && b.qty_on_hand > 0)
    .filter((b) => !asOfMonth || b.expiry_month >= asOfMonth)
    .slice()
    .sort(
      (a, b) =>
        a.expiry_month.localeCompare(b.expiry_month) ||
        String(a.received_at).localeCompare(String(b.received_at)) ||
        a.id - b.id
    );
}

function allocateFefo(batches, qty, asOfMonth) {
  if (!Number.isInteger(qty) || qty <= 0) throw new Error('qty_invalid');
  const ordered = orderFefo(batches, asOfMonth);
  const available = ordered.reduce((a, b) => a + b.qty_on_hand, 0);
  if (available < qty) {
    throw new InsufficientStockError('insufficient_stock', { requested: qty, available });
  }
  const allocations = [];
  let left = qty;
  for (const batch of ordered) {
    if (left === 0) break;
    const take = Math.min(batch.qty_on_hand, left);
    allocations.push({ batchId: batch.id, qty: take, expiryMonth: batch.expiry_month });
    left -= take;
  }
  return allocations;
}

module.exports = { orderFefo, allocateFefo, InsufficientStockError };
