'use strict';

const { immediate } = require('../db');

class LedgerError extends Error {
  constructor(code, detail = {}) {
    super(code);
    this.name = 'LedgerError';
    this.code = code;
    this.detail = detail;
  }
}

const currentMonth = () => new Date().toISOString().slice(0, 7);

// The only way stock changes. Append a movement and move the batch total in one
// transaction, so the ledger stays the truth and the batch can never go negative.
function postMovement(db, m) {
  const {
    item_id: itemId,
    batch_id: batchId,
    qty_delta: qtyDelta,
    type,
    ref_type: refType = null,
    ref_id: refId = null,
    unit_cost_piasters: unitCost = null,
    occurred_at: occurredAt = new Date().toISOString(),
    user_id: userId = null,
    shift_id: shiftId = null,
    idempotency_key: idempotencyKey = null,
    note = null,
  } = m;

  if (!Number.isInteger(qtyDelta) || qtyDelta === 0) throw new LedgerError('qty_delta_invalid');
  if (!type) throw new LedgerError('type_missing');

  return immediate(db, () => {
    if (idempotencyKey) {
      const existing = db.prepare('SELECT * FROM stock_movements WHERE idempotency_key = ?').get(idempotencyKey);
      if (existing) return { movement: existing, replayed: true };
    }

    const batch = db.prepare('SELECT * FROM batches WHERE id = ?').get(batchId);
    if (!batch) throw new LedgerError('batch_not_found');
    if (itemId !== undefined && batch.item_id !== itemId) throw new LedgerError('batch_item_mismatch');
    if (type === 'sale') {
      if (batch.status !== 'in_stock') throw new LedgerError('batch_not_sellable', { status: batch.status });
      if (batch.expiry_month < currentMonth()) throw new LedgerError('batch_expired', { expiry_month: batch.expiry_month });
    }

    const next = batch.qty_on_hand + qtyDelta;
    if (next < 0) throw new LedgerError('negative_stock', { on_hand: batch.qty_on_hand, delta: qtyDelta });

    const moved = db
      .prepare('UPDATE batches SET qty_on_hand = ? WHERE id = ? AND qty_on_hand = ?')
      .run(next, batchId, batch.qty_on_hand);
    if (moved.changes !== 1) throw new LedgerError('concurrent_update');

    const info = db
      .prepare(
        `INSERT INTO stock_movements
           (item_id, batch_id, qty_delta, type, ref_type, ref_id, unit_cost_piasters, occurred_at, user_id, shift_id, idempotency_key, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(batch.item_id, batchId, qtyDelta, type, refType, refId, unitCost, occurredAt, userId, shiftId, idempotencyKey, note);

    const movement = db.prepare('SELECT * FROM stock_movements WHERE id = ?').get(info.lastInsertRowid);
    return { movement, replayed: false };
  });
}

module.exports = { postMovement, LedgerError };
