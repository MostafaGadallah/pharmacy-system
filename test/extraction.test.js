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
