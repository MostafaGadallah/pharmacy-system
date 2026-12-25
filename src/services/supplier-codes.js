'use strict';

// Which of a distributor's codes means which item here. This mapping is the whole reason an
// invoice line can be posted without anyone typing the item again, so it has to be visible and
// correctable: a wrong mapping does not fail loudly, it silently sends every future invoice of
// that code to the wrong batch, the wrong cost and the wrong margin.

const { immediate, audit } = require('../db');

function listCodes(db, supplierId, { q = '', limit = 200 } = {}) {
  const term = String(q ?? '').trim();
  const like = `%${term}%`;
  // How many invoice lines carry each code comes from one grouped query, not a subquery per row:
  // a distributor with thousands of codes made the screen take most of a second.
  const usage = new Map(
    db
      .prepare(
        `SELECT raw_supplier_code AS code, COUNT(*) AS n
           FROM purchase_invoice_lines l JOIN purchase_invoices i ON i.id = l.invoice_id
          WHERE i.supplier_id = ?
          GROUP BY raw_supplier_code`
      )
      .all(Number(supplierId))
      .map((row) => [row.code, row.n])
  );
  const rows = db
    .prepare(
      `SELECT c.supplier_code, c.item_id, i.name_ar, i.name_en, i.barcode
         FROM supplier_item_codes c JOIN items i ON i.id = c.item_id
        WHERE c.supplier_id = ?
          AND (? = '' OR c.supplier_code LIKE ? OR i.name_en LIKE ? OR i.name_ar LIKE ? OR i.barcode LIKE ?)
        ORDER BY i.name_en LIMIT ?`
    )
    .all(Number(supplierId), term, like, like, like, like, Number(limit));
  return rows.map((row) => ({ ...row, invoices: usage.get(row.supplier_code) ?? 0 }));
}

function countCodes(db, supplierId) {
  return db.prepare('SELECT COUNT(*) AS n FROM supplier_item_codes WHERE supplier_id = ?').get(Number(supplierId)).n;
}

function setCode(db, { supplierId, supplierCode, itemId, userId = null }) {
  const code = String(supplierCode ?? '').trim();
  if (!code) throw new Error('supplier_code_required');
  return immediate(db, () => {
    const supplier = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(Number(supplierId));
    if (!supplier) throw new Error('supplier_not_found');
    const item = db.prepare('SELECT * FROM items WHERE id = ?').get(Number(itemId));
    if (!item) throw new Error('item_not_found');
    const before = db
      .prepare('SELECT item_id FROM supplier_item_codes WHERE supplier_id = ? AND supplier_code = ?')
      .get(supplier.id, code);
    db.prepare('INSERT OR REPLACE INTO supplier_item_codes (supplier_id, supplier_code, item_id) VALUES (?, ?, ?)')
      .run(supplier.id, code, item.id);
    audit(db, {
      userId,
      action: before ? 'supplier_code.remapped' : 'supplier_code.mapped',
      entity: 'supplier_item_codes',
      entityId: null,
      before: before ? { item: before.item_id } : null,
      after: { supplier: supplier.id, code, item: item.id },
    });
    return { supplierId: supplier.id, code, itemId: item.id, changed: before ? before.item_id !== item.id : true };
  });
}

function removeCode(db, { supplierId, supplierCode, userId = null }) {
  const code = String(supplierCode ?? '').trim();
  if (!code) throw new Error('supplier_code_required');
  return immediate(db, () => {
    const before = db
      .prepare('SELECT item_id FROM supplier_item_codes WHERE supplier_id = ? AND supplier_code = ?')
      .get(Number(supplierId), code);
    if (!before) throw new Error('supplier_code_not_found');
    db.prepare('DELETE FROM supplier_item_codes WHERE supplier_id = ? AND supplier_code = ?').run(Number(supplierId), code);
    audit(db, { userId, action: 'supplier_code.removed', entity: 'supplier_item_codes', entityId: null, before: { supplier: Number(supplierId), code, item: before.item_id } });
    return { removed: true };
  });
}

// Item search for the mapping screen. Supplier codes are the thing being bound, so the search
// works on the pharmacy's own names and barcodes, never on the distributor's wording.
function searchItems(db, query, limit = 20) {
  const q = String(query ?? '').trim();
  if (!q) return [];
  const like = `%${q}%`;
  return db
    .prepare(
      `SELECT id, name_ar, name_en, barcode FROM items
        WHERE name_en LIKE ? OR name_ar LIKE ? OR barcode LIKE ?
        ORDER BY name_en LIMIT ?`
    )
    .all(like, like, like, Number(limit));
}

module.exports = { listCodes, countCodes, setCode, removeCode, searchItems };
