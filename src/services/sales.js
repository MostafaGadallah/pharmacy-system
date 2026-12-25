'use strict';

const { immediate, audit } = require('../db');
const credit = require('./credit');
const { allocateFefo, InsufficientStockError } = require('../domain/fefo');
const { effectiveDiscountBp, discountFor } = require('../domain/discounts');
const { postMovement } = require('./ledger');
const holds = require('./holds');

const SOURCES = new Set(['walk_in', 'phone', 'delivery']);
const DELIVERY_TRANSITIONS = {
  pending: new Set(['out_for_delivery', 'cancelled']),
  out_for_delivery: new Set(['delivered', 'cancelled']),
  delivered: new Set(),
  cancelled: new Set(),
};

const nowIso = () => new Date().toISOString();

function liveBatches(db, itemId) {
  // Sellable, not on hand: units held for a customer are not for sale to anyone else.
  return holds.availableBatches(db, itemId);
}

// What the till shows after a scan, before anything is added: the item, its price,
// and where the units would come from, batch by batch.
function resolveBarcode(db, code) {
  const item = db.prepare('SELECT * FROM items WHERE barcode = ?').get(String(code ?? '').trim());
  if (!item) return null;
  const batches = liveBatches(db, item.id);
  const onHand = batches.reduce((a, b) => a + b.qty_on_hand, 0);
  const held = batches.reduce((a, b) => a + b.held_qty, 0);
  return {
    item: { id: item.id, name: item.name_ar || item.name_en, nameEn: item.name_en, barcode: item.barcode, pricePiasters: item.default_price_piasters ?? 0 },
    batches,
    onHand,
    held,
    available: batches.reduce((a, b) => a + b.available_qty, 0),
  };
}

function quoteSale(db, { lines, customerId = null, role = 'pharmacist' }) {
  if (!Array.isArray(lines) || lines.length === 0) throw new Error('sale_lines_empty');
  const customer = customerId ? db.prepare('SELECT * FROM customers WHERE id = ?').get(customerId) : null;
  if (customerId && !customer) throw new Error('customer_not_found');
  const bp = effectiveDiscountBp({ customerBp: customer?.discount_bp ?? 0, role });

  const quoted = lines.map((line, index) => {
    const item = db.prepare('SELECT * FROM items WHERE id = ?').get(Number(line.itemId));
    if (!item) throw new Error(`line_${index + 1}_item_not_found`);
    const qty = Number(line.qty);
    if (!Number.isInteger(qty) || qty <= 0) throw new Error(`line_${index + 1}_qty_invalid`);
    const unitPrice = Number.isInteger(line.unitPricePiasters) ? line.unitPricePiasters : item.default_price_piasters ?? 0;
    const batches = liveBatches(db, item.id);
    const sellable = batches.filter((b) => b.available_qty > 0).map((b) => ({ ...b, qty_on_hand: b.available_qty }));
    const allocations = allocateFefo(sellable, qty);
    const cost = allocations.reduce((sum, a) => {
      const batch = batches.find((b) => b.id === a.batchId);
      return sum + a.qty * batch.unit_cost_piasters;
    }, 0);
    const gross = unitPrice * qty;
    const discount = discountFor(gross, bp);
    const net = gross - discount;
    return {
      itemId: item.id,
      name: item.name_ar || item.name_en,
      qty,
      unitPricePiasters: unitPrice,
      discountBp: bp,
      grossPiasters: gross,
      discountPiasters: discount,
      netPiasters: net,
      costPiasters: cost,
      marginPiasters: net - cost,
      allocations: allocations.map((a) => {
        const batch = batches.find((b) => b.id === a.batchId);
        return { batchId: a.batchId, qty: a.qty, unitCostPiasters: batch.unit_cost_piasters, expiryMonth: batch.expiry_month, batchNo: batch.batch_no };
      }),
    };
  });

  const totals = quoted.reduce(
    (acc, l) => ({
      subtotalPiasters: acc.subtotalPiasters + l.grossPiasters,
      discountPiasters: acc.discountPiasters + l.discountPiasters,
      totalPiasters: acc.totalPiasters + l.netPiasters,
      costPiasters: acc.costPiasters + l.costPiasters,
      marginPiasters: acc.marginPiasters + l.marginPiasters,
    }),
    { subtotalPiasters: 0, discountPiasters: 0, totalPiasters: 0, costPiasters: 0, marginPiasters: 0 }
  );

  return { lines: quoted, totals: { ...totals, discountBp: bp }, customer };
}

function recordSale(db, input) {
  const source = input.source ?? 'walk_in';
  if (!SOURCES.has(source)) throw new Error('source_invalid');
  const address = String(input.address ?? '').trim();
  if (source === 'delivery' && !address) throw new Error('delivery_address_required');
  const status = source === 'delivery' ? 'pending' : 'completed';
  const method = input.paymentMethod ?? 'cash';
  if (method === 'credit' && !input.customerId) throw new Error('credit_requires_customer');
  const at = nowIso();

  return immediate(db, () => {
    const quote = quoteSale(db, { lines: input.lines, customerId: input.customerId ?? null, role: input.role ?? 'pharmacist' });
    // Credit is the only method that leaves part of the sale owed. What the customer pays at
    // the counter is recorded as a payment row like any later one, so a partly paid sale and a
    // sale paid a week later read the same way.
    const total = quote.totals.totalPiasters;
    const paidNow = method === 'credit' ? Number(input.paidNowPiasters ?? 0) : total;
    if (!Number.isInteger(paidNow) || paidNow < 0 || paidNow > total) throw new Error('paid_now_invalid');
    const due = total - paidNow;
    const info = db
      .prepare(
        `INSERT INTO sales
           (occurred_at, user_id, shift_id, total_piasters, payment_method, customer_id, source, status, address_text,
            subtotal_piasters, discount_piasters, discount_bp, cost_piasters, margin_piasters,
            payment_status, paid_piasters, due_piasters)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        at,
        input.userId ?? null,
        input.shiftId ?? null,
        total,
        method,
        quote.customer?.id ?? null,
        source,
        status,
        address || null,
        quote.totals.subtotalPiasters,
        quote.totals.discountPiasters,
        quote.totals.discountBp,
        quote.totals.costPiasters,
        quote.totals.marginPiasters,
        credit.paymentStatusFor(total, paidNow, due),
        paidNow,
        due
      );
    const saleId = Number(info.lastInsertRowid);
    // Money taken at the counter is a payment row whenever a customer is attached, cash or
    // credit alike. Without it the customer's statement would show a cash sale as a debt that
    // was never settled, and the balance would be wrong for every customer who ever paid cash.
    if (quote.customer && paidNow > 0) {
      db.prepare(
        'INSERT INTO customer_payments (customer_id, sale_id, amount_piasters, method, occurred_at, user_id, shift_id, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(
        quote.customer.id,
        saleId,
        paidNow,
        method === 'credit' ? input.paidMethod ?? 'cash' : method,
        at,
        input.userId ?? null,
        input.shiftId ?? null,
        'دفعة مع البيع'
      );
    }

    for (const line of quote.lines) {
      const lineInfo = db
        .prepare(
          `INSERT INTO sale_lines
             (sale_id, item_id, qty, unit_price_piasters, discount_bp, discount_piasters, net_piasters, cost_piasters, margin_piasters)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(saleId, line.itemId, line.qty, line.unitPricePiasters, line.discountBp, line.discountPiasters, line.netPiasters, line.costPiasters, line.marginPiasters);
      const saleLineId = Number(lineInfo.lastInsertRowid);

      for (const allocation of line.allocations) {
        db.prepare('INSERT INTO batch_allocations (sale_line_id, batch_id, qty, unit_cost_piasters) VALUES (?, ?, ?, ?)')
          .run(saleLineId, allocation.batchId, allocation.qty, allocation.unitCostPiasters);
        postMovement(db, {
          item_id: line.itemId,
          batch_id: allocation.batchId,
          qty_delta: -allocation.qty,
          type: 'sale',
          ref_type: 'sale_line',
          ref_id: saleLineId,
          unit_cost_piasters: allocation.unitCostPiasters,
          occurred_at: at,
          user_id: input.userId ?? null,
          shift_id: input.shiftId ?? null,
        });
      }
    }

    audit(db, { userId: input.userId ?? null, action: 'sale.recorded', entity: 'sale', entityId: saleId, after: { source, status, total, method, due } });
    return { saleId, status, source, totals: quote.totals, lines: quote.lines, paidPiasters: paidNow, duePiasters: due };
  });
}

function recordReturn(db, input) {
  const at = nowIso();
  return immediate(db, () => {
    const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(Number(input.saleId));
    if (!sale) throw new Error('sale_not_found');
    if (!Array.isArray(input.items) || input.items.length === 0) throw new Error('return_items_empty');

    const returnInfo = db
      .prepare('INSERT INTO customer_returns (sale_id, occurred_at, user_id, shift_id, reason, refund_piasters) VALUES (?, ?, ?, ?, ?, 0)')
      .run(sale.id, at, input.userId ?? null, input.shiftId ?? null, input.reason ?? null);
    const returnId = Number(returnInfo.lastInsertRowid);

    let refundTotal = 0;
    for (const item of input.items) {
      const line = db.prepare('SELECT * FROM sale_lines WHERE id = ? AND sale_id = ?').get(Number(item.saleLineId), sale.id);
      if (!line) throw new Error('sale_line_not_found');
      const qty = Number(item.qty);
      if (!Number.isInteger(qty) || qty <= 0) throw new Error('return_qty_invalid');
      if (line.returned_qty + qty > line.qty) throw new Error('return_exceeds_sold');
      const restock = item.restock === false ? 0 : 1;

      const allocations = db.prepare('SELECT * FROM batch_allocations WHERE sale_line_id = ? ORDER BY id').all(line.id);
      let left = qty;
      for (const allocation of allocations) {
        if (left === 0) break;
        const room = allocation.qty - allocation.returned_qty;
        if (room <= 0) continue;
        const take = Math.min(room, left);
        db.prepare('UPDATE batch_allocations SET returned_qty = returned_qty + ? WHERE id = ?').run(take, allocation.id);
        if (restock) {
          postMovement(db, {
            item_id: line.item_id,
            batch_id: allocation.batch_id,
            qty_delta: take,
            type: 'customer_return',
            ref_type: 'customer_return_line',
            ref_id: returnId,
            unit_cost_piasters: allocation.unit_cost_piasters,
            occurred_at: at,
            user_id: input.userId ?? null,
            shift_id: input.shiftId ?? null,
          });
        }
        db.prepare(
          'INSERT INTO customer_return_lines (return_id, item_id, batch_id, qty, restock, sale_line_id, refund_piasters) VALUES (?, ?, ?, ?, ?, ?, 0)'
        ).run(returnId, line.item_id, allocation.batch_id, take, restock, line.id);
        left -= take;
      }
      if (left > 0) throw new Error('return_allocation_failed');

      const refund = Math.floor((line.net_piasters * qty) / line.qty);
      db.prepare('UPDATE customer_return_lines SET refund_piasters = ? WHERE return_id = ? AND sale_line_id = ?').run(refund, returnId, line.id);
      db.prepare('UPDATE sale_lines SET returned_qty = returned_qty + ? WHERE id = ?').run(qty, line.id);
      refundTotal += refund;
    }

    // A return on a sale that still owes money reduces the debt first: giving cash back on
    // money never received would be a refund of a loan the pharmacy did not make.
    if (sale.due_piasters > 0 && refundTotal > 0) {
      const applied = Math.min(refundTotal, sale.due_piasters);
      const due = sale.due_piasters - applied;
      db.prepare('UPDATE sales SET due_piasters = ?, payment_status = ? WHERE id = ?').run(
        due,
        credit.paymentStatusFor(sale.total_piasters, sale.paid_piasters, due),
        sale.id
      );
    }
    db.prepare('UPDATE customer_returns SET refund_piasters = ? WHERE id = ?').run(refundTotal, returnId);
    audit(db, { userId: input.userId ?? null, action: 'return.recorded', entity: 'customer_return', entityId: returnId, after: { sale_id: sale.id, refund: refundTotal } });
    return { returnId, refundPiasters: refundTotal };
  });
}

function cancelSale(db, saleId, userId) {
  return immediate(db, () => {
    const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(Number(saleId));
    if (!sale) throw new Error('sale_not_found');
    if (sale.status === 'cancelled') return { saleId: sale.id, status: 'cancelled' };
    if (!DELIVERY_TRANSITIONS[sale.status]?.has('cancelled')) throw new Error(`cannot_cancel_from_${sale.status}`);
    const lines = db.prepare('SELECT * FROM sale_lines WHERE sale_id = ?').all(sale.id);
    for (const line of lines) {
      const allocations = db.prepare('SELECT * FROM batch_allocations WHERE sale_line_id = ?').all(line.id);
      for (const allocation of allocations) {
        const back = allocation.qty - allocation.returned_qty;
        if (back <= 0) continue;
        postMovement(db, {
          item_id: line.item_id,
          batch_id: allocation.batch_id,
          qty_delta: back,
          type: 'customer_return',
          ref_type: 'sale_cancelled',
          ref_id: sale.id,
          unit_cost_piasters: allocation.unit_cost_piasters,
          user_id: userId ?? null,
        });
        db.prepare('UPDATE batch_allocations SET returned_qty = returned_qty + ? WHERE id = ?').run(back, allocation.id);
      }
    }
    db.prepare("UPDATE sales SET status = 'cancelled' WHERE id = ?").run(sale.id);
    audit(db, { userId: userId ?? null, action: 'sale.cancelled', entity: 'sale', entityId: sale.id });
    return { saleId: sale.id, status: 'cancelled' };
  });
}

function updateDeliveryStatus(db, saleId, next, userId) {
  return immediate(db, () => {
    const sale = db.prepare('SELECT * FROM sales WHERE id = ?').get(Number(saleId));
    if (!sale) throw new Error('sale_not_found');
    if (sale.source !== 'delivery') throw new Error('not_a_delivery');
    if (!DELIVERY_TRANSITIONS[sale.status]?.has(next)) throw new Error(`bad_transition_${sale.status}_${next}`);
    db.prepare('UPDATE sales SET status = ? WHERE id = ?').run(next, sale.id);
    audit(db, { userId: userId ?? null, action: 'sale.status', entity: 'sale', entityId: sale.id, after: { status: next } });
    return { saleId: sale.id, status: next };
  });
}

module.exports = { resolveBarcode, quoteSale, recordSale, recordReturn, cancelSale, updateDeliveryStatus, liveBatches, SOURCES };
