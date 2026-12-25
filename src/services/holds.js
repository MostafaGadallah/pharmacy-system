'use strict';

const { immediate, audit } = require('../db');
const { allocateFefo } = require('../domain/fefo');

const nowIso = () => new Date().toISOString();

function heldByBatch(db, itemId = null, at = nowIso()) {
  const sql = `SELECT batch_id, COALESCE(SUM(qty),0) AS held
                 FROM holds
                WHERE released_at IS NULL AND expires_at > ? ${itemId ? 'AND item_id = ?' : ''}
                GROUP BY batch_id`;
  const rows = itemId ? db.prepare(sql).all(at, itemId) : db.prepare(sql).all(at);
  const map = new Map();
  for (const row of rows) map.set(row.batch_id, row.held);
  return map;
}

// Sellable units per batch: on hand minus what is held right now.
function availableBatches(db, itemId, at = nowIso()) {
  const held = heldByBatch(db, itemId, at);
  return db
    .prepare(
      `SELECT id, batch_no, expiry_month, qty_on_hand, unit_cost_piasters, status, received_at
         FROM batches
        WHERE item_id = ? AND status = 'in_stock' AND qty_on_hand > 0
        ORDER BY expiry_month ASC, received_at ASC, id ASC`
    )
    .all(itemId)
    .map((batch) => {
      const heldQty = held.get(batch.id) ?? 0;
      return { ...batch, held_qty: heldQty, available_qty: Math.max(0, batch.qty_on_hand - heldQty) };
    });
}

function sweepExpiredHolds(db, at = nowIso()) {
  const expired = db.prepare('SELECT id FROM holds WHERE released_at IS NULL AND expires_at <= ?').all(at);
  if (expired.length === 0) return 0;
  return immediate(db, () => {
    const stmt = db.prepare("UPDATE holds SET released_at = expires_at, release_reason = 'expired' WHERE id = ?");
    for (const row of expired) stmt.run(row.id);
    return expired.length;
  });
}

function holdHours(db) {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'hold_hours'").get();
  const hours = Number(row?.value ?? 24);
  return Number.isFinite(hours) && hours > 0 ? hours : 24;
}

// A hold takes specific units, earliest expiry first, exactly like a sale would.
function createHold(db, { itemId, qty, customerId = null, hours = null, note = null, userId = null }) {
  const count = Number(qty);
  if (!Number.isInteger(count) || count <= 0) throw new Error('hold_qty_invalid');
  return immediate(db, () => {
    sweepExpiredHolds(db);
    const batches = availableBatches(db, Number(itemId));
    const sellable = batches.filter((b) => b.available_qty > 0).map((b) => ({ ...b, qty_on_hand: b.available_qty }));
    const allocations = allocateFefo(sellable, count);
    const durationHours = Number(hours) > 0 ? Number(hours) : holdHours(db);
    const createdAt = nowIso();
    const expiresAt = new Date(Date.now() + durationHours * 3600 * 1000).toISOString();
    const ids = [];
    for (const allocation of allocations) {
      const info = db
        .prepare(
          `INSERT INTO holds (item_id, batch_id, customer_id, qty, note, created_by, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(Number(itemId), allocation.batchId, customerId ? Number(customerId) : null, allocation.qty, note, userId, createdAt, expiresAt);
      ids.push(Number(info.lastInsertRowid));
    }
    audit(db, { userId, action: 'hold.created', entity: 'hold', entityId: ids.join(','), after: { item_id: itemId, qty: count, expires_at: expiresAt } });
    return { holdIds: ids, qty: count, expiresAt };
  });
}

function releaseHold(db, { holdId = null, itemId = null, userId = null, reason = 'released' }) {
  return immediate(db, () => {
    const rows = holdId
      ? db.prepare('SELECT * FROM holds WHERE id = ? AND released_at IS NULL').all(Number(holdId))
      : db.prepare('SELECT * FROM holds WHERE item_id = ? AND released_at IS NULL').all(Number(itemId));
    if (rows.length === 0) throw new Error('hold_not_found');
    const at = nowIso();
    const stmt = db.prepare('UPDATE holds SET released_at = ?, release_reason = ? WHERE id = ?');
    for (const row of rows) stmt.run(at, reason, row.id);
    audit(db, { userId, action: 'hold.released', entity: 'hold', entityId: rows.map((r) => r.id).join(','), after: { reason } });
    return { released: rows.length, qty: rows.reduce((a, r) => a + r.qty, 0) };
  });
}

function activeHolds(db, at = nowIso()) {
  return db
    .prepare(
      `SELECT h.*, i.name_ar, i.name_en, b.batch_no, b.expiry_month, c.name AS customer_name, u.name AS created_by_name
         FROM holds h
         JOIN items i ON i.id = h.item_id
         JOIN batches b ON b.id = h.batch_id
         LEFT JOIN customers c ON c.id = h.customer_id
         LEFT JOIN users u ON u.id = h.created_by
        WHERE h.released_at IS NULL AND h.expires_at > ?
        ORDER BY h.expires_at ASC`
    )
    .all(at);
}

module.exports = { createHold, releaseHold, activeHolds, availableBatches, heldByBatch, sweepExpiredHolds, holdHours };
