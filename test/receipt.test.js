'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ejs = require('ejs');
const path = require('node:path');
const receipt = require('../src/services/receipt');
const { makeDb } = require('./helpers');

const VIEW = path.join(__dirname, '..', 'views', 'receipt.ejs');

function render(db, { autoPrint = false } = {}) {
  const settings = receipt.readReceiptSettings(db);
  const sale = {
    id: 12,
    occurred_at: '2026-12-25T04:30:00.000Z',
    subtotal_piasters: 5000,
    discount_piasters: 500,
    discount_bp: 1000,
    total_piasters: 4500,
    payment_method: 'cash',
    source: 'walk_in',
    customer_name: 'منى',
    address_text: null,
  };
  const lines = [
    { name_ar: 'أوجمنتين ١ جم ١٤ قرص', name_en: 'AUGMENTIN', batch_no: 'LOT-2026', expiry_month: '2027-03', qty: 2, unit_price_piasters: 2500, net_piasters: 4500 },
  ];
  return ejs.renderFile(VIEW, { sale, lines, settings, paper: settings.paper, money: (p) => `${(p / 100).toFixed(2)}`, dt: (s) => s, autoPrint });
}

test('receipt check: the page is sized in millimetres for the paper width in Settings', async () => {
  const db = makeDb();
  receipt.saveReceiptSettings(db, { input: { pharmacy_name: 'صيدلية النور', receipt_paper_width: '80' } });
  const html80 = await render(db);
  assert.match(html80, /@page \{ size: 80mm 297mm; margin: 0; \}/, 'the fallback page is the roll width');
  assert.match(html80, /width: 80mm/);
  assert.ok(!html80.includes('58mm'), 'the 80mm page carries no 58mm rule');

  receipt.saveReceiptSettings(db, { input: { pharmacy_name: 'صيدلية النور', receipt_paper_width: '58' } });
  const html58 = await render(db);
  assert.match(html58, /@page \{ size: 58mm 297mm; margin: 0; \}/);
  assert.ok(!html58.includes('80mm'), 'and the 58mm page carries no 80mm rule');
  assert.match(html58, /width: 58mm/);
  assert.notEqual(html80, html58, 'the narrow roll gets its own type scale, not the 80mm one squeezed');
});

test('receipt check: every field comes from Settings, and a logo comes from an upload', async () => {
  const db = makeDb();
  const logo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  receipt.saveReceiptSettings(db, {
    input: {
      pharmacy_name: 'صيدلية النور',
      pharmacy_address: '٧ شارع الهرم، الجيزة',
      pharmacy_phone: '0100 000 0000',
      pharmacy_tax_no: '123-456-789',
      receipt_footer: 'الاستبدال خلال ٣ أيام بفاتورة',
      receipt_paper_width: '80',
      pharmacy_logo: logo,
    },
  });
  const html = await render(db);
  for (const value of ['صيدلية النور', '٧ شارع الهرم، الجيزة', '0100 000 0000', '123-456-789', 'الاستبدال خلال ٣ أيام بفاتورة']) {
    assert.ok(html.includes(value), `${value} is printed from Settings`);
  }
  assert.ok(html.includes(logo), 'the logo is the uploaded image, not a path in the project');
  assert.ok(!html.includes('/public/'), 'nothing on the receipt points at a project asset');
});

test('receipt check: a settings save refuses an unknown paper width and a non-image logo', () => {
  const db = makeDb();
  assert.throws(() => receipt.saveReceiptSettings(db, { input: { pharmacy_name: 'صيدلية', receipt_paper_width: '76' } }), /paper_width_invalid/);
  assert.throws(() => receipt.saveReceiptSettings(db, { input: { pharmacy_name: '', receipt_paper_width: '80' } }), /pharmacy_name_required/);
  assert.throws(() => receipt.saveReceiptSettings(db, { input: { pharmacy_name: 'صيدلية', pharmacy_logo: 'https://example.com/logo.png' } }), /logo_must_be_an_image/);
  const saved = receipt.saveReceiptSettings(db, { input: { pharmacy_name: 'صيدلية', receipt_paper_width: '58' } });
  assert.equal(saved.receipt_paper_width, '58');
  assert.equal(receipt.readReceiptSettings(db).paper.widthMm, 58);
});

test('receipt check: printing is the browser dialog, so ?print=1 opens it and no printer is required', async () => {
  const db = makeDb();
  const plain = await render(db, { autoPrint: false });
  assert.ok(!plain.includes('window.print();\n'), 'the plain page waits for the button');
  assert.match(plain, /onclick="window\.print\(\)"/);
  const auto = await render(db, { autoPrint: true });
  assert.match(auto, /window\.addEventListener\('load', function\(\)\{ window\.print\(\); \}\)/);
});
