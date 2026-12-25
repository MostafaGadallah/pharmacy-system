'use strict';

const { audit } = require('../db');

// Thermal paper, in millimetres. The print stylesheet sizes the page from this, so the
// width is a setting rather than a stylesheet edit. 58mm is the narrow roll: it gets a
// smaller type scale and tighter padding, because the same layout at 80mm proportions
// clips item names on 58mm paper.
// Each roll is its own layout, not the 80mm one scaled down: 58mm paper has a fixed
// character width, so it gets its own type scale and its own column widths. Small type on a
// narrow roll is unreadable at the counter, and squeezing the wider layout clips numbers.
const PAPER = {
  '58': { widthMm: 58, paddingMm: 2.5, basePx: 10.5, namePx: 13, gapMm: 1.2, cols: { name: 24, qty: 14, price: 24, disc: 17, total: 21 } },
  '80': { widthMm: 80, paddingMm: 3.5, basePx: 11, namePx: 15, gapMm: 1.8, cols: { name: 30, qty: 12, price: 22, disc: 15, total: 21 } },
};
const WIDTHS = Object.keys(PAPER);

const FIELDS = ['pharmacy_name', 'pharmacy_address', 'pharmacy_phone', 'pharmacy_tax_no', 'receipt_footer', 'receipt_paper_width', 'pharmacy_logo'];
const DEFAULTS = {
  pharmacy_name: 'صيدلية',
  pharmacy_address: '',
  pharmacy_phone: '',
  pharmacy_tax_no: '',
  receipt_footer: '',
  receipt_paper_width: '80',
  pharmacy_logo: '',
};

function readReceiptSettings(db) {
  const rows = db.prepare(`SELECT key, value FROM settings WHERE key IN (${FIELDS.map(() => '?').join(',')})`).all(...FIELDS);
  const values = { ...DEFAULTS };
  for (const row of rows) values[row.key] = row.value ?? '';
  const width = PAPER[values.receipt_paper_width] ? values.receipt_paper_width : '80';
  return { ...values, receipt_paper_width: width, paper: PAPER[width] };
}

// A logo arrives as a data URL from the settings page (the browser reads the file), so the
// upload needs no multipart parser and no file on disk. Only images are accepted, and the
// size cap keeps a phone photo from bloating every printed page.
function validateLogo(value) {
  const logo = String(value ?? '').trim();
  if (!logo) return '';
  if (!/^data:image\/(png|jpeg|jpg|webp|gif);base64,/.test(logo)) throw new Error('logo_must_be_an_image');
  if (logo.length > 400000) throw new Error('logo_too_large');
  return logo;
}

function saveReceiptSettings(db, { userId = null, input = {} }) {
  const width = String(input.receipt_paper_width ?? '80');
  if (!WIDTHS.includes(width)) throw new Error('paper_width_invalid');
  const name = String(input.pharmacy_name ?? '').trim();
  if (!name) throw new Error('pharmacy_name_required');
  const logo = validateLogo(input.pharmacy_logo);
  const values = {
    pharmacy_name: name,
    pharmacy_address: String(input.pharmacy_address ?? '').trim(),
    pharmacy_phone: String(input.pharmacy_phone ?? '').trim(),
    pharmacy_tax_no: String(input.pharmacy_tax_no ?? '').trim(),
    receipt_footer: String(input.receipt_footer ?? '').trim(),
    receipt_paper_width: width,
    pharmacy_logo: logo,
  };
  const upsert = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value');
  db.transaction(() => {
    for (const [key, value] of Object.entries(values)) upsert.run(key, value);
    audit(db, { userId, action: 'settings.receipt', entity: 'settings', entityId: 'receipt', after: { ...values, pharmacy_logo: logo ? 'set' : '' } });
  })();
  return readReceiptSettings(db);
}

module.exports = { PAPER, WIDTHS, FIELDS, readReceiptSettings, saveReceiptSettings, validateLogo };
