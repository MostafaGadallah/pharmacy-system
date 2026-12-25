'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const counts = require('../src/services/counts');
const { report } = require('../src/services/recompute');
const { makeDb, stockItem } = require('./helpers');

function stocked(db, qty = 10) {
  return stockItem(db, { barcode: '6221000000086', pricePiasters: 2500, lots: [{ qty, expiry: '2027-05', batchNo: 'CNT-1' }] });
}

test('phase 3 check: two missing units post exactly one adjustment and the ledger stays the truth', () => {
  const db = makeDb();
  const { item } = stocked(db, 10);
  const batch = db.prepare('SELECT * FROM batches WHERE item_id = ?').get(item.id);
  const count = counts.startCount(db, { userId: 1 });

  counts.recordCountLine(db, { countId: count.id, batchId: batch.id, countedQty: 8, reason: 'فاقد', userId: 1 });
  const result = counts.closeCount(db, { countId: count.id, userId: 1 });

  assert.equal(result.adjustments.length, 1);
  assert.equal(result.adjustments[0].delta, -2);
  assert.equal(db.prepare('SELECT qty_on_hand FROM batches WHERE id = ?').get(batch.id).qty_on_hand, 8);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM stock_movements WHERE type = 'adjustment'").get().n, 1);
  assert.equal(report(db).driftCount, 0);
});

test('a count that finds more than the system posts a positive movement, it never overwrites', () => {
  const db = makeDb();
  const { item } = stocked(db, 3);
  const batch = db.prepare('SELECT * FROM batches WHERE item_id = ?').get(item.id);
  const count = counts.startCount(db, { userId: 1 });
  counts.recordCountLine(db, { countId: count.id, batchId: batch.id, countedQty: 5, userId: 1 });
  const result = counts.closeCount(db, { countId: count.id, userId: 1 });

  assert.equal(result.adjustments[0].delta, 2);
  const movements = db.prepare("SELECT qty_delta, ref_type, ref_id FROM stock_movements WHERE type = 'adjustment'").all();
  assert.equal(movements.length, 1);
  assert.equal(movements[0].ref_type, 'stock_count');
  assert.equal(movements[0].ref_id, count.id);
});

test('a count with no difference posts nothing', () => {
  const db = makeDb();
  const { item } = stocked(db, 4);
  const batch = db.prepare('SELECT * FROM batches WHERE item_id = ?').get(item.id);
  const count = counts.startCount(db, { userId: 1 });
  counts.recordCountLine(db, { countId: count.id, batchId: batch.id, countedQty: 4, userId: 1 });
  const result = counts.closeCount(db, { countId: count.id, userId: 1 });
  assert.equal(result.adjustments.length, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM stock_movements WHERE type = 'adjustment'").get().n, 0);
});

test('counting the same batch twice updates the line instead of adding a second one', () => {
  const db = makeDb();
  const { item } = stocked(db, 6);
  const batch = db.prepare('SELECT * FROM batches WHERE item_id = ?').get(item.id);
  const count = counts.startCount(db, { userId: 1 });
  counts.recordCountLine(db, { countId: count.id, batchId: batch.id, countedQty: 5, userId: 1 });
  counts.recordCountLine(db, { countId: count.id, batchId: batch.id, countedQty: 6, userId: 1 });
  assert.equal(counts.countLines(db, count.id).length, 1);
  assert.equal(counts.countLines(db, count.id)[0].counted_qty, 6);
});

test('a closed count takes no more lines, and only one count is open at a time', () => {
  const db = makeDb();
  const { item } = stocked(db, 2);
  const batch = db.prepare('SELECT * FROM batches WHERE item_id = ?').get(item.id);
  const count = counts.startCount(db, { userId: 1 });
  assert.equal(counts.startCount(db, { userId: 1 }).id, count.id);
  counts.closeCount(db, { countId: count.id, userId: 1 });
  assert.throws(() => counts.recordCountLine(db, { countId: count.id, batchId: batch.id, countedQty: 1 }), /count_closed/);
  assert.notEqual(counts.startCount(db, { userId: 2 }).id, count.id);
});

const { recordSale } = require('../src/services/sales');

test('phase 3 check: the variance is valued at cost and at sale price', () => {
  const db = makeDb();
  const { item } = stocked(db, 10);
  const batch = db.prepare('SELECT * FROM batches WHERE item_id = ?').get(item.id);
  const count = counts.startCount(db, { userId: 1 });
  counts.recordCountLine(db, { countId: count.id, batchId: batch.id, countedQty: 8, userId: 1 });
  counts.closeCount(db, { countId: count.id, userId: 1 });

  const line = counts.countLines(db, count.id)[0];
  assert.equal(line.variance_cost_piasters, -2 * batch.unit_cost_piasters);
  assert.equal(line.variance_sale_piasters, -2 * 2500);
  const summary = counts.countSummary(db, count.id);
  assert.equal(summary.varianceCostPiasters, -2 * batch.unit_cost_piasters);
  assert.equal(summary.varianceSalePiasters, -5000);
});

test('phase 3 check: the report names the shifts that worked the period, not a culprit', () => {
  const db = makeDb();
  const { item } = stocked(db, 10);
  const shift = db.prepare('INSERT INTO shifts (user_id, opened_at) VALUES (1, ?)').run(new Date(Date.now() - 60000).toISOString());
  recordSale(db, { lines: [{ itemId: item.id, qty: 1 }], source: 'walk_in', userId: 1, shiftId: Number(shift.lastInsertRowid) });

  const count = counts.startCount(db, { userId: 2 });
  const batch = db.prepare('SELECT * FROM batches WHERE item_id = ?').get(item.id);
  counts.recordCountLine(db, { countId: count.id, batchId: batch.id, countedQty: 7, reason: 'نقص', userId: 2 });
  counts.closeCount(db, { countId: count.id, userId: 2 });

  const report = counts.shortageReport(db, count.id);
  assert.equal(report.lines.length, 1);
  assert.equal(report.lines[0].delta, -2);
  assert.equal(report.shifts.length, 1);
  assert.equal(report.shifts[0].staff_name, 'صاحب الصيدلية');
  assert.equal(report.shifts[0].sales_count, 1);
  assert.equal(report.lines[0].shifts[0].qty, 1, 'the shift that sold the item is listed beside the shortage');
  assert.equal(report.count.decision, 'pending');
});

test('the period starts where the previous count ended', () => {
  const db = makeDb();
  stocked(db, 5);
  const first = counts.startCount(db, { userId: 1 });
  counts.closeCount(db, { countId: first.id, userId: 1 });
  const closed = db.prepare('SELECT closed_at FROM stock_counts WHERE id = ?').get(first.id);
  const second = counts.startCount(db, { userId: 1 });
  assert.equal(second.period_start, closed.closed_at);
});

test('phase 3 check: a decision records who decided, when, and the note', () => {
  const db = makeDb();
  const { item } = stocked(db, 4);
  const batch = db.prepare('SELECT * FROM batches WHERE item_id = ?').get(item.id);
  const count = counts.startCount(db, { userId: 1 });
  counts.recordCountLine(db, { countId: count.id, batchId: batch.id, countedQty: 2, userId: 1 });

  assert.throws(() => counts.decide(db, { countId: count.id, decision: 'charged', userId: 1 }), /count_not_closed/);
  counts.closeCount(db, { countId: count.id, userId: 1 });
  assert.throws(() => counts.decide(db, { countId: count.id, decision: 'hanged', userId: 1 }), /decision_invalid/);

  counts.decide(db, { countId: count.id, decision: 'charged', note: 'اتفقنا يتحمل نصف القيمة', userId: 1 });
  const row = db.prepare('SELECT * FROM stock_counts WHERE id = ?').get(count.id);
  assert.equal(row.decision, 'charged');
  assert.equal(row.decided_by, 1);
  assert.ok(row.decided_at);
  assert.equal(row.decision_note, 'اتفقنا يتحمل نصف القيمة');
  assert.equal(counts.shortageReport(db, count.id).decidedByName, 'صاحب الصيدلية');
});

test('the session stays readable after it closes', () => {
  const db = makeDb();
  const { item } = stocked(db, 3);
  const batch = db.prepare('SELECT * FROM batches WHERE item_id = ?').get(item.id);
  const count = counts.startCount(db, { userId: 1 });
  counts.recordCountLine(db, { countId: count.id, batchId: batch.id, countedQty: 1, userId: 1 });
  counts.closeCount(db, { countId: count.id, userId: 1 });
  const later = db.prepare('SELECT * FROM batches WHERE id = ?').get(batch.id);
  assert.equal(later.qty_on_hand, 1);
  assert.equal(counts.countLines(db, count.id)[0].counted_qty, 1);
  assert.equal(counts.countLines(db, count.id)[0].system_qty, 3);
});

// ---- phase 3b: scope, worksheet, cancellation, causes ----

test('phase 3b check: a count has a scope, and the default is a cycle count of fast movers', () => {
  const db = makeDb();
  const { item } = stocked(db, 20);
  recordSale(db, { lines: [{ itemId: item.id, qty: 5 }], source: 'walk_in' });

  const count = counts.startCount(db, { userId: 1 });
  assert.equal(count.scope_type, 'fast_movers');
  const scoped = db.prepare('SELECT item_id FROM stock_count_scope_items WHERE count_id = ?').all(count.id);
  assert.deepEqual(scoped.map((r) => r.item_id), [item.id], 'the item sold this month is in the cycle count');
});

test('phase 3b check: a zone count needs its label, and chosen items need a list', () => {
  const db = makeDb();
  stocked(db, 5);
  assert.throws(() => counts.startCount(db, { userId: 1, scopeType: 'zone' }), /scope_label_required/);
  assert.throws(() => counts.startCount(db, { userId: 1, scopeType: 'items', itemIds: [] }), /scope_items_required/);
  assert.throws(() => counts.startCount(db, { userId: 1, scopeType: 'everything' }), /scope_invalid/);
  const zone = counts.startCount(db, { userId: 1, scopeType: 'zone', scopeLabel: 'رف ٣' });
  assert.equal(zone.scope_label, 'رف ٣');
});

test('phase 3b check: a blank worksheet cell is "not counted" and posts nothing, while zero posts a full shortage', () => {
  const db = makeDb();
  const { item } = stocked(db, 6);
  const batch = db.prepare('SELECT * FROM batches WHERE item_id = ?').get(item.id);
  const count = counts.startCount(db, { userId: 1, scopeType: 'items', itemIds: [item.id] });

  const sheet = counts.worksheet(db, count.id);
  assert.equal(sheet.length, 1);
  assert.equal(sheet[0].counted_qty, null);

  const saved = counts.recordWorksheet(db, { countId: count.id, rows: [{ batchId: batch.id, countedQty: '' }], userId: 1 });
  assert.equal(saved.recorded, 0);
  assert.equal(saved.skipped, 1);
  counts.closeCount(db, { countId: count.id, userId: 1 });
  assert.equal(db.prepare('SELECT qty_on_hand FROM batches WHERE id = ?').get(batch.id).qty_on_hand, 6, 'a skipped row leaves stock alone');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM stock_movements WHERE type = 'adjustment'").get().n, 0);

  const second = counts.startCount(db, { userId: 1, scopeType: 'items', itemIds: [item.id] });
  counts.recordWorksheet(db, { countId: second.id, rows: [{ batchId: batch.id, countedQty: '0' }], userId: 1 });
  const closed = counts.closeCount(db, { countId: second.id, userId: 1 });
  assert.equal(closed.adjustments.length, 1);
  assert.equal(closed.adjustments[0].delta, -6, 'a real zero is counted and posts the shortage');
});

test('phase 3b check: nothing moves until approval, and cancelling leaves the ledger untouched', () => {
  const db = makeDb();
  const { item } = stocked(db, 9);
  const batch = db.prepare('SELECT * FROM batches WHERE item_id = ?').get(item.id);
  const count = counts.startCount(db, { userId: 1, scopeType: 'items', itemIds: [item.id] });
  counts.recordWorksheet(db, { countId: count.id, rows: [{ batchId: batch.id, countedQty: '4', causeCode: 'shortage' }], userId: 1 });

  assert.equal(db.prepare('SELECT qty_on_hand FROM batches WHERE id = ?').get(batch.id).qty_on_hand, 9, 'recording lines moves nothing');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM stock_movements WHERE type = 'adjustment'").get().n, 0);

  const cancelled = counts.cancelCount(db, { countId: count.id, userId: 1, note: 'اتعدّت بالغلط' });
  assert.ok(cancelled.cancelled_at);
  assert.equal(cancelled.status, 'closed');
  assert.equal(db.prepare('SELECT qty_on_hand FROM batches WHERE id = ?').get(batch.id).qty_on_hand, 9);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM stock_movements WHERE type = 'adjustment'").get().n, 0);
  assert.throws(() => counts.recordCountLine(db, { countId: count.id, batchId: batch.id, countedQty: 3 }), /count_cancelled/);
  assert.throws(() => counts.closeCount(db, { countId: count.id, userId: 1 }), /count_cancelled/);
});

test('phase 3b check: every variance line can carry a cause code, and the report groups them', () => {
  const db = makeDb();
  const { item } = stocked(db, 10);
  const batch = db.prepare('SELECT * FROM batches WHERE item_id = ?').get(item.id);
  const count = counts.startCount(db, { userId: 1, scopeType: 'items', itemIds: [item.id] });
  assert.throws(
    () => counts.recordCountLine(db, { countId: count.id, batchId: batch.id, countedQty: 8, causeCode: 'stolen' }),
    /cause_invalid/
  );
  // The reason has to fit the direction: 8 counted against 10 on the books is a shortage, and a
  // missing purchase receipt cannot explain a shelf that holds less than the books.
  assert.throws(
    () => counts.recordCountLine(db, { countId: count.id, batchId: batch.id, countedQty: 8, causeCode: 'unposted_receipt' }),
    /cause_direction_invalid/
  );
  counts.recordCountLine(db, { countId: count.id, batchId: batch.id, countedQty: 8, causeCode: 'unrecorded_sale', reason: 'بيع مش متسجل', userId: 1 });
  counts.closeCount(db, { countId: count.id, userId: 1 });

  const report = counts.shortageReport(db, count.id);
  assert.equal(report.lines[0].cause_code, 'unrecorded_sale');
  assert.deepEqual(report.causes, { unrecorded_sale: 1 });
});

test('count check: a surplus takes a surplus reason and a shortage takes a shortage reason', () => {
  const db = makeDb();
  const { item } = stocked(db, 10);
  const batch = db.prepare('SELECT * FROM batches WHERE item_id = ?').get(item.id);
  const count = counts.startCount(db, { userId: 1, scopeType: 'items', itemIds: [item.id] });

  assert.throws(
    () => counts.recordCountLine(db, { countId: count.id, batchId: batch.id, countedQty: 12, causeCode: 'unrecorded_sale' }),
    /cause_direction_invalid/
  );
  const line = counts.recordCountLine(db, { countId: count.id, batchId: batch.id, countedQty: 12, causeCode: 'over_delivery', userId: 1 });
  assert.equal(line.counted_qty, 12);
  // A reason that fits either direction is accepted on both.
  counts.recordCountLine(db, { countId: count.id, batchId: batch.id, countedQty: 7, causeCode: 'entry_error', userId: 1 });
  // And no cause at all is always allowed: the count can be closed undecided.
  counts.recordCountLine(db, { countId: count.id, batchId: batch.id, countedQty: 10, causeCode: null, userId: 1 });
});
