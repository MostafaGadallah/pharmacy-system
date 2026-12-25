'use strict';

const { immediate, audit } = require('../db');
const { postMovement } = require('./ledger');

const nowIso = () => new Date().toISOString();
const DECISIONS = new Set(['pending', 'charged', 'logged', 'written_off']);

function previousClosedCount(db) {
  return db.prepare("SELECT * FROM stock_counts WHERE status = 'closed' ORDER BY id DESC LIMIT 1").get();
}

function firstMovementAt(db) {
  const row = db.prepare('SELECT MIN(occurred_at) AS at FROM stock_movements').get();
  return row?.at ?? null;
}

// A count covers a period: from the end of the previous count, or from the first movement
// the ledger ever saw. The period is what the shortage report attributes shifts to.
function startCount(db, { userId = null, note = null } = {}) {
  const open = db.prepare("SELECT * FROM stock_counts WHERE status = 'open' ORDER BY id DESC LIMIT 1").get();
  if (open) return open;
  const previous = previousClosedCount(db);
  const periodStart = previous?.closed_at ?? firstMovementAt(db) ?? nowIso();
  const info = db
    .prepare("INSERT INTO stock_counts (started_at, user_id, status, note, period_start) VALUES (?, ?, 'open', ?, ?)")
    .run(nowIso(), userId, note, periodStart);
  audit(db, { userId, action: 'count.started', entity: 'stock_count', entityId: info.lastInsertRowid, after: { period_start: periodStart } });
  return db.prepare('SELECT * FROM stock_counts WHERE id = ?').get(info.lastInsertRowid);
}

function getOpenCount(db) {
  return db.prepare("SELECT * FROM stock_counts WHERE status = 'open' ORDER BY id DESC LIMIT 1").get();
}

function countLines(db, countId) {
  return db
    .prepare(
      `SELECT l.*, b.batch_no, b.expiry_month, b.unit_cost_piasters, i.name_ar, i.name_en
         FROM stock_count_lines l
         JOIN batches b ON b.id = l.batch_id
         JOIN items i ON i.id = b.item_id
        WHERE l.count_id = ? ORDER BY l.id`
    )
    .all(countId);
}

function searchBatches(db, query, limit = 20) {
  const like = `%${String(query ?? '').trim()}%`;
  return db
    .prepare(
      `SELECT b.id, b.batch_no, b.expiry_month, b.qty_on_hand, i.name_ar, i.name_en, i.default_price_piasters
         FROM batches b JOIN items i ON i.id = b.item_id
        WHERE b.qty_on_hand > 0 AND (i.name_en LIKE ? OR i.name_ar LIKE ? OR b.batch_no LIKE ?)
        ORDER BY b.expiry_month ASC, b.id ASC LIMIT ?`
    )
    .all(like, like, like, limit);
}

// One counted row. The expected quantity and the sale price are captured now, so the
// session keeps what the system believed while somebody stood in front of the shelf.
function recordCountLine(db, { countId, batchId, countedQty, reason = null, userId = null }) {
  const qty = Number(countedQty);
  if (!Number.isInteger(qty) || qty < 0) throw new Error('counted_qty_invalid');
  return immediate(db, () => {
    const count = db.prepare('SELECT * FROM stock_counts WHERE id = ?').get(Number(countId));
    if (!count) throw new Error('count_not_found');
    if (count.status !== 'open') throw new Error('count_closed');
    const batch = db.prepare('SELECT * FROM batches WHERE id = ?').get(Number(batchId));
    if (!batch) throw new Error('batch_not_found');
    const item = db.prepare('SELECT * FROM items WHERE id = ?').get(batch.item_id);
    const salePrice = item?.default_price_piasters ?? 0;

    const existing = db.prepare('SELECT * FROM stock_count_lines WHERE count_id = ? AND batch_id = ?').get(count.id, batch.id);
    if (existing) {
      db.prepare('UPDATE stock_count_lines SET counted_qty = ?, system_qty = ?, sale_price_piasters = ?, reason = ? WHERE id = ?')
        .run(qty, batch.qty_on_hand, salePrice, reason, existing.id);
      return db.prepare('SELECT * FROM stock_count_lines WHERE id = ?').get(existing.id);
    }
    const info = db
      .prepare('INSERT INTO stock_count_lines (count_id, batch_id, system_qty, counted_qty, reason, sale_price_piasters) VALUES (?, ?, ?, ?, ?, ?)')
      .run(count.id, batch.id, batch.qty_on_hand, qty, reason, salePrice);
    audit(db, { userId, action: 'count.line', entity: 'stock_count_line', entityId: info.lastInsertRowid, after: { batch_id: batch.id, system: batch.qty_on_hand, counted: qty } });
    return db.prepare('SELECT * FROM stock_count_lines WHERE id = ?').get(info.lastInsertRowid);
  });
}

// Closing posts the difference as movements. It never writes a quantity onto a batch:
// the ledger stays the only story of how stock changed, and the variance is a movement
// with the count as its reference. The line keeps the variance valued both ways.
function closeCount(db, { countId, userId = null }) {
  return immediate(db, () => {
    const count = db.prepare('SELECT * FROM stock_counts WHERE id = ?').get(Number(countId));
    if (!count) throw new Error('count_not_found');
    if (count.status !== 'open') throw new Error('count_closed');
    const lines = db.prepare('SELECT * FROM stock_count_lines WHERE count_id = ?').all(count.id);
    const adjustments = [];
    for (const line of lines) {
      const batch = db.prepare('SELECT * FROM batches WHERE id = ?').get(line.batch_id);
      if (!batch) continue;
      const delta = line.counted_qty - batch.qty_on_hand;
      const costValue = delta * batch.unit_cost_piasters;
      const saleValue = delta * (line.sale_price_piasters || 0);
      db.prepare('UPDATE stock_count_lines SET variance_cost_piasters = ?, variance_sale_piasters = ? WHERE id = ?').run(costValue, saleValue, line.id);
      if (delta === 0) continue;
      postMovement(db, {
        item_id: batch.item_id,
        batch_id: batch.id,
        qty_delta: delta,
        type: 'adjustment',
        ref_type: 'stock_count',
        ref_id: count.id,
        unit_cost_piasters: batch.unit_cost_piasters,
        user_id: userId,
        note: line.reason ?? null,
      });
      adjustments.push({ batchId: batch.id, delta, counted: line.counted_qty, system: batch.qty_on_hand, costValue, saleValue });
    }
    const closedAt = nowIso();
    db.prepare("UPDATE stock_counts SET status = 'closed', closed_at = ?, period_end = ? WHERE id = ?").run(closedAt, closedAt, count.id);
    audit(db, { userId, action: 'count.closed', entity: 'stock_count', entityId: count.id, after: { lines: lines.length, adjustments: adjustments.length } });
    return { countId: count.id, lines: lines.length, adjustments };
  });
}

function countSummary(db, countId) {
  const lines = db.prepare('SELECT * FROM stock_count_lines WHERE count_id = ?').all(Number(countId));
  const variance = lines.reduce((a, l) => a + (l.counted_qty - l.system_qty), 0);
  const rows = lines.filter((l) => l.counted_qty !== l.system_qty).length;
  const costValue = lines.reduce((a, l) => a + (l.variance_cost_piasters ?? 0), 0);
  const saleValue = lines.reduce((a, l) => a + (l.variance_sale_piasters ?? 0), 0);
  return { lines: lines.length, rowsWithVariance: rows, varianceUnits: variance, varianceCostPiasters: costValue, varianceSalePiasters: saleValue };
}

// Who was on the counter while this period ran. The report groups by these shifts;
// it never names anyone as responsible.
function shiftsInPeriod(db, countId) {
  const count = db.prepare('SELECT * FROM stock_counts WHERE id = ?').get(Number(countId));
  if (!count) throw new Error('count_not_found');
  const from = count.period_start ?? count.started_at;
  const to = count.period_end ?? count.closed_at ?? nowIso();
  return db
    .prepare(
      `SELECT sh.id, sh.opened_at, sh.closed_at, u.name AS staff_name, u.role, u.staff_code,
              (SELECT COUNT(*) FROM sales s WHERE s.shift_id = sh.id) AS sales_count,
              (SELECT COALESCE(SUM(s.total_piasters),0) FROM sales s WHERE s.shift_id = sh.id AND s.status <> 'cancelled') AS sales_total,
              (SELECT COUNT(*) FROM customer_returns r WHERE r.shift_id = sh.id) AS returns_count
         FROM shifts sh JOIN users u ON u.id = sh.user_id
        WHERE sh.opened_at <= ? AND COALESCE(sh.closed_at, ?) >= ?
        ORDER BY sh.opened_at`
    )
    .all(to, to, from);
}

// For a shortage line, which shifts sold that item during the period.
function itemShiftSales(db, countId, itemId) {
  const count = db.prepare('SELECT * FROM stock_counts WHERE id = ?').get(Number(countId));
  const from = count?.period_start ?? count?.started_at;
  const to = count?.period_end ?? count?.closed_at ?? nowIso();
  return db
    .prepare(
      `SELECT sh.id AS shift_id, u.name AS staff_name, SUM(l.qty) AS qty, SUM(l.net_piasters) AS net
         FROM sale_lines l
         JOIN sales s ON s.id = l.sale_id
         LEFT JOIN shifts sh ON sh.id = s.shift_id
         LEFT JOIN users u ON u.id = sh.user_id
        WHERE l.item_id = ? AND s.occurred_at BETWEEN ? AND ? AND s.status <> 'cancelled'
        GROUP BY sh.id, u.name ORDER BY qty DESC`
    )
    .all(itemId, from, to);
}

function shortageReport(db, countId) {
  const count = db.prepare('SELECT * FROM stock_counts WHERE id = ?').get(Number(countId));
  if (!count) throw new Error('count_not_found');
  const lines = countLines(db, count.id).filter((l) => l.counted_qty !== l.system_qty);
  const rows = lines.map((line) => {
    const batch = db.prepare('SELECT item_id FROM batches WHERE id = ?').get(line.batch_id);
    return {
      ...line,
      delta: line.counted_qty - line.system_qty,
      shifts: itemShiftSales(db, count.id, batch.item_id),
    };
  });
  const decidedBy = count.decided_by ? db.prepare('SELECT name FROM users WHERE id = ?').get(count.decided_by) : null;
  return {
    count,
    lines: rows,
    summary: countSummary(db, count.id),
    shifts: shiftsInPeriod(db, count.id),
    decidedByName: decidedBy?.name ?? null,
  };
}

function decide(db, { countId, decision, note = null, userId = null }) {
  if (!DECISIONS.has(decision)) throw new Error('decision_invalid');
  return immediate(db, () => {
    const count = db.prepare('SELECT * FROM stock_counts WHERE id = ?').get(Number(countId));
    if (!count) throw new Error('count_not_found');
    if (count.status !== 'closed') throw new Error('count_not_closed');
    db.prepare('UPDATE stock_counts SET decision = ?, decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?')
      .run(decision, userId, nowIso(), note, count.id);
    audit(db, { userId, action: 'count.decision', entity: 'stock_count', entityId: count.id, before: { decision: count.decision }, after: { decision, note } });
    return db.prepare('SELECT * FROM stock_counts WHERE id = ?').get(count.id);
  });
}

module.exports = {
  startCount, getOpenCount, countLines, searchBatches, recordCountLine, closeCount,
  countSummary, shiftsInPeriod, itemShiftSales, shortageReport, decide, DECISIONS,
};
