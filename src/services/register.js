'use strict';

const { immediate, audit } = require('../db');

const MONTHS_IN_YEAR = 12;

function lastDayOfMonth(month) {
  const [year, m] = String(month).split('-').map(Number);
  const day = new Date(Date.UTC(year, m, 0)).getUTCDate();
  return `${month}-${String(day).padStart(2, '0')}`;
}

function nextRegisterNo(db, year) {
  const prefix = `REG-${year}-`;
  const row = db
    .prepare('SELECT register_no FROM expiry_register_entries WHERE register_no LIKE ? ORDER BY register_no DESC LIMIT 1')
    .get(`${prefix}%`);
  const next = row ? Number(row.register_no.slice(prefix.length)) + 1 : 1;
  return `${prefix}${String(next).padStart(4, '0')}`;
}

function currentMonth() {
  return new Date().toISOString().slice(0, 7);
}

// A batch is expired once its month has passed. Segregation does not move stock:
// the units are already on hand, they simply stop being sellable and enter the register.
function scanExpired(db, { asOfMonth = currentMonth(), userId = null } = {}) {
  const candidates = db
    .prepare(
      `SELECT b.*, i.name_ar, i.name_en, i.manufacturer, s.name AS supplier_name
         FROM batches b
         JOIN items i ON i.id = b.item_id
         JOIN suppliers s ON s.id = b.supplier_id
        WHERE b.qty_on_hand > 0 AND b.status = 'in_stock' AND b.expiry_month < ?
        ORDER BY b.expiry_month ASC, b.id ASC`
    )
    .all(asOfMonth);

  if (candidates.length === 0) return { month: asOfMonth, registered: [] };

  return immediate(db, () => {
    const registered = [];
    for (const batch of candidates) {
      const year = Number(batch.expiry_month.slice(0, 4));
      const registerNo = nextRegisterNo(db, year);
      const at = new Date().toISOString();
      db.prepare(
        `INSERT INTO expiry_register_entries
           (batch_id, qty, expired_on, segregated_at, stamped, register_no, recorded_by, notes,
            product_name_snapshot, manufacturer_snapshot, supplier_name_snapshot, batch_no_snapshot, location)
         VALUES (?, ?, ?, ?, 0, ?, ?, NULL, ?, ?, ?, ?, NULL)`
      ).run(
        batch.id,
        batch.qty_on_hand,
        lastDayOfMonth(batch.expiry_month),
        at,
        registerNo,
        userId,
        batch.name_ar || batch.name_en,
        batch.manufacturer,
        batch.supplier_name,
        batch.batch_no
      );
      db.prepare("UPDATE batches SET status = 'expired' WHERE id = ?").run(batch.id);
      // A hold on a batch that just expired is meaningless: release it so nothing looks reserved.
      db.prepare("UPDATE holds SET released_at = ?, release_reason = 'batch_expired' WHERE batch_id = ? AND released_at IS NULL").run(at, batch.id);
      audit(db, { userId, action: 'register.entry', entity: 'batch', entityId: batch.id, after: { register_no: registerNo, qty: batch.qty_on_hand } });
      registered.push({ batchId: batch.id, registerNo, qty: batch.qty_on_hand });
    }
    return { month: asOfMonth, registered };
  });
}

function listRegister(db) {
  return db
    .prepare(
      `SELECT r.*, b.batch_no AS live_batch_no, b.expiry_month, b.qty_on_hand, b.unit_cost_piasters,
              i.name_ar, i.name_en, i.manufacturer AS live_manufacturer, s.name AS supplier_name
         FROM expiry_register_entries r
         JOIN batches b ON b.id = r.batch_id
         JOIN items i ON i.id = b.item_id
         JOIN suppliers s ON s.id = b.supplier_id
        ORDER BY r.expired_on ASC, r.register_no ASC`
    )
    .all();
}

// Segregated stock that is not in the register yet: expired, still on hand, no entry.
function unregisteredExpired(db) {
  return db
    .prepare(
      `SELECT b.id, b.batch_no, b.expiry_month, b.qty_on_hand, i.name_ar, i.name_en, s.name AS supplier_name
         FROM batches b JOIN items i ON i.id = b.item_id JOIN suppliers s ON s.id = b.supplier_id
        WHERE b.qty_on_hand > 0 AND b.expiry_month < ?
          AND b.id NOT IN (SELECT batch_id FROM expiry_register_entries)
        ORDER BY b.expiry_month ASC`
    )
    .all(currentMonth());
}

function updateEntry(db, id, { stamped, location, manufacturer, userId = null }) {
  return immediate(db, () => {
    const entry = db.prepare('SELECT * FROM expiry_register_entries WHERE id = ?').get(Number(id));
    if (!entry) throw new Error('register_entry_not_found');
    const batch = db.prepare('SELECT * FROM batches WHERE id = ?').get(entry.batch_id);
    const before = { stamped: entry.stamped, location: entry.location, manufacturer: entry.manufacturer_snapshot };

    if (typeof stamped === 'boolean') db.prepare('UPDATE expiry_register_entries SET stamped = ? WHERE id = ?').run(stamped ? 1 : 0, entry.id);
    if (typeof location === 'string') db.prepare('UPDATE expiry_register_entries SET location = ? WHERE id = ?').run(location.trim() || null, entry.id);
    if (typeof manufacturer === 'string' && manufacturer.trim()) {
      db.prepare('UPDATE expiry_register_entries SET manufacturer_snapshot = ? WHERE id = ?').run(manufacturer.trim(), entry.id);
      if (batch) db.prepare('UPDATE items SET manufacturer = ? WHERE id = ? AND (manufacturer IS NULL OR manufacturer = ?)').run(manufacturer.trim(), batch.item_id, '');
    }
    audit(db, { userId, action: 'register.updated', entity: 'expiry_register_entry', entityId: entry.id, before, after: { stamped, location, manufacturer } });
    return db.prepare('SELECT * FROM expiry_register_entries WHERE id = ?').get(entry.id);
  });
}

function registerSummary(db) {
  const rows = listRegister(db);
  return {
    entries: rows.length,
    units: rows.reduce((a, r) => a + r.qty, 0),
    valuePiasters: rows.reduce((a, r) => a + r.qty * r.unit_cost_piasters, 0),
    unstamped: rows.filter((r) => !r.stamped).length,
    missingManufacturer: rows.filter((r) => !r.manufacturer_snapshot).length,
  };
}

module.exports = { scanExpired, listRegister, unregisteredExpired, updateEntry, registerSummary, nextRegisterNo, lastDayOfMonth, currentMonth, MONTHS_IN_YEAR };
