'use strict';

const crypto = require('node:crypto');
const { immediate, audit } = require('../db');
const { computeInvoice } = require('../domain/costing');
const { capFor } = require('../domain/claims');
const { postMovement } = require('./ledger');

const nowIso = () => new Date().toISOString();

function resolveItem(db, supplierId, line, at) {
  if (line.supplierCode) {
    const mapped = db
      .prepare('SELECT item_id FROM supplier_item_codes WHERE supplier_id = ? AND supplier_code = ?')
      .get(supplierId, String(line.supplierCode));
    if (mapped) return mapped.item_id;
  }
  if (line.itemId) return line.itemId;

  const name = line.nameEn || line.nameAr;
  if (!name) throw new Error('line_missing_name');

  let itemId = null;
  const byName = db.prepare('SELECT id FROM items WHERE lower(name_en) = lower(?)').get(name);
  if (byName) itemId = byName.id;
  if (!itemId && line.barcode) {
    const byBarcode = db.prepare('SELECT id FROM items WHERE barcode = ?').get(line.barcode);
    if (byBarcode) itemId = byBarcode.id;
  }
  if (!itemId) {
    const info = db
      .prepare('INSERT INTO items (name_ar, name_en, barcode, created_at) VALUES (?, ?, ?, ?)')
      .run(line.nameAr ?? null, name, line.barcode ?? null, at);
    itemId = Number(info.lastInsertRowid);
  }
  if (line.supplierCode) {
    db.prepare('INSERT OR IGNORE INTO supplier_item_codes (supplier_id, supplier_code, item_id) VALUES (?, ?, ?)')
      .run(supplierId, String(line.supplierCode), itemId);
  }
  return itemId;
}

function bumpBudget(db, supplierId, month, totalPiasters, at) {
  const row = db
    .prepare('SELECT purchases_piasters FROM monthly_budgets WHERE supplier_id = ? AND month = ?')
    .get(supplierId, month);
  const purchases = (row?.purchases_piasters ?? 0) + totalPiasters;
  db.prepare(
    `INSERT INTO monthly_budgets (supplier_id, month, purchases_piasters, cap_piasters, used_piasters, recomputed_at)
     VALUES (?, ?, ?, ?, 0, ?)
     ON CONFLICT (supplier_id, month) DO UPDATE SET
       purchases_piasters = excluded.purchases_piasters,
       cap_piasters = excluded.cap_piasters,
       recomputed_at = excluded.recomputed_at`
  ).run(supplierId, month, purchases, capFor(purchases), at);
}

// Post one purchase invoice: lines, batches, receipt movements, budget.
// Idempotent twice over: by the caller's key, and by (supplier, invoice number).
function ingestInvoice(db, input) {
  const at = nowIso();
  const supplierKey = input.supplierId ?? input.supplierCode ?? input.supplier;
  const key = input.idempotencyKey || `invoice:${supplierKey}:${input.invoiceNo}`;

  const replay = db.prepare('SELECT response_json FROM idempotency_keys WHERE key = ?').get(key);
  if (replay) {
    // A replayed request created nothing, whatever the first answer said.
    return { ...JSON.parse(replay.response_json), duplicate: true, replayed: true };
  }

  const requestHash = crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');

  const run = immediate(db, () => {
    const supplier = input.supplierId
      ? db.prepare('SELECT * FROM suppliers WHERE id = ?').get(input.supplierId)
      : db.prepare('SELECT * FROM suppliers WHERE code = ? OR name = ?').get(String(input.supplierCode ?? input.supplier), String(input.supplierCode ?? input.supplier));
    if (!supplier) throw new Error('supplier_not_found');
    if (!input.invoiceNo) throw new Error('invoice_no_missing');
    if (!input.invoiceDate) throw new Error('invoice_date_missing');
    if (!Array.isArray(input.lines) || input.lines.length === 0) throw new Error('invoice_lines_empty');

    const storeKey = (response) => {
      db.prepare(
        'INSERT INTO idempotency_keys (key, endpoint, request_hash, response_json, created_at) VALUES (?, ?, ?, ?, ?)'
      ).run(key, 'ingestInvoice', requestHash, JSON.stringify(response), at);
      return response;
    };

    const existing = db
      .prepare('SELECT id, total_piasters FROM purchase_invoices WHERE supplier_id = ? AND invoice_no = ?')
      .get(supplier.id, String(input.invoiceNo));
    if (existing) {
      return storeKey({
        invoiceId: existing.id,
        totalPiasters: existing.total_piasters,
        lineCount: 0,
        batchCount: 0,
        duplicate: true,
      });
    }

    const computed = computeInvoice(
      input.lines.map((line) => ({
        qty: line.qty,
        bonusQty: line.bonusQty ?? 0,
        unitPricePiasters: line.unitPricePiasters,
        lineDiscountPiasters: line.lineDiscountPiasters ?? 0,
      })),
      input.headerDiscountPiasters ?? 0
    );

    const invoiceInfo = db
      .prepare(
        `INSERT INTO purchase_invoices
           (supplier_id, invoice_no, invoice_date, subtotal_piasters, discount_piasters, total_piasters, source, created_by, created_at, idempotency_key)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        supplier.id,
        String(input.invoiceNo),
        input.invoiceDate,
        computed.subtotalPiasters,
        computed.discountPiasters,
        computed.totalPiasters,
        input.source ?? 'manual',
        input.userId ?? null,
        at,
        key
      );
    const invoiceId = Number(invoiceInfo.lastInsertRowid);

    let batchCount = 0;
    input.lines.forEach((line, index) => {
      const calc = computed.lines[index];
      const itemId = resolveItem(db, supplier.id, line, at);
      if (!line.batchNo) throw new Error(`line_${index + 1}_batch_missing`);
      if (!/^\d{4}-\d{2}$/.test(String(line.expiryMonth ?? ''))) throw new Error(`line_${index + 1}_expiry_invalid`);

      const lineInfo = db
        .prepare(
          `INSERT INTO purchase_invoice_lines
             (invoice_id, line_no, item_id, raw_supplier_code, raw_name, qty, bonus_qty, unit_price_piasters,
              line_discount_piasters, gross_piasters, header_discount_piasters, net_piasters, units,
              unit_cost_piasters, cost_remainder_piasters, batch_no, expiry_month)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          invoiceId,
          index + 1,
          itemId,
          line.supplierCode ? String(line.supplierCode) : null,
          line.nameEn ?? line.nameAr ?? null,
          line.qty,
          line.bonusQty ?? 0,
          line.unitPricePiasters,
          line.lineDiscountPiasters ?? 0,
          calc.grossPiasters,
          calc.headerDiscountPiasters,
          calc.netPiasters,
          calc.units,
          calc.unitCostPiasters,
          calc.costRemainderPiasters,
          String(line.batchNo),
          String(line.expiryMonth)
        );
      const lineId = Number(lineInfo.lastInsertRowid);

      const batchInfo = db
        .prepare(
          `INSERT INTO batches
             (item_id, supplier_id, purchase_invoice_line_id, batch_no, expiry_month, qty_received, qty_on_hand,
              unit_cost_piasters, cost_remainder_piasters, received_at, status)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'in_stock')`
        )
        .run(
          itemId,
          supplier.id,
          lineId,
          String(line.batchNo),
          String(line.expiryMonth),
          calc.units,
          calc.unitCostPiasters,
          calc.costRemainderPiasters,
          at
        );
      const batchId = Number(batchInfo.lastInsertRowid);
      batchCount += 1;

      postMovement(db, {
        item_id: itemId,
        batch_id: batchId,
        qty_delta: calc.units,
        type: 'purchase_receipt',
        ref_type: 'purchase_invoice_line',
        ref_id: lineId,
        unit_cost_piasters: calc.unitCostPiasters,
        occurred_at: at,
        user_id: input.userId ?? null,
        idempotency_key: `${key}:line:${index + 1}`,
      });
    });

    bumpBudget(db, supplier.id, String(input.invoiceDate).slice(0, 7), computed.totalPiasters, at);
    audit(db, {
      userId: input.userId ?? null,
      action: 'invoice.ingested',
      entity: 'purchase_invoice',
      entityId: invoiceId,
      after: { supplier_id: supplier.id, invoice_no: input.invoiceNo, total: computed.totalPiasters, lines: input.lines.length },
    });

    return storeKey({
      invoiceId,
      totalPiasters: computed.totalPiasters,
      lineCount: input.lines.length,
      batchCount,
      duplicate: false,
    });
  });

  return { ...run, replayed: run.replayed ?? false };
}

module.exports = { ingestInvoice };
