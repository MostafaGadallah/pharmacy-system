'use strict';

const { immediate, audit } = require('../db');
const { heldByBatch } = require('./holds');

const WINDOW_DAYS = 30;

// What the shelf can actually sell: on hand minus units held for a customer. Counting held
// units as available would hide a shortage behind a hold and order nothing.
function availableQty(db, itemId) {
  const batches = db.prepare('SELECT id, qty_on_hand FROM batches WHERE item_id = ? AND qty_on_hand > 0').all(Number(itemId));
  const held = heldByBatch(db, Number(itemId));
  return batches.reduce((sum, b) => sum + Math.max(0, b.qty_on_hand - (held.get(b.id) ?? 0)), 0);
}

function soldInWindow(db, itemId) {
  const since = new Date(Date.now() - WINDOW_DAYS * 86400000).toISOString();
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(l.qty), 0) AS sold FROM sale_lines l JOIN sales s ON s.id = l.sale_id
        WHERE l.item_id = ? AND s.status <> 'cancelled' AND s.occurred_at >= ?`
    )
    .get(Number(itemId), since);
  return row?.sold ?? 0;
}

// One digest, not one alert per item: a purchasing person reads a list once a day, and a
// stream of single-item notices is what teaches people to ignore them.
function digest(db) {
  const items = db
    .prepare('SELECT * FROM items WHERE reorder_min IS NOT NULL ORDER BY name_en')
    .all();
  if (items.length === 0) return [];
  const ids = items.map((item) => item.id);
  const marks = ids.map(() => '?').join(',');

  // One query per fact, not three per item: a pharmacy with thousands of items would otherwise
  // run thousands of statements to draw one list, and the purchasing screen is opened every day.
  const batches = db
    .prepare(`SELECT id, item_id, qty_on_hand FROM batches WHERE item_id IN (${marks}) AND qty_on_hand > 0`)
    .all(...ids);
  const held = heldByBatch(db);
  const availableByItem = new Map();
  for (const batch of batches) {
    const free = Math.max(0, batch.qty_on_hand - (held.get(batch.id) ?? 0));
    availableByItem.set(batch.item_id, (availableByItem.get(batch.item_id) ?? 0) + free);
  }

  const since = new Date(Date.now() - WINDOW_DAYS * 86400000).toISOString();
  const soldRows = db
    .prepare(
      `SELECT l.item_id, SUM(l.qty) AS qty
         FROM sale_lines l JOIN sales s ON s.id = l.sale_id
        WHERE s.status <> 'cancelled' AND s.occurred_at >= ? AND l.item_id IN (${marks})
        GROUP BY l.item_id`
    )
    .all(since, ...ids);
  const soldByItem = new Map(soldRows.map((row) => [row.item_id, row.qty]));

  const lines = [];
  for (const item of items) {
    const available = availableByItem.get(item.id) ?? 0;
    if (available > item.reorder_min) continue;
    const sold = soldByItem.get(item.id) ?? 0;
    const perDay = sold / WINDOW_DAYS;
    // The order quantity is what the item needs, not a fixed pack: enough to clear the
    // minimum and cover the next fortnight at the rate it actually sells, or the quantity
    // the owner set if they set one.
    const cover = Math.ceil(perDay * 14);
    const suggested = item.reorder_qty ?? Math.max(item.reorder_min - available + cover, 1);
    lines.push({
      item_id: item.id,
      name_ar: item.name_ar,
      name_en: item.name_en,
      barcode: item.barcode,
      on_hand: available,
      minimum: item.reorder_min,
      sold_window: sold,
      per_day: Number(perDay.toFixed(2)),
      days_cover: perDay > 0 ? Number((available / perDay).toFixed(1)) : null,
      suggested_qty: suggested,
    });
  }
  return lines.sort((a, b) => (a.days_cover ?? 999) - (b.days_cover ?? 999));
}

function setPoints(db, { itemId, reorderMin = null, reorderQty = null, userId = null }) {
  const min = reorderMin === null || reorderMin === '' ? null : Number(reorderMin);
  const qty = reorderQty === null || reorderQty === '' ? null : Number(reorderQty);
  if (min !== null && (!Number.isInteger(min) || min < 0)) throw new Error('reorder_min_invalid');
  if (qty !== null && (!Number.isInteger(qty) || qty <= 0)) throw new Error('reorder_qty_invalid');
  return immediate(db, () => {
    const item = db.prepare('SELECT * FROM items WHERE id = ?').get(Number(itemId));
    if (!item) throw new Error('item_not_found');
    db.prepare('UPDATE items SET reorder_min = ?, reorder_qty = ? WHERE id = ?').run(min, qty, item.id);
    audit(db, { userId, action: 'item.reorder_points', entity: 'item', entityId: item.id, after: { reorder_min: min, reorder_qty: qty } });
    return db.prepare('SELECT * FROM items WHERE id = ?').get(item.id);
  });
}

module.exports = { WINDOW_DAYS, availableQty, soldInWindow, digest, setPoints };
