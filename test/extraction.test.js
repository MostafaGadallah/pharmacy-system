'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const extraction = require('../src/services/extraction');
const matching = require('../src/services/matching');
const { makeDb, stockItem } = require('./helpers');

const EIGHT = 'A-101\tAUGMENTIN 1G 14 TAB\t10\t0\t133.20\t0\tLOT-0919\t2026-09';
const SEVEN = 'A-102\tVENTOLIN INHALER\t6\t0\t56.00\tLOT-0720\t2027-11';

test('extraction check: a well-shaped row is read at high confidence and needs no review flag', () => {
  const result = extraction.extract({ text: EIGHT });
  assert.equal(result.provider, 'paste');
  assert.equal(result.lines.length, 1);
  const line = result.lines[0];
  assert.equal(line.code, 'A-101');
  assert.equal(line.name, 'AUGMENTIN 1G 14 TAB');
  assert.equal(line.qty, 10);
  assert.equal(line.pricePiasters, 13320);
  assert.equal(line.discountPiasters, 0);
  assert.equal(line.batch, 'LOT-0919');
  assert.equal(line.expiry, '2026-09');
  assert.equal(line.confidence, 0.95);
  assert.deepEqual(line.missing, []);
  assert.equal(line.needsReview, false);
  assert.equal(result.needsReview, 0);
});

test('extraction check: a missing line discount is read but says so', () => {
  const result = extraction.extract({ text: SEVEN });
  const line = result.lines[0];
  assert.equal(line.qty, 6);
  assert.equal(line.pricePiasters, 5600);
  assert.deepEqual(line.missing, ['discount']);
  assert.equal(line.confidence, 0.85);
});

test('extraction check: an unrecognised row is read loosely and flagged for a human', () => {
  const result = extraction.extract({ text: 'صنف غريب 12 علبة بسعر 40 جنيه' });
  const line = result.lines[0];
  assert.equal(line.needsReview, true, 'a loose read is never trusted');
  assert.ok(line.confidence <= 0.3);
  assert.ok(line.missing.includes('expiry'));
  assert.equal(result.needsReview, 1);
});

test('extraction check: a row with no quantity or price cannot pass as a line', () => {
  const result = extraction.extract({ text: 'A-999\tSOMETHING\t\t\t\t\t\t2027-01' });
  const line = result.lines[0];
  assert.equal(line.qty, null);
  assert.equal(line.pricePiasters, null);
  assert.ok(line.missing.includes('qty'));
  assert.ok(line.missing.includes('price'));
  assert.equal(line.needsReview, true);
});

test('extraction check: header rows are skipped and named, not read as lines', () => {
  const result = extraction.extract({ text: `Invoice 88\n${EIGHT}\n` });
  assert.equal(result.lines.length, 1);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /header row skipped/);
});

test('extraction check: an unknown provider is refused rather than guessed at', () => {
  assert.throws(() => extraction.extract({ provider: 'openai', text: EIGHT }), /provider_unknown/);
  assert.deepEqual(extraction.providers(), ['paste'], 'no model provider is registered or called');
});

test('matching check: a line matches by supplier code first, and the match says how', () => {
  const db = makeDb();
  const { item } = stockItem(db, { barcode: '6221000000041', pricePiasters: 5000 });
  const supplier = db.prepare("SELECT * FROM suppliers WHERE code = 'NILE'").get();
  db.prepare('INSERT INTO supplier_item_codes (supplier_id, supplier_code, item_id) VALUES (?, ?, ?)')
    .run(supplier.id, 'A-101', item.id);
  const [line] = extraction.extract({ text: EIGHT }).lines;
  const match = matching.matchLine(db, supplier.id, line);
  assert.equal(match.item.id, item.id);
  assert.equal(match.by, 'supplier_code');
});

test('matching check: an unknown code is suggested, never created', () => {
  const db = makeDb();
  stockItem(db, { barcode: '6221000000041', pricePiasters: 5000 });
  const supplier = db.prepare("SELECT * FROM suppliers WHERE code = 'NILE'").get();
  const before = db.prepare('SELECT COUNT(*) AS n FROM items').get().n;
  const [line] = extraction.extract({ text: 'A-777\tBRAND NEW THING 20MG\t4\t0\t10.00\t0\tLOT-1\t2027-03' }).lines;
  const match = matching.matchLine(db, supplier.id, line);
  assert.equal(match.item, null, 'nothing is chosen for him');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM items').get().n, before, 'and nothing is created');
});

test('matching check: an exact name is evidence, not a decision', () => {
  const db = makeDb();
  const { item } = stockItem(db, { barcode: '6221000000041', pricePiasters: 5000 });
  const supplier = db.prepare("SELECT * FROM suppliers WHERE code = 'NILE'").get();
  const name = db.prepare('SELECT name_en FROM items WHERE id = ?').get(item.id).name_en;
  const [line] = extraction.extract({ text: `A-555\t${name}\t3\t0\t20.00\t0\tLOT-9\t2027-04` }).lines;
  const match = matching.matchLine(db, supplier.id, line);
  assert.equal(match.item.id, item.id);
  assert.equal(match.by, 'name', 'the screen shows that it matched on the name alone');
});

test('extraction check: an invoice read from text costs the same as the same invoice typed by hand', () => {
  const { ingestInvoice } = require('../src/services/invoices');
  const db = makeDb();
  const supplier = db.prepare("SELECT * FROM suppliers WHERE code = 'NILE'").get();
  const text = [
    'A-101\tAUGMENTIN 1G 14 TAB\t10\t2\t133.20\t13.20\tLOT-0919\t2027-09',
    'A-102\tVENTOLIN INHALER\t6\t0\t56.00\t0\tLOT-0720\t2027-11',
  ].join('\n');
  const parsed = extraction.extract({ text, supplierId: supplier.id }).lines;

  // The route turns a reviewed line into an ingest line exactly this way.
  const fromText = parsed.map((line) => ({
    supplierCode: line.code,
    nameEn: line.name,
    qty: line.qty,
    bonusQty: line.bonus,
    unitPricePiasters: line.pricePiasters,
    lineDiscountPiasters: line.discountPiasters,
    batchNo: line.batch,
    expiryMonth: line.expiry,
  }));
  const a = ingestInvoice(db, { supplierId: supplier.id, invoiceNo: 'EX-1', invoiceDate: '2026-12-20', headerDiscountPiasters: 1000, lines: fromText, source: 'manual', userId: 1 });

  // The same invoice, typed the way the manual screen types it.
  const b = ingestInvoice(db, {
    supplierId: supplier.id,
    invoiceNo: 'EX-2',
    invoiceDate: '2026-12-20',
    headerDiscountPiasters: 1000,
    lines: [
      { supplierCode: 'A-101', nameEn: 'AUGMENTIN 1G 14 TAB', qty: 10, bonusQty: 2, unitPricePiasters: 13320, lineDiscountPiasters: 1320, batchNo: 'LOT-0919', expiryMonth: '2027-09' },
      { supplierCode: 'A-102', nameEn: 'VENTOLIN INHALER', qty: 6, bonusQty: 0, unitPricePiasters: 5600, lineDiscountPiasters: 0, batchNo: 'LOT-0720', expiryMonth: '2027-11' },
    ],
    source: 'manual',
    userId: 1,
  });

  const invoice = (id) => db.prepare('SELECT subtotal_piasters, discount_piasters, total_piasters FROM purchase_invoices WHERE id = ?').get(id);
  assert.deepEqual(invoice(a.invoiceId), invoice(b.invoiceId), 'the two invoices total the same');
  const lines = (id) => db.prepare('SELECT qty, bonus_qty, unit_price_piasters, line_discount_piasters, net_piasters, unit_cost_piasters FROM purchase_invoice_lines WHERE invoice_id = ? ORDER BY line_no').all(id);
  assert.deepEqual(lines(a.invoiceId), lines(b.invoiceId), 'line for line, including the bonus units and the cost per unit');
});
