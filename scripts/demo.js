'use strict';

// A demo database with a pharmacy's worth of life in it, so the system can be looked at without
// entering a day of data by hand. Everything here goes through the same services the screens use:
// nothing is written straight into a table that a real transaction would not write.
//
//   npm run demo            builds data/demo.db and prints how to open it
//   DB_FILE=data/demo.db npm start
//
// It is a demo, not a seed: running it again rebuilds the file from scratch.

const fs = require('node:fs');
const path = require('node:path');
const { open } = require('../src/db');
const { migrate } = require('../src/migrate');
const { seed } = require('../src/seed');
const { ingestInvoice } = require('../src/services/invoices');
const { recordSale, recordReturn } = require('../src/services/sales');
const claims = require('../src/services/claims');
const dues = require('../src/services/dues');
const counts = require('../src/services/counts');
const holds = require('../src/services/holds');
const reorder = require('../src/services/reorder');
const credit = require('../src/services/credit');

const FILE = process.env.DEMO_FILE || path.join(__dirname, '..', 'data', 'demo.db');
const day = (offset) => new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10);

function build(file = FILE) {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(file + suffix, { force: true });
  const db = open(file);
  migrate(db);
  seed(db);

  const supplier = (code) => db.prepare('SELECT * FROM suppliers WHERE code = ?').get(code);
  const nile = supplier('NILE');
  const united = supplier('UNITED');

  // Two distributors' invoices: one from months ago carrying stock that has since expired, one
  // from this month carrying what is on the shelf today.
  ingestInvoice(db, {
    supplierId: nile.id,
    invoiceNo: 'NILE-1188',
    invoiceDate: day(150),
    headerDiscountPiasters: 2500,
    lines: [
      { supplierCode: 'N-1001', nameEn: 'AUGMENTIN 1G 14 TABLETS', nameAr: 'أوجمنتين ١ جم ١٤ قرص', barcode: '6221000000017', qty: 30, bonusQty: 2, unitPricePiasters: 10500, lineDiscountPiasters: 0, batchNo: 'LOT-0919', expiryMonth: '2026-09' },
      { supplierCode: 'N-1002', nameEn: 'VENTOLIN INHALER 100MCG', nameAr: 'فنتولين بخاخ ١٠٠ ميكروجرام', barcode: '6221000000055', qty: 24, bonusQty: 0, unitPricePiasters: 4200, lineDiscountPiasters: 0, batchNo: 'LOT-0720', expiryMonth: '2027-11' },
      { supplierCode: 'N-1003', nameEn: 'CONGESTAL 20 CAPSULES', nameAr: 'كونجستال ٢٠ كبسولة', barcode: '6221000000062', qty: 40, bonusQty: 4, unitPricePiasters: 1500, lineDiscountPiasters: 0, batchNo: 'LOT-1140', expiryMonth: '2028-02' },
      { supplierCode: 'N-1004', nameEn: 'VOLTAREN EMULGEL 50G', nameAr: 'فولتارين جل ٥٠ جم', barcode: '6221000000079', qty: 12, bonusQty: 0, unitPricePiasters: 6800, lineDiscountPiasters: 500, batchNo: 'LOT-2210', expiryMonth: '2027-05' },
    ],
    source: 'manual',
    userId: 1,
  });

  ingestInvoice(db, {
    supplierId: united.id,
    invoiceNo: 'UNI-4471',
    invoiceDate: day(12),
    headerDiscountPiasters: 0,
    lines: [
      { supplierCode: 'U-2001', nameEn: 'PANADOL EXTRA 24 TABLETS', nameAr: 'بنادول إكسترا ٢٤ قرص', barcode: '6221000000093', qty: 60, bonusQty: 6, unitPricePiasters: 2100, lineDiscountPiasters: 0, batchNo: 'LOT-3301', expiryMonth: '2028-06' },
      { supplierCode: 'U-2002', nameEn: 'AMOXIL 500MG 12 CAPSULES', nameAr: 'أموكسيل ٥٠٠ مجم ١٢ كبسولة', barcode: '6221000000106', qty: 36, bonusQty: 0, unitPricePiasters: 3600, lineDiscountPiasters: 0, batchNo: 'LOT-3302', expiryMonth: '2027-08' },
      { supplierCode: 'U-2003', nameEn: 'ZITHROMAX 500MG 3 TABLETS', nameAr: 'زيثروماكس ٥٠٠ مجم ٣ أقراص', barcode: '6221000000113', qty: 18, bonusQty: 0, unitPricePiasters: 8900, lineDiscountPiasters: 300, batchNo: 'LOT-3303', expiryMonth: '2026-10' },
    ],
    source: 'manual',
    userId: 1,
  });

  // Selling prices, the way the pharmacy would set them.
  const price = { '6221000000017': 16500, '6221000000055': 5600, '6221000000062': 2500, '6221000000079': 9500, '6221000000093': 3000, '6221000000106': 5000, '6221000000113': 12000 };
  for (const [barcode, piasters] of Object.entries(price)) {
    db.prepare('UPDATE items SET default_price_piasters = ? WHERE barcode = ?').run(piasters, barcode);
  }
  const item = (barcode) => db.prepare('SELECT * FROM items WHERE barcode = ?').get(barcode);

  const customer = db
    .prepare('INSERT INTO customers (name, phone, discount_bp, notes, created_at) VALUES (?, ?, ?, NULL, ?)')
    .run('أم خالد', '01001234567', 0, new Date().toISOString());

  // A shift, so the counter's numbers have somewhere to belong.
  db.prepare('INSERT INTO shifts (opened_at, user_id) VALUES (?, 1)').run(new Date(Date.now() - 6 * 3600000).toISOString());

  // A day at the counter: cash, a credit sale paid in full, one paid partly, a delivery, a return.
  // Augmentin is left out of the selling on purpose: its only lot has expired, which is what the
  // claim and the register below are about, and the till refuses expired stock by design.
  const cash = recordSale(db, { lines: [{ itemId: item('6221000000062').id, qty: 3 }, { itemId: item('6221000000093').id, qty: 3 }], source: 'walk_in', paymentMethod: 'cash', userId: 1, shiftId: 1 });
  recordSale(db, { lines: [{ itemId: item('6221000000055').id, qty: 2 }], source: 'walk_in', paymentMethod: 'credit', customerId: Number(customer.lastInsertRowid), paidNowPiasters: 11200, userId: 1, shiftId: 1 });
  const part = recordSale(db, { lines: [{ itemId: item('6221000000106').id, qty: 4 }], source: 'walk_in', paymentMethod: 'credit', customerId: Number(customer.lastInsertRowid), paidNowPiasters: 5000, userId: 1, shiftId: 1 });
  recordSale(db, { lines: [{ itemId: item('6221000000062').id, qty: 2 }], source: 'delivery', address: '١٢ شارع الهرم، الجيزة', paymentMethod: 'cash', userId: 1, shiftId: 1 });
  const cashLine = db.prepare('SELECT * FROM sale_lines WHERE sale_id = ? LIMIT 1').get(cash.saleId);
  recordReturn(db, { saleId: cash.saleId, items: [{ saleLineId: cashLine.id, qty: 1 }], reason: 'العميل غيّر رأيه', userId: 1, shiftId: 1 });
  credit.recordPayment(db, { customerId: Number(customer.lastInsertRowid), saleId: part.saleId, amountPiasters: 3000, method: 'cash', userId: 1, note: 'دفعة تانية' });

  // A hold at the counter, so the till shows what is set aside.
  holds.createHold(db, { itemId: item('6221000000079').id, qty: 2, hours: 24, userId: 1 });

  // A count that finds one batch short and one long, closed and charged to the shift.
  const count = counts.startCount(db, { userId: 1, scopeType: 'items', itemIds: [item('6221000000093').id, item('6221000000055').id], note: 'جرد آخر اليوم' });
  const panadol = db.prepare("SELECT b.* FROM batches b JOIN items i ON i.id = b.item_id WHERE i.barcode = '6221000000093'").get();
  const ventolin = db.prepare("SELECT b.* FROM batches b JOIN items i ON i.id = b.item_id WHERE i.barcode = '6221000000055'").get();
  counts.recordCountLine(db, { countId: count.id, batchId: panadol.id, countedQty: panadol.qty_on_hand - 2, causeCode: 'unrecorded_sale', reason: 'اتصرف من غير تسجيل', userId: 1 });
  counts.recordCountLine(db, { countId: count.id, batchId: ventolin.id, countedQty: ventolin.qty_on_hand + 1, causeCode: 'unapplied_return', reason: 'مرتجع اتسجل بعد الجرد', userId: 1 });
  counts.closeCount(db, { countId: count.id, userId: 1 });
  counts.decide(db, { countId: count.id, decision: 'charged', note: 'اتحسبت على وردية الصبح', userId: 1 });

  // The expired batch claimed, sent, one line refused, and a credit note against the rest.
  const expiredBatch = db.prepare("SELECT b.* FROM batches b JOIN items i ON i.id = b.item_id WHERE i.barcode = '6221000000017'").get();
  const zithro = db.prepare("SELECT b.* FROM batches b JOIN items i ON i.id = b.item_id WHERE i.barcode = '6221000000113'").get();
  const claim = claims.createClaim(db, {
    supplierId: nile.id,
    lines: [{ batchId: expiredBatch.id, qty: 10 }],
    userId: 1,
    note: 'المخزون منتهي من سبتمبر',
    budgetOverrideNote: 'المخزون منتهي والموزع وافق على الاستلام',
  });
  claims.sendClaim(db, { claimId: claim.id, userId: 1 });
  const claimLine = db.prepare('SELECT * FROM supplier_claim_lines WHERE claim_id = ?').get(claim.id);
  claims.rejectLine(db, { lineId: claimLine.id, qty: 2, reason: 'المندوب قال الكميات مش مطابقة', userId: 1 });
  claims.addCreditNote(db, { claimId: claim.id, noteNo: 'CN-2026-114', amountPiasters: 20000, userId: 1 });
  // A second claim still in draft, on the other expired batch, so the list has both states.
  claims.createClaim(db, { supplierId: united.id, lines: [{ batchId: zithro.id, qty: 3 }], userId: 1, budgetOverrideNote: 'المخزون منتهي والموزع وافق' });

  // A payment to the distributor, so the dues screen shows ageing with a payment applied.
  dues.recordSupplierPayment(db, { supplierId: nile.id, amountPiasters: 200000, method: 'bank', note: 'تحويل ٢٥ ديسمبر', userId: 1 });

  // Reorder points on three items: one below its minimum, two with room.
  reorder.setPoints(db, { itemId: item('6221000000079').id, reorderMin: 10, reorderQty: 24, userId: 1 });
  reorder.setPoints(db, { itemId: item('6221000000106').id, reorderMin: 20, reorderQty: 36, userId: 1 });
  reorder.setPoints(db, { itemId: item('6221000000113').id, reorderMin: 5, reorderQty: 12, userId: 1 });

  // The receipt, the way a pharmacy would set it up.
  const settings = {
    pharmacy_name: 'صيدلية النور',
    pharmacy_address: '١٢ شارع الهرم، الجيزة',
    pharmacy_phone: '0233445566',
    pharmacy_tax_no: '512-345-678',
    receipt_footer: 'شكرًا لتعاملكم معنا — الاستبدال خلال ٣ أيام بالإيصال',
    receipt_paper_width: '80',
  };
  for (const [key, value] of Object.entries(settings)) {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  const summary = {
    items: db.prepare('SELECT COUNT(*) AS n FROM items').get().n,
    batches: db.prepare('SELECT COUNT(*) AS n FROM batches').get().n,
    invoices: db.prepare('SELECT COUNT(*) AS n FROM purchase_invoices').get().n,
    sales: db.prepare('SELECT COUNT(*) AS n FROM sales').get().n,
    claims: db.prepare('SELECT COUNT(*) AS n FROM supplier_claims').get().n,
    counts: db.prepare('SELECT COUNT(*) AS n FROM stock_counts').get().n,
  };
  db.close();
  return { file, summary };
}

if (require.main === module) {
  const result = build();
  console.log(`demo database: ${result.file}`);
  console.log(JSON.stringify(result.summary));
  console.log('');
  console.log(`open it with:  DB_FILE=${path.relative(process.cwd(), result.file)} npm start`);
  console.log('sign in with:  1001 / 1234 (owner), 1002 / 2345 (pharmacist), 1003 / 3456 (purchasing)');
}

module.exports = { build };
