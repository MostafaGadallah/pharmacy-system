'use strict';

const { immediate, audit } = require('../db');

const CLOCK_DAYS = 15;
const BUDGET_BP = 300; // 3% of the month's purchases per supplier, decree 715/2026
const STATUSES = new Set(['draft', 'sent', 'accepted', 'partly_accepted', 'rejected', 'credited', 'closed']);
const nowIso = () => new Date().toISOString();

function monthOf(dateIso) {
  return String(dateIso).slice(0, 7);
}

function endOfMonth(month) {
  const [y, m] = String(month).split('-').map(Number);
  return new Date(Date.UTC(y, m, 0, 23, 59, 59, 999));
}

function addDays(date, days) {
  return new Date(date.getTime() + days * 86400000);
}

// The request must reach the distributor within 15 days of the expiry date, so the deadline is
// the end of the expiry month plus 15 days. Derived, never typed: a date someone can mistype is
// a date that loses the claim.
function requestDueAt(expiryMonth) {
  return addDays(endOfMonth(expiryMonth), CLOCK_DAYS).toISOString();
}

function purchasesInMonth(db, supplierId, month) {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(l.net_piasters), 0) AS total
         FROM purchase_invoice_lines l JOIN purchase_invoices i ON i.id = l.invoice_id
        WHERE i.supplier_id = ? AND substr(i.invoice_date, 1, 7) = ?`
    )
    .get(Number(supplierId), String(month));
  return row?.total ?? 0;
}

// The 3% budget is a monthly pot per supplier. It is computed from the invoices and the claims
// of that month rather than stored, so it cannot drift from the paperwork it summarises.
function budget(db, supplierId, month) {
  const purchases = purchasesInMonth(db, supplierId, month);
  const cap = Math.floor((purchases * BUDGET_BP) / 10000);
  const used = db
    .prepare(
      `SELECT COALESCE(SUM(total_piasters), 0) AS total FROM supplier_claims
        WHERE supplier_id = ? AND substr(created_at, 1, 7) = ? AND status <> 'rejected'`
    )
    .get(Number(supplierId), String(month)).total;
  // A row over the cap is not a broken counter: it is an approved overrun. The overshoot and
  // the reasons travel with the budget so the screen can say so plainly.
  const overrides = db
    .prepare(
      `SELECT claim_no, budget_override_note FROM supplier_claims
        WHERE supplier_id = ? AND substr(created_at, 1, 7) = ? AND budget_override_note IS NOT NULL ORDER BY id`
    )
    .all(Number(supplierId), String(month));
  return { month, purchases, cap, used, remaining: cap - used, over: used > cap, overshoot: Math.max(0, used - cap), overrides };
}

function nextClaimNo(db, supplierId) {
  const year = new Date().getUTCFullYear();
  const prefix = `CLM-${year}-`;
  const row = db
    .prepare("SELECT claim_no FROM supplier_claims WHERE claim_no LIKE ? ORDER BY claim_no DESC LIMIT 1")
    .get(`${prefix}%`);
  const next = row ? Number(row.claim_no.slice(prefix.length)) + 1 : 1;
  return `${prefix}${String(next).padStart(4, '0')}`;
}

function createClaim(db, { supplierId, lines = [], userId = null, note = null, budgetOverrideNote = null, at = null }) {
  if (!Array.isArray(lines) || lines.length === 0) throw new Error('claim_lines_empty');
  const createdAt = at ?? nowIso();
  return immediate(db, () => {
    const supplier = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(Number(supplierId));
    if (!supplier) throw new Error('supplier_not_found');

    let total = 0;
    let requestDue = null;
    const prepared = lines.map((line) => {
      const batch = db
        .prepare(
          `SELECT b.*, i.name_ar, i.name_en, b.supplier_id AS invoice_supplier
             FROM batches b JOIN items i ON i.id = b.item_id
            WHERE b.id = ?`
        )
        .get(Number(line.batchId));
      if (!batch) throw new Error('batch_not_found');
      if (batch.invoice_supplier !== supplier.id) throw new Error('batch_not_from_supplier');
      const qty = Number(line.qty);
      if (!Number.isInteger(qty) || qty <= 0) throw new Error('claim_qty_invalid');
      if (qty > batch.qty_on_hand) throw new Error('claim_qty_exceeds_stock');
      const due = requestDueAt(batch.expiry_month);
      if (!requestDue || due < requestDue) requestDue = due;
      const amount = qty * batch.unit_cost_piasters;
      total += amount;
      return { batch, qty, amount };
    });

    // The budget is checked against the month the claim is made in, and an override needs a
    // reason on the claim: the cap is a legal limit, not a suggestion, but a rejected claim is
    // worse than an over-budget one when the alternative is losing the stock entirely.
    const month = monthOf(createdAt);
    const pot = budget(db, supplier.id, month);
    if (total > pot.remaining && !String(budgetOverrideNote ?? '').trim()) throw new Error('claim_exceeds_budget');

    const info = db
      .prepare(
        `INSERT INTO supplier_claims (supplier_id, claim_no, created_at, user_id, status, request_due_at, total_piasters, budget_override_note, note)
         VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?)`
      )
      .run(supplier.id, nextClaimNo(db, supplier.id), createdAt, userId, requestDue, total, budgetOverrideNote ? String(budgetOverrideNote).trim() : null, note);
    const claimId = Number(info.lastInsertRowid);
    const insertLine = db.prepare(
      'INSERT INTO supplier_claim_lines (claim_id, batch_id, item_id, qty, unit_cost_piasters, amount_piasters) VALUES (?, ?, ?, ?, ?, ?)'
    );
    for (const line of prepared) insertLine.run(claimId, line.batch.id, line.batch.item_id, line.qty, line.batch.unit_cost_piasters, line.amount);
    audit(db, { userId, action: 'claim.created', entity: 'supplier_claim', entityId: claimId, after: { supplier: supplier.id, total } });
    return getClaim(db, claimId);
  });
}

function getClaim(db, claimId) {
  const claim = db
    .prepare(
      `SELECT c.*, s.name AS supplier_name FROM supplier_claims c JOIN suppliers s ON s.id = c.supplier_id WHERE c.id = ?`
    )
    .get(Number(claimId));
  if (!claim) throw new Error('claim_not_found');
  const lines = db
    .prepare(
      `SELECT l.*, i.name_ar, i.name_en, b.batch_no, b.expiry_month FROM supplier_claim_lines l
         JOIN items i ON i.id = l.item_id JOIN batches b ON b.id = l.batch_id WHERE l.claim_id = ? ORDER BY l.id`
    )
    .all(claim.id);
  const credited = db
    .prepare('SELECT COALESCE(SUM(amount_piasters), 0) AS total FROM supplier_credit_notes WHERE claim_id = ?')
    .get(claim.id).total;
  const rejectedValue = lines.reduce((sum, l) => sum + l.rejected_qty * l.unit_cost_piasters, 0);
  const daysLate = (iso) => (iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 86400000) : 0);
  return {
    ...claim,
    lines,
    credited,
    rejectedValue,
    outstanding: claim.total_piasters - rejectedValue - credited,
    // A late request is what gets a claim refused at the counter, so the number of days is
    // computed here and shown loudly rather than left for someone to work out from two dates.
    request_days_late: claim.sent_at ? Math.max(0, daysLate(claim.request_due_at)) : Math.max(0, daysLate(claim.request_due_at)),
    collection_days_late: claim.collection_due_at && !claim.collected_at ? Math.max(0, daysLate(claim.collection_due_at)) : 0,
  };
}

// Sending starts the second clock: the distributor has 15 days from the request to collect.
function sendClaim(db, { claimId, userId = null, at = null }) {
  return immediate(db, () => {
    const claim = db.prepare('SELECT * FROM supplier_claims WHERE id = ?').get(Number(claimId));
    if (!claim) throw new Error('claim_not_found');
    if (claim.status !== 'draft') throw new Error('claim_not_draft');
    const sentAt = at ?? nowIso();
    db.prepare("UPDATE supplier_claims SET status = 'sent', sent_at = ?, collection_due_at = ? WHERE id = ?").run(
      sentAt,
      addDays(new Date(sentAt), CLOCK_DAYS).toISOString(),
      claim.id
    );
    audit(db, { userId, action: 'claim.sent', entity: 'supplier_claim', entityId: claim.id });
    return getClaim(db, claim.id);
  });
}

// A rejection moves no stock. The units never left the shelf: the distributor refused them, so
// they are exactly where they were, expired and unsellable. Posting a movement here would add
// units that already exist, and the register would then disagree with the shelf. The ledger moves
// only when the boxes physically move, which is a separate action this screen does not perform.
function rejectLine(db, { lineId, qty, reason = null, userId = null, at = null }) {
  return immediate(db, () => {
    const line = db
      .prepare('SELECT l.*, c.supplier_id, c.status FROM supplier_claim_lines l JOIN supplier_claims c ON c.id = l.claim_id WHERE l.id = ?')
      .get(Number(lineId));
    if (!line) throw new Error('claim_line_not_found');
    const rejected = Number(qty);
    if (!Number.isInteger(rejected) || rejected <= 0) throw new Error('reject_qty_invalid');
    if (line.rejected_qty + rejected > line.qty) throw new Error('reject_exceeds_line');
    // The reason is the thing the distributor argues about, so a rejection without one is not a
    // record: it is a number with no answer behind it.
    if (!String(reason ?? '').trim()) throw new Error('reject_reason_required');
    db.prepare('UPDATE supplier_claim_lines SET rejected_qty = rejected_qty + ?, reject_reason = COALESCE(?, reject_reason) WHERE id = ?').run(
      rejected,
      reason,
      line.id
    );
    // One decision, taken once from the lines: nothing rejected leaves the claim as it was,
    // every unit rejected makes it rejected, anything in between is partly accepted.
    const totals = db
      .prepare('SELECT COALESCE(SUM(qty), 0) AS qty, COALESCE(SUM(rejected_qty), 0) AS rejected FROM supplier_claim_lines WHERE claim_id = ?')
      .get(line.claim_id);
    const claimStatus = db.prepare('SELECT status FROM supplier_claims WHERE id = ?').get(line.claim_id).status;
    const status =
      totals.rejected === 0 ? claimStatus : totals.rejected >= totals.qty ? 'rejected' : 'partly_accepted';
    db.prepare('UPDATE supplier_claims SET status = ? WHERE id = ?').run(status, line.claim_id);
    audit(db, { userId, action: 'claim.line_rejected', entity: 'supplier_claim_line', entityId: line.id, after: { qty: rejected, reason } });
    return getClaim(db, line.claim_id);
  });
}

function addCreditNote(db, { claimId, noteNo = null, amountPiasters, userId = null, at = null }) {
  const amount = Number(amountPiasters);
  if (!Number.isInteger(amount) || amount <= 0) throw new Error('credit_note_amount_invalid');
  return immediate(db, () => {
    const claim = getClaim(db, claimId);
    if (amount > claim.outstanding) throw new Error('credit_note_exceeds_outstanding');
    db.prepare('INSERT INTO supplier_credit_notes (supplier_id, claim_id, note_no, amount_piasters, occurred_at, user_id) VALUES (?, ?, ?, ?, ?, ?)').run(
      claim.supplier_id,
      claim.id,
      noteNo,
      amount,
      at ?? nowIso(),
      userId
    );
    const updated = getClaim(db, claim.id);
    const status = updated.outstanding <= 0 ? 'closed' : 'credited';
    db.prepare('UPDATE supplier_claims SET status = ? WHERE id = ?').run(status, claim.id);
    audit(db, { userId, action: 'claim.credit_note', entity: 'supplier_claim', entityId: claim.id, after: { amount } });
    return getClaim(db, claim.id);
  });
}

function listClaims(db) {
  return db
    .prepare(
      `SELECT c.*, s.name AS supplier_name,
              (SELECT COALESCE(SUM(n.amount_piasters), 0) FROM supplier_credit_notes n WHERE n.claim_id = c.id) AS credited
         FROM supplier_claims c JOIN suppliers s ON s.id = c.supplier_id ORDER BY c.id DESC`
    )
    .all();
}

// Everything a claim is made of, for the inspection pack: the lines with their batches, the
// credit notes that settled them, and the dates the decree cares about. Read-only and whole,
// because an inspector asks for the claim and the paper behind it, not for a summary.
function claimsForExport(db) {
  const claims = db
    .prepare(
      `SELECT c.*, s.name AS supplier_name FROM supplier_claims c JOIN suppliers s ON s.id = c.supplier_id
        ORDER BY c.id`
    )
    .all();
  return claims.map((claim) => ({
    ...claim,
    lines: db
      .prepare(
        `SELECT l.*, i.name_ar, i.name_en, b.batch_no, b.expiry_month
           FROM supplier_claim_lines l JOIN items i ON i.id = l.item_id JOIN batches b ON b.id = l.batch_id
          WHERE l.claim_id = ? ORDER BY l.id`
      )
      .all(claim.id),
    creditNotes: db
      .prepare('SELECT * FROM supplier_credit_notes WHERE claim_id = ? ORDER BY id')
      .all(claim.id),
  }));
}

module.exports = { claimsForExport, CLOCK_DAYS, BUDGET_BP, STATUSES, requestDueAt, purchasesInMonth, budget, createClaim, getClaim, sendClaim, rejectLine, addCreditNote, listClaims, nextClaimNo };
