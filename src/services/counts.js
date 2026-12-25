'use strict';

const { immediate, audit } = require('../db');
const { postMovement } = require('./ledger');

const nowIso = () => new Date().toISOString();
const DECISIONS = new Set(['pending', 'charged', 'logged', 'written_off']);
const SCOPES = new Set(['zone', 'items', 'fast_movers', 'high_value']);
// A variance has a direction, and the reason has to match it: a shelf holding more than the
// books cannot be explained by an unrecorded sale, and a shelf holding less cannot be explained
// by a delivery that arrived and was never entered. Filing a surplus under a shortage cause is
// how a count ends up blaming someone for stock that is standing right there.
const CAUSES = new Set([
  'unposted_receipt', 'unapplied_return', 'over_delivery', 'entry_error',
  'unrecorded_sale', 'dispensing_error', 'shortage', 'other',
]);
const CAUSE_DIR = {
  unposted_receipt: 'surplus',
  unapplied_return: 'surplus',
  over_delivery: 'surplus',
  entry_error: 'both',
  unrecorded_sale: 'shortage',
  dispensing_error: 'shortage',
  shortage: 'shortage',
  other: 'both',
};
const CAUSE_OPTIONS = [
  ['', 'بدون سبب', 'both'],
  ['unposted_receipt', 'فاتورة شراء مش متسجلة', 'surplus'],
  ['unapplied_return', 'مرتجع مش متطبق', 'surplus'],
  ['over_delivery', 'زيادة في التسليم', 'surplus'],
  ['entry_error', 'خطأ في التسجيل', 'both'],
  ['unrecorded_sale', 'بيع مش متسجل', 'shortage'],
  ['dispensing_error', 'خطأ صرف', 'shortage'],
  ['shortage', 'فاقد', 'shortage'],
  ['other', 'حاجة تانية', 'both'],
];
const CYCLE_LIMIT = 30;

function previousClosedCount(db) {
  return db.prepare("SELECT * FROM stock_counts WHERE status = 'closed' ORDER BY id DESC LIMIT 1").get();
}

function firstMovementAt(db) {
  const row = db.prepare('SELECT MIN(occurred_at) AS at FROM stock_movements').get();
  return row?.at ?? null;
}

// A count covers a period: from the end of the previous count, or from the first movement
// the ledger ever saw. The period is what the shortage report attributes shifts to.
// A count always has a scope. Cycle counts (fast movers, high value, chosen items) are
// the default; a zone is for walking a shelf with the scanner. Never "everything".
function scopeItems(db, { scopeType, itemIds = [] }) {
  if (scopeType === 'items') {
    if (!Array.isArray(itemIds) || itemIds.length === 0) throw new Error('scope_items_required');
    const rows = db.prepare(`SELECT id FROM items WHERE id IN (${itemIds.map(() => '?').join(',')})`).all(...itemIds.map(Number));
    if (rows.length === 0) throw new Error('scope_items_not_found');
    return rows.map((r) => r.id);
  }
  if (scopeType === 'fast_movers') {
    return db
      .prepare(
        `SELECT l.item_id AS id, SUM(l.qty) AS sold
           FROM sale_lines l JOIN sales s ON s.id = l.sale_id
          WHERE s.status <> 'cancelled' AND s.occurred_at >= ?
          GROUP BY l.item_id ORDER BY sold DESC LIMIT ?`
      )
      .all(new Date(Date.now() - 30 * 86400000).toISOString(), CYCLE_LIMIT)
      .map((r) => r.id);
  }
  if (scopeType === 'high_value') {
    return db
      .prepare(
        `SELECT item_id AS id, SUM(qty_on_hand * unit_cost_piasters) AS value
           FROM batches WHERE qty_on_hand > 0
          GROUP BY item_id ORDER BY value DESC LIMIT ?`
      )
      .all(CYCLE_LIMIT)
      .map((r) => r.id);
  }
  return [];
}

function startCount(db, { userId = null, note = null, scopeType = 'fast_movers', scopeLabel = null, itemIds = [] } = {}) {
  const open = db.prepare("SELECT * FROM stock_counts WHERE status = 'open' ORDER BY id DESC LIMIT 1").get();
  if (open) return open;
  if (!SCOPES.has(scopeType)) throw new Error('scope_invalid');
  if (scopeType === 'zone' && !String(scopeLabel ?? '').trim()) throw new Error('scope_label_required');
  const chosen = scopeItems(db, { scopeType, itemIds });

  return immediate(db, () => {
    const previous = previousClosedCount(db);
    const periodStart = previous?.closed_at ?? firstMovementAt(db) ?? nowIso();
    const info = db
      .prepare("INSERT INTO stock_counts (started_at, user_id, status, note, period_start, scope_type, scope_label) VALUES (?, ?, 'open', ?, ?, ?, ?)")
      .run(nowIso(), userId, note, periodStart, scopeType, scopeLabel ? String(scopeLabel).trim() : null);
    const countId = Number(info.lastInsertRowid);
    const stmt = db.prepare('INSERT INTO stock_count_scope_items (count_id, item_id) VALUES (?, ?)');
    for (const id of chosen) stmt.run(countId, id);
    audit(db, { userId, action: 'count.started', entity: 'stock_count', entityId: countId, after: { period_start: periodStart, scope_type: scopeType, items: chosen.length } });
    return db.prepare('SELECT * FROM stock_counts WHERE id = ?').get(countId);
  });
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
      `SELECT b.id, b.batch_no, b.expiry_month, b.qty_on_hand, i.name_ar, i.name_en, i.default_price_piasters, i.barcode
         FROM batches b JOIN items i ON i.id = b.item_id
        WHERE b.qty_on_hand > 0 AND (i.name_en LIKE ? OR i.name_ar LIKE ? OR b.batch_no LIKE ? OR i.barcode = ?)
        ORDER BY b.expiry_month ASC, b.id ASC LIMIT ?`
    )
    .all(like, like, like, String(query ?? '').trim(), limit);
}

// One counted row. The expected quantity and the sale price are captured now, so the
// session keeps what the system believed while somebody stood in front of the shelf.
function recordCountLine(db, { countId, batchId, countedQty, reason = null, causeCode = null, userId = null }) {
  const qty = Number(countedQty);
  if (!Number.isInteger(qty) || qty < 0) throw new Error('counted_qty_invalid');
  return immediate(db, () => {
    const count = db.prepare('SELECT * FROM stock_counts WHERE id = ?').get(Number(countId));
    if (!count) throw new Error('count_not_found');
    if (count.cancelled_at) throw new Error('count_cancelled');
    if (count.status !== 'open') throw new Error('count_closed');
    if (causeCode && !CAUSES.has(causeCode)) throw new Error('cause_invalid');
    const batch = db.prepare('SELECT * FROM batches WHERE id = ?').get(Number(batchId));
    if (!batch) throw new Error('batch_not_found');
    // The reason has to fit the direction of the difference, checked here rather than in the
    // form so a direct post cannot file a surplus under a shortage.
    const dir = CAUSE_DIR[causeCode];
    if (dir && dir !== 'both' && qty !== batch.qty_on_hand) {
      const actual = qty > batch.qty_on_hand ? 'surplus' : 'shortage';
      if (dir !== actual) throw new Error('cause_direction_invalid');
    }
    const item = db.prepare('SELECT * FROM items WHERE id = ?').get(batch.item_id);
    const salePrice = item?.default_price_piasters ?? 0;

    const existing = db.prepare('SELECT * FROM stock_count_lines WHERE count_id = ? AND batch_id = ?').get(count.id, batch.id);
    if (existing) {
      db.prepare('UPDATE stock_count_lines SET counted_qty = ?, system_qty = ?, sale_price_piasters = ?, reason = ?, cause_code = ? WHERE id = ?')
        .run(qty, batch.qty_on_hand, salePrice, reason, causeCode, existing.id);
      return db.prepare('SELECT * FROM stock_count_lines WHERE id = ?').get(existing.id);
    }
    const info = db
      .prepare('INSERT INTO stock_count_lines (count_id, batch_id, system_qty, counted_qty, reason, cause_code, sale_price_piasters) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(count.id, batch.id, batch.qty_on_hand, qty, reason, causeCode, salePrice);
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
    if (count.cancelled_at) throw new Error('count_cancelled');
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
  const causes = {};
  for (const row of rows) {
    const key = row.cause_code || 'unset';
    causes[key] = (causes[key] ?? 0) + 1;
  }
  return {
    count,
    lines: rows,
    summary: countSummary(db, count.id),
    shifts: shiftsInPeriod(db, count.id),
    decidedByName: decidedBy?.name ?? null,
    causes,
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


// The worksheet: every batch of the scoped items, with what the system holds and
// whatever was already recorded for it. A blank cell is "not counted", not zero.
function worksheet(db, countId) {
  const count = db.prepare('SELECT * FROM stock_counts WHERE id = ?').get(Number(countId));
  if (!count) throw new Error('count_not_found');
  const scoped = db.prepare('SELECT item_id FROM stock_count_scope_items WHERE count_id = ?').all(count.id).map((r) => r.item_id);
  if (scoped.length === 0) return [];
  return db
    .prepare(
      `SELECT b.id AS batch_id, b.batch_no, b.expiry_month, b.qty_on_hand, i.name_ar, i.name_en, i.barcode,
              l.counted_qty, l.cause_code, l.reason
         FROM batches b
         JOIN items i ON i.id = b.item_id
         LEFT JOIN stock_count_lines l ON l.batch_id = b.id AND l.count_id = ?
        WHERE b.item_id IN (${scoped.map(() => '?').join(',')}) AND b.qty_on_hand > 0
        ORDER BY i.name_en, b.expiry_month`
    )
    .all(count.id, ...scoped);
}

// Rows posted from the worksheet. Blank means not counted: no line, no variance.
function recordWorksheet(db, { countId, rows = [], userId = null }) {
  const recorded = [];
  const skipped = [];
  for (const row of rows) {
    const raw = row.countedQty;
    if (raw === '' || raw === null || raw === undefined) {
      skipped.push(row.batchId);
      continue;
    }
    const qty = Number(raw);
    if (!Number.isInteger(qty) || qty < 0) throw new Error(`counted_qty_invalid:${row.batchId}`);
    recorded.push(
      recordCountLine(db, {
        countId,
        batchId: row.batchId,
        countedQty: qty,
        causeCode: row.causeCode || null,
        reason: row.reason ?? null,
        userId,
      })
    );
  }
  return { recorded: recorded.length, skipped: skipped.length };
}

// Cancelling leaves no trace in the ledger: the session closes with no movements.
function cancelCount(db, { countId, userId = null, note = null }) {
  return immediate(db, () => {
    const count = db.prepare('SELECT * FROM stock_counts WHERE id = ?').get(Number(countId));
    if (!count) throw new Error('count_not_found');
    if (count.status !== 'open' || count.cancelled_at) throw new Error('count_not_open');
    const at = nowIso();
    db.prepare("UPDATE stock_counts SET status = 'closed', closed_at = ?, period_end = ?, cancelled_at = ?, cancelled_by = ?, decision_note = COALESCE(?, decision_note) WHERE id = ?")
      .run(at, at, at, userId, note, count.id);
    audit(db, { userId, action: 'count.cancelled', entity: 'stock_count', entityId: count.id });
    return db.prepare('SELECT * FROM stock_counts WHERE id = ?').get(count.id);
  });
}

module.exports = { CAUSE_OPTIONS, CAUSE_DIR,
  startCount, getOpenCount, countLines, searchBatches, recordCountLine, closeCount,
  countSummary, shiftsInPeriod, itemShiftSales, shortageReport, decide, DECISIONS,
  worksheet, recordWorksheet, cancelCount, scopeItems, SCOPES, CAUSES,
};
