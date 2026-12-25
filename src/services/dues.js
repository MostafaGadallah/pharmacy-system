'use strict';

const { immediate, audit } = require('../db');

const nowIso = () => new Date().toISOString();
const BUCKETS = [
  { key: '0_30', label: '٠-٣٠ يوم', max: 30 },
  { key: '31_60', label: '٣١-٦٠ يوم', max: 60 },
  { key: '61_90', label: '٦١-٩٠ يوم', max: 90 },
  { key: 'over_90', label: 'أكتر من ٩٠', max: Infinity },
];

function daysBetween(fromIso, toIso = nowIso()) {
  return Math.floor((new Date(toIso).getTime() - new Date(fromIso).getTime()) / 86400000);
}

function bucketFor(days) {
  return BUCKETS.find((b) => days <= b.max).key;
}

// Payments are applied oldest invoice first. Anything else would let a fresh payment settle a
// new invoice while an old one ages, which flatters the ageing report and hides the debt that
// has been sitting longest.
function supplierDues(db, supplierId = null) {
  const suppliers = supplierId
    ? db.prepare('SELECT * FROM suppliers WHERE id = ?').all(Number(supplierId))
    : db.prepare('SELECT * FROM suppliers ORDER BY name').all();
  const result = [];
  for (const supplier of suppliers) {
    const invoices = db
      .prepare(
        `SELECT id, invoice_no, invoice_date, total_piasters AS net_piasters FROM purchase_invoices
          WHERE supplier_id = ? ORDER BY invoice_date ASC, id ASC`
      )
      .all(supplier.id);
    const paid = db
      .prepare('SELECT COALESCE(SUM(amount_piasters), 0) AS total FROM supplier_payments WHERE supplier_id = ?')
      .get(supplier.id).total;
    const credited = db
      .prepare('SELECT COALESCE(SUM(amount_piasters), 0) AS total FROM supplier_credit_notes WHERE supplier_id = ?')
      .get(supplier.id).total;

    let pool = paid + credited;
    const buckets = Object.fromEntries(BUCKETS.map((b) => [b.key, 0]));
    const open = [];
    for (const invoice of invoices) {
      const applied = Math.min(pool, invoice.net_piasters);
      pool -= applied;
      const outstanding = invoice.net_piasters - applied;
      if (outstanding <= 0) continue;
      const days = daysBetween(invoice.invoice_date);
      buckets[bucketFor(days)] += outstanding;
      open.push({ ...invoice, outstanding, days });
    }
    const totalPurchases = invoices.reduce((sum, i) => sum + i.net_piasters, 0);
    // Money paid beyond the invoices is a balance the pharmacy holds with the distributor, not a
    // negative debt: a due of -100.00 reads as a broken counter, the same way a negative budget
    // did. It gets its own figure, and it is the same money as `unapplied` below, which is what
    // the next invoice will settle.
    result.push({
      supplier,
      purchases: totalPurchases,
      paid,
      credited,
      due: Math.max(0, totalPurchases - paid - credited),
      prepaid: Math.max(0, paid + credited - totalPurchases),
      buckets,
      invoices: open,
      unapplied: pool,
    });
  }
  return result;
}

function recordSupplierPayment(db, { supplierId, amountPiasters, method = 'bank', note = null, userId = null, at = null }) {
  const amount = Number(amountPiasters);
  if (!Number.isInteger(amount) || amount <= 0) throw new Error('supplier_payment_invalid');
  return immediate(db, () => {
    const supplier = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(Number(supplierId));
    if (!supplier) throw new Error('supplier_not_found');
    // The existing table stores when the money moved (paid_at) and a free reference, so the
    // method and the note ride in the reference rather than in new columns.
    const reference = [method, note].filter(Boolean).join(' · ') || null;
    const info = db
      .prepare('INSERT INTO supplier_payments (supplier_id, amount_piasters, paid_at, reference) VALUES (?, ?, ?, ?)')
      .run(supplier.id, amount, at ?? nowIso(), reference);
    audit(db, { userId, action: 'supplier.payment', entity: 'supplier_payment', entityId: info.lastInsertRowid, after: { supplier: supplier.id, amount } });
    return { paymentId: Number(info.lastInsertRowid) };
  });
}

module.exports = { BUCKETS, supplierDues, recordSupplierPayment, daysBetween };
