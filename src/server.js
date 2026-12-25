'use strict';

const path = require('node:path');
const express = require('express');
const { open, audit } = require('./db');
const { migrate } = require('./migrate');
const { seed } = require('./seed');
const { ingestInvoice } = require('./services/invoices');
const { report: driftReport } = require('./services/recompute');
const { resolveBarcode, recordSale, recordReturn, cancelSale, updateDeliveryStatus } = require('./services/sales');
const { openShift, closeShift } = require('./services/shifts');
const register = require('./services/register');
const counts = require('./services/counts');
const receipt = require('./services/receipt');
const credit = require('./services/credit');
const reorder = require('./services/reorder');
const claims = require('./services/claims');
const extraction = require('./services/extraction');
const matching = require('./services/matching');
const supplierCodes = require('./services/supplier-codes');
const dues = require('./services/dues');
const margin = require('./services/margin');
const holds = require('./services/holds');
const { parseMoneyToPiasters, formatPiasters } = require('./domain/money');
const auth = require('./auth');

const db = open();
migrate(db);
if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0) seed(db);

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use(express.static(path.join(__dirname, '..', 'public')));

app.use((req, res, next) => {
  const sid = (req.headers.cookie ?? '')
    .split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith('sid='))
    ?.slice(4);
  const session = auth.readSession(sid);
  req.user = session ? db.prepare('SELECT * FROM users WHERE id = ?').get(session.userId) : null;
  req.sid = sid;
  res.locals.user = req.user;
  res.locals.money = formatPiasters;
  // A count variance has a direction, and the direction is the whole point: a shelf holding more
  // than the books is a surplus (زيادة), not a loss. Printing a bare 12 lets an owner read a
  // surplus as a shortage and charge someone for it.
  const CAUSE_LABELS = Object.fromEntries(counts.CAUSE_OPTIONS.map(([code, label]) => [code, label]));
  res.locals.causeLabel = (code) => CAUSE_LABELS[code] || '—';
  res.locals.variance = (delta) => {
    const n = Number(delta) || 0;
    if (n === 0) return '0';
    return n > 0 ? `زيادة ${n}` : `نقص ${Math.abs(n)}`;
  };
  const dtFormatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Cairo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  res.locals.dt = (iso) => {
    if (!iso) return '';
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? String(iso) : dtFormatter.format(date).replace(',', '');
  };
  next();
});

function requireUser(req, res, next) {
  if (!req.user) return res.redirect('/login');
  next();
}

function requireUserApi(req, res, next) {
  if (!req.user) return res.status(401).json({ ok: false, error: 'unauthorized' });
  next();
}

app.get('/login', (req, res) => res.render('login', { error: null }));

app.post('/login', (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE staff_code = ? AND active = 1').get(String(req.body.staff_code ?? ''));
  if (!user || !auth.verifyPin(req.body.pin ?? '', user.pin_hash)) {
    return res.status(401).render('login', { error: 'الكود أو الرقم السري غلط' });
  }
  openShift(db, user.id);
  const sid = auth.createSession(user.id);
  res.setHeader('Set-Cookie', `sid=${sid}; HttpOnly; SameSite=Lax; Path=/`);
  res.redirect('/till');
});

app.post('/logout', (req, res) => {
  const shift = req.user ? db.prepare('SELECT id FROM shifts WHERE user_id = ? AND closed_at IS NULL').get(req.user.id) : null;
  if (shift) closeShift(db, shift.id);
  auth.destroySession(req.sid);
  res.setHeader('Set-Cookie', 'sid=; Max-Age=0; Path=/');
  res.redirect('/login');
});

app.get('/', requireUser, (req, res) => {
  const counts = {
    items: db.prepare('SELECT COUNT(*) AS n FROM items').get().n,
    suppliers: db.prepare('SELECT COUNT(*) AS n FROM suppliers').get().n,
    invoices: db.prepare('SELECT COUNT(*) AS n FROM purchase_invoices').get().n,
    batches: db.prepare('SELECT COUNT(*) AS n FROM batches WHERE qty_on_hand > 0').get().n,
    salesToday: db.prepare("SELECT COUNT(*) AS n FROM sales WHERE substr(occurred_at,1,10) = ?").get(new Date().toISOString().slice(0, 10)).n,
  };
  const stock = db
    .prepare('SELECT COALESCE(SUM(qty_on_hand * unit_cost_piasters + cost_remainder_piasters), 0) AS v FROM batches WHERE qty_on_hand > 0')
    .get().v;
  const today = db
    .prepare("SELECT COALESCE(SUM(total_piasters),0) AS t, COALESCE(SUM(margin_piasters),0) AS m FROM sales WHERE substr(occurred_at,1,10) = ? AND status <> 'cancelled'")
    .get(new Date().toISOString().slice(0, 10));
  const invoices = db
    .prepare(
      `SELECT i.id, i.invoice_no, i.invoice_date, i.total_piasters, s.name AS supplier
         FROM purchase_invoices i JOIN suppliers s ON s.id = i.supplier_id
        ORDER BY i.id DESC LIMIT 8`
    )
    .all();
  const expiring = db
    .prepare(
      `SELECT b.id, b.batch_no, b.expiry_month, b.qty_on_hand, i.name_en
         FROM batches b JOIN items i ON i.id = b.item_id
        WHERE b.qty_on_hand > 0 AND b.status = 'in_stock'
        ORDER BY b.expiry_month ASC, b.received_at ASC LIMIT 8`
    )
    .all();
  const drift = driftReport(db);
  res.render('dashboard', { counts, stock, today, invoices, expiring, drift });
});

app.get('/till', requireUser, (req, res) => {
  holds.sweepExpiredHolds(db);
  const customers = db.prepare('SELECT id, name, phone, discount_bp FROM customers ORDER BY name').all();
  const shift = db.prepare('SELECT * FROM shifts WHERE user_id = ? AND closed_at IS NULL').get(req.user.id);
  res.render('till', { customers, shift, activeHolds: holds.activeHolds(db), holdHours: holds.holdHours(db) });
});

app.get('/holds', requireUser, (req, res) => {
  holds.sweepExpiredHolds(db);
  res.render('holds', { activeHolds: holds.activeHolds(db), holdHours: holds.holdHours(db) });
});

app.post('/api/till/hold', requireUserApi, (req, res) => {
  try {
    const result = holds.createHold(db, {
      itemId: Number(req.body.itemId),
      qty: Number(req.body.qty),
      customerId: req.body.customerId ? Number(req.body.customerId) : null,
      hours: req.body.hours ? Number(req.body.hours) : null,
      note: req.body.note ?? null,
      userId: req.user.id,
    });
    res.json({ ok: true, ...result });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.post('/api/till/hold/release', requireUserApi, (req, res) => {
  if (req.user.role !== 'owner') return res.status(403).json({ ok: false, error: 'owner_only' });
  try {
    const result = holds.releaseHold(db, { holdId: req.body.holdId ? Number(req.body.holdId) : null, itemId: req.body.itemId ? Number(req.body.itemId) : null, userId: req.user.id });
    res.json({ ok: true, ...result });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.post('/holds/release', requireUser, (req, res) => {
  if (req.user.role !== 'owner') return res.status(403).send('<p dir="rtl">فك الحجز لصاحب الصيدلية فقط</p>');
  try {
    holds.releaseHold(db, { holdId: Number(req.body.hold_id), userId: req.user.id });
    res.redirect('/holds');
  } catch (error) {
    res.status(400).send(`<p dir="rtl">${error.message}</p><p><a href="/holds">رجوع</a></p>`);
  }
});

app.post('/api/till/scan', requireUserApi, (req, res) => {
  holds.sweepExpiredHolds(db);
  const found = resolveBarcode(db, req.body.code);
  if (!found) return res.status(404).json({ ok: false, error: 'item_not_found' });
  res.json({ ok: true, ...found });
});

app.post('/api/till/quote', requireUserApi, (req, res) => {
  try {
    const { quoteSale } = require('./services/sales');
    const quote = quoteSale(db, { lines: req.body.lines, customerId: req.body.customerId ? Number(req.body.customerId) : null, role: req.user.role });
    res.json({ ok: true, lines: quote.lines, totals: quote.totals });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.post('/api/till/sale', requireUserApi, (req, res) => {
  try {
    const shift = openShift(db, req.user.id);
    const result = recordSale(db, {
      lines: req.body.lines,
      customerId: req.body.customerId ? Number(req.body.customerId) : null,
      source: req.body.source,
      address: req.body.address,
      paymentMethod: req.body.paymentMethod,
      userId: req.user.id,
      shiftId: shift.id,
      role: req.user.role,
    });
    res.json({ ok: true, ...result });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.get('/sales', requireUser, (req, res) => {
  const sales = db
    .prepare(
      `SELECT s.*, c.name AS customer_name, (SELECT COUNT(*) FROM sale_lines l WHERE l.sale_id = s.id) AS lines
         FROM sales s LEFT JOIN customers c ON c.id = s.customer_id
        ORDER BY s.id DESC LIMIT 100`
    )
    .all();
  res.render('sales', { sales });
});

// The receipt page. It is a plain page with a print stylesheet, so the browser's own
// dialog prints it to paper or to PDF: no printer needed to check the layout, and no
// second code path when a printer does arrive. ?print=1 opens the dialog straight away,
// which is the one action the till takes after a sale.
app.get('/sales/:id/receipt', requireUser, (req, res) => {
  const sale = db
    .prepare(
      `SELECT s.*, c.name AS customer_name FROM sales s LEFT JOIN customers c ON c.id = s.customer_id WHERE s.id = ?`
    )
    .get(Number(req.params.id));
  if (!sale) return res.status(404).send('البيع مش موجود');
  const lines = db
    .prepare(
      `SELECT l.*, i.name_ar, i.name_en FROM sale_lines l JOIN items i ON i.id = l.item_id WHERE l.sale_id = ? ORDER BY l.id`
    )
    .all(sale.id)
    .map((line) => {
      const allocations = db
        .prepare(
          `SELECT b.batch_no, b.expiry_month FROM batch_allocations a JOIN batches b ON b.id = a.batch_id
            WHERE a.sale_line_id = ? ORDER BY b.expiry_month`
        )
        .all(line.id);
      const batchNos = [...new Set(allocations.map((a) => a.batch_no))];
      return {
        ...line,
        batch_no: batchNos.join(' + ') || '—',
        expiry_month: allocations[0]?.expiry_month ?? '—',
        // The paper must add up: quantity x price is the gross on the line, the discount is
        // its own column, and the totals row subtracts the same discount the lines carry.
        gross_piasters: line.unit_price_piasters * line.qty,
      };
    });
  const settings = receipt.readReceiptSettings(db);
  res.render('receipt', { sale, lines, settings, paper: settings.paper, autoPrint: req.query.print === '1' });
});

app.get('/sales/:id', requireUser, (req, res) => {
  const sale = db
    .prepare('SELECT s.*, c.name AS customer_name, c.discount_bp AS customer_discount_bp FROM sales s LEFT JOIN customers c ON c.id = s.customer_id WHERE s.id = ?')
    .get(Number(req.params.id));
  if (!sale) return res.status(404).send('not found');
  const lines = db
    .prepare(
      `SELECT l.*, i.name_en, i.name_ar FROM sale_lines l JOIN items i ON i.id = l.item_id WHERE l.sale_id = ? ORDER BY l.id`
    )
    .all(sale.id);
  const allocations = db
    .prepare(
      `SELECT a.*, b.batch_no, b.expiry_month FROM batch_allocations a JOIN batches b ON b.id = a.batch_id
        WHERE a.sale_line_id IN (SELECT id FROM sale_lines WHERE sale_id = ?) ORDER BY a.id`
    )
    .all(sale.id);
  const returns = db.prepare('SELECT * FROM customer_returns WHERE sale_id = ? ORDER BY id').all(sale.id);
  res.render('sale', { sale, lines, allocations, returns });
});

app.post('/sales/:id/returns', requireUser, (req, res) => {
  const saleId = Number(req.params.id);
  try {
    const lineIds = [].concat(req.body.line_id ?? []);
    const qtys = [].concat(req.body.line_qty ?? []);
    const items = lineIds
      .map((id, i) => ({ saleLineId: Number(id), qty: Number(qtys[i]), restock: true }))
      .filter((item) => item.qty > 0);
    recordReturn(db, { saleId, items, userId: req.user.id, reason: req.body.reason ?? null });
    res.redirect(`/sales/${saleId}`);
  } catch (error) {
    res.status(400).send(`<p dir="rtl">${error.message}</p><p><a href="/sales/${saleId}">رجوع</a></p>`);
  }
});

app.post('/sales/:id/status', requireUser, (req, res) => {
  const saleId = Number(req.params.id);
  try {
    if (req.body.status === 'cancelled') cancelSale(db, saleId, req.user.id);
    else updateDeliveryStatus(db, saleId, String(req.body.status), req.user.id);
    res.redirect(`/sales/${saleId}`);
  } catch (error) {
    res.status(400).send(`<p dir="rtl">${error.message}</p><p><a href="/sales/${saleId}">رجوع</a></p>`);
  }
});

app.get('/customers', requireUser, (req, res) => {
  const customers = db
    .prepare(
      `SELECT c.*, (SELECT COUNT(*) FROM sales s WHERE s.customer_id = c.id) AS sales_count,
              (SELECT COALESCE(SUM(total_piasters),0) FROM sales s WHERE s.customer_id = c.id AND s.status <> 'cancelled') AS total_piasters,
              (SELECT COALESCE(SUM(due_piasters),0) FROM sales s WHERE s.customer_id = c.id AND s.status <> 'cancelled') AS due_piasters
         FROM customers c ORDER BY due_piasters DESC, c.name`
    )
    .all();
  res.render('customers', { customers, error: null });
});

// The customer ledger: what this customer owes, sale by sale, and every payment taken.
// It is a screen of its own, reached from the customer list or Alt+6, never a field on the
// till, because the counter job is scan, scan, scan, print, hand it over.
app.get('/customers/:id/ledger', requireUser, (req, res) => {
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(Number(req.params.id));
  if (!customer) return res.status(404).send('العميل مش موجود');
  res.render('customer_ledger', {
    customer,
    balance: credit.balance(db, customer.id),
    unpaid: credit.unpaidSales(db, customer.id),
    payments: credit.payments(db, customer.id),
    saved: req.query.saved === '1',
    error: req.query.error ?? null,
  });
});

app.post('/customers/:id/payments', requireUser, (req, res) => {
  const customerId = Number(req.params.id);
  try {
    credit.recordPayment(db, {
      customerId,
      saleId: Number(req.body.sale_id),
      amountPiasters: Math.round(Number(req.body.amount ?? 0) * 100),
      method: String(req.body.method ?? 'cash'),
      userId: req.user.id,
      note: String(req.body.note ?? '').trim() || null,
    });
    res.redirect(`/customers/${customerId}/ledger?saved=1`);
  } catch (error) {
    const messages = {
      payment_amount_invalid: 'المبلغ لازم يكون أكبر من صفر',
      payment_exceeds_due: 'المبلغ أكبر من الباقي على الفاتورة',
      payment_method_invalid: 'طريقة الدفع غلط',
      sale_customer_mismatch: 'الفاتورة مش على العميل ده',
    };
    res.redirect(`/customers/${customerId}/ledger?error=${encodeURIComponent(messages[error.message] ?? error.message)}`);
  }
});

// The statement is a printable page like the receipt: the browser's dialog prints it or
// saves it to PDF, so the customer can be handed a copy without a printer being installed.
app.get('/customers/:id/statement', requireUser, (req, res) => {
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(Number(req.params.id));
  if (!customer) return res.status(404).send('العميل مش موجود');
  res.render('customer_statement', {
    customer,
    rows: credit.statement(db, customer.id),
    balance: credit.balance(db, customer.id),
    settings: receipt.readReceiptSettings(db),
    autoPrint: req.query.print === '1',
  });
});

app.post('/customers', requireUser, (req, res) => {
  try {
    const name = String(req.body.name ?? '').trim();
    if (!name) throw new Error('الاسم مطلوب');
    const bp = Math.round(Number(req.body.discount_percent ?? 0) * 100);
    if (!Number.isInteger(bp) || bp < 0 || bp > 10000) throw new Error('نسبة الخصم غلط');
    db.prepare('INSERT INTO customers (name, phone, discount_bp, notes, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(name, String(req.body.phone ?? '').trim() || null, bp, String(req.body.notes ?? '').trim() || null, new Date().toISOString());
    audit(db, { userId: req.user.id, action: 'customer.created', entity: 'customer', entityId: null, after: { name, discount_bp: bp } });
    res.redirect('/customers');
  } catch (error) {
    const customers = db.prepare('SELECT c.*, 0 AS sales_count, 0 AS total_piasters FROM customers c ORDER BY c.name').all();
    res.status(400).render('customers', { customers, error: error.message });
  }
});

app.get('/invoices', requireUser, (req, res) => {
  const invoices = db
    .prepare(
      `SELECT i.*, s.name AS supplier, (SELECT COUNT(*) FROM purchase_invoice_lines l WHERE l.invoice_id = i.id) AS lines
         FROM purchase_invoices i JOIN suppliers s ON s.id = i.supplier_id ORDER BY i.id DESC`
    )
    .all();
  res.render('invoices', { invoices });
});

app.get('/invoices/new', requireUser, (req, res) => {
  const suppliers = db.prepare('SELECT id, name, code FROM suppliers ORDER BY name').all();
  res.render('invoice_new', { suppliers, error: null, form: null });
});

app.post('/invoices', requireUser, (req, res) => {
  const body = req.body;
  const suppliers = db.prepare('SELECT id, name, code FROM suppliers ORDER BY name').all();
  const codes = [].concat(body.line_code ?? []);
  const names = [].concat(body.line_name ?? []);
  const qtys = [].concat(body.line_qty ?? []);
  const bonuses = [].concat(body.line_bonus ?? []);
  const prices = [].concat(body.line_price ?? []);
  const lineDiscounts = [].concat(body.line_disc ?? []);
  const batches = [].concat(body.line_batch ?? []);
  const expiries = [].concat(body.line_expiry ?? []);

  try {
    const rows = codes.map((code, i) => ({
      index: i + 1,
      code: String(code ?? '').trim(),
      name: String(names[i] ?? '').trim(),
      qty: String(qtys[i] ?? '').trim(),
      bonus: String(bonuses[i] ?? '').trim(),
      price: String(prices[i] ?? '').trim(),
      discount: String(lineDiscounts[i] ?? '').trim(),
      batch: String(batches[i] ?? '').trim(),
      expiry: String(expiries[i] ?? '').trim(),
    }));
    const filled = rows.filter((r) => r.code || r.name || r.qty || r.price || r.batch || r.expiry);
    if (filled.length === 0) throw new Error('مفيش سطور في الفاتورة');
    for (const row of filled) {
      if (!(Number(row.qty) > 0)) throw new Error(`السطر ${row.index}: الكمية مطلوبة`);
      if (!row.code && !row.name) throw new Error(`السطر ${row.index}: كود المورد أو اسم الصنف مطلوب`);
      if (!row.batch) throw new Error(`السطر ${row.index}: رقم التشغيلة مطلوب`);
      if (!/^\d{4}-\d{2}$/.test(row.expiry)) throw new Error(`السطر ${row.index}: الصلاحية لازم تكون سنة-شهر`);
    }
    const lines = filled.map((row) => ({
      supplierCode: row.code || null,
      nameEn: row.name || null,
      qty: Number(row.qty),
      bonusQty: Number(row.bonus || 0),
      unitPricePiasters: parseMoneyToPiasters(row.price || '0'),
      // The distributor's paper carries a discount on the line as well as on the header, and
      // both reduce what the batch actually cost. Dropping the line discount would leave the
      // unit cost too high and every margin on that stock wrong.
      lineDiscountPiasters: parseMoneyToPiasters(row.discount || '0'),
      batchNo: row.batch,
      expiryMonth: row.expiry,
    }));

    const result = ingestInvoice(db, {
      supplierId: Number(body.supplier_id),
      invoiceNo: String(body.invoice_no ?? '').trim(),
      invoiceDate: String(body.invoice_date ?? '').trim(),
      headerDiscountPiasters: parseMoneyToPiasters(body.discount || '0'),
      lines,
      source: 'manual',
      userId: req.user.id,
    });
    res.redirect(`/invoices/${result.invoiceId}`);
  } catch (error) {
    res.status(400).render('invoice_new', { suppliers, error: error.message, form: body });
  }
});

// The extraction seam, from the screen's side: paste what the distributor sent, read it into
// lines with a confidence each, then look at every line before any of it becomes an invoice.
// Nothing is written to the ledger until the commit, and the commit refuses a line a person did
// not tick.
app.get('/invoices/extract', requireUser, (req, res) => {
  const suppliers = db.prepare('SELECT id, name, code FROM suppliers ORDER BY name').all();
  res.render('invoice_extract', { suppliers, providers: extraction.providers(), error: req.query.error ?? null });
});

app.post('/invoices/extract', requireUser, (req, res) => {
  const suppliers = db.prepare('SELECT id, name, code FROM suppliers ORDER BY name').all();
  const supplierId = Number(req.body.supplier_id);
  try {
    if (!suppliers.some((s) => s.id === supplierId)) throw new Error('supplier_not_found');
    const result = extraction.extract({
      provider: String(req.body.provider ?? 'paste'),
      text: String(req.body.text ?? ''),
      supplierId,
    });
    if (result.lines.length === 0) throw new Error('extraction_empty');
    const supplier = suppliers.find((s) => s.id === supplierId);
    res.render('invoice_match', {
      supplier,
      suppliers,
      result,
      lines: matching.matchLines(db, supplierId, result.lines),
      items: db.prepare('SELECT id, name_en, name_ar, barcode FROM items ORDER BY name_en').all(),
      form: { invoice_no: String(req.body.invoice_no ?? '').trim(), invoice_date: String(req.body.invoice_date ?? '').trim(), discount: String(req.body.discount ?? '0').trim() },
      error: null,
    });
  } catch (error) {
    res.status(400).render('invoice_extract', {
      suppliers,
      providers: extraction.providers(),
      error: error.message === 'extraction_empty' ? 'مفيش سطور اتقرأت من النص ده' : error.message,
    });
  }
});

app.post('/invoices/extract/commit', requireUser, (req, res) => {
  const body = req.body;
  const supplierId = Number(body.supplier_id);
  const suppliers = db.prepare('SELECT id, name, code FROM suppliers ORDER BY name').all();
  const supplier = suppliers.find((s) => s.id === supplierId);
  try {
    if (!supplier) throw new Error('supplier_not_found');
    const pick = (name) => [].concat(body[name] ?? []);
    const nos = pick('line_no');
    const codes = pick('line_code');
    const names = pick('line_name');
    const qtys = pick('line_qty');
    const bonuses = pick('line_bonus');
    const prices = pick('line_price');
    const discounts = pick('line_disc');
    const batches = pick('line_batch');
    const expiries = pick('line_expiry');
    const itemIds = pick('line_item');
    const newNames = pick('line_new_name');
    const reviewed = new Set(pick('reviewed').map(String));

    const rows = nos.map((no, i) => ({
      no: String(no),
      code: String(codes[i] ?? '').trim(),
      name: String(names[i] ?? '').trim(),
      qty: String(qtys[i] ?? '').trim(),
      bonus: String(bonuses[i] ?? '').trim(),
      price: String(prices[i] ?? '').trim(),
      discount: String(discounts[i] ?? '').trim(),
      batch: String(batches[i] ?? '').trim(),
      expiry: String(expiries[i] ?? '').trim(),
      itemChoice: String(itemIds[i] ?? '').trim(),
      newName: String(newNames[i] ?? '').trim(),
    }));
    const included = rows.filter((row) => reviewed.has(row.no));
    if (included.length === 0) throw new Error('no_lines_reviewed');

    for (const row of included) {
      if (!(Number(row.qty) > 0)) throw new Error(`السطر ${row.no}: الكمية مطلوبة`);
      if (!row.code && !row.name) throw new Error(`السطر ${row.no}: كود المورد أو الاسم مطلوب`);
      if (!row.batch) throw new Error(`السطر ${row.no}: رقم التشغيلة مطلوب`);
      if (!/^\d{4}-\d{2}$/.test(row.expiry)) throw new Error(`السطر ${row.no}: الصلاحية سنة-شهر`);
      if (!(Number(row.price) >= 0)) throw new Error(`السطر ${row.no}: السعر مطلوب`);
      // Choosing an item is an explicit act. 0 means "create a new item from this line", and it
      // is only allowed when the supplier code is not already spoken for: re-pointing a code at
      // a new item would silently move every future invoice of that code with it.
      // The reviewer's choice is explicit: an empty box is not "new item", it is "not chosen yet".
      if (row.itemChoice === '') throw new Error(`السطر ${row.no}: اختار الصنف أو قول إنه جديد`);
      const chosenId = Number(row.itemChoice);
      if (!Number.isInteger(chosenId) || chosenId < 0) throw new Error(`السطر ${row.no}: اختيار الصنف غلط`);
      row.itemId = chosenId;
      if (chosenId === 0) {
        // A new item takes the reviewer's own name, not the distributor's abbreviation: the name
        // he reads on the paper is how this supplier writes it, and a catalogue full of those
        // abbreviations never matches the next supplier's paper.
        if (!row.newName) throw new Error(`السطر ${row.no}: اكتب اسم الصنف الجديد`);
        if (row.newName.toLowerCase() === row.name.toLowerCase()) {
          throw new Error(`السطر ${row.no}: عدّل اسم الصنف الجديد — الاسم المقروء هو اسم المورد مش اسم الصنف`);
        }
        if (row.code) {
          const mapped = db.prepare('SELECT item_id FROM supplier_item_codes WHERE supplier_id = ? AND supplier_code = ?').get(supplierId, row.code);
          if (mapped) throw new Error(`السطر ${row.no}: الكود ${row.code} مربوط بصنف بالفعل — اختار الصنف`);
        }
      }
    }

    const result = ingestInvoice(db, {
      supplierId,
      invoiceNo: String(body.invoice_no ?? '').trim(),
      invoiceDate: String(body.invoice_date ?? '').trim(),
      headerDiscountPiasters: parseMoneyToPiasters(body.discount || '0'),
      lines: included.map((row) => ({
        supplierCode: row.code || null,
        nameEn: row.itemId === 0 ? row.newName : (row.name || null),
        itemId: row.itemId > 0 ? row.itemId : undefined,
        qty: Number(row.qty),
        bonusQty: Number(row.bonus || 0),
        unitPricePiasters: parseMoneyToPiasters(row.price || '0'),
        lineDiscountPiasters: parseMoneyToPiasters(row.discount || '0'),
        batchNo: row.batch,
        expiryMonth: row.expiry,
      })),
      // The invoice is a manual entry by the time it lands: a person read every line. What the
      // extraction did is recorded in the audit trail below, where it belongs, rather than
      // claiming the books were written by a machine that only proposed the lines.
      source: 'manual',
      userId: req.user.id,
    });
    audit(db, {
      userId: req.user.id,
      action: 'invoice.extracted',
      entity: 'purchase_invoice',
      entityId: result.invoiceId,
      after: {
        provider: String(body.provider ?? 'paste'),
        lines_parsed: rows.length,
        lines_committed: included.length,
        lines_dropped: rows.length - included.length,
      },
    });
    // A person's choice of item for a supplier code is a mapping decision, recorded as one.
    for (const row of included) {
      if (row.itemId > 0 && row.code) {
        db.prepare('INSERT OR REPLACE INTO supplier_item_codes (supplier_id, supplier_code, item_id) VALUES (?, ?, ?)')
          .run(supplierId, row.code, row.itemId);
        audit(db, { userId: req.user.id, action: 'supplier_code.mapped', entity: 'supplier_item_codes', entityId: null, after: { supplier: supplierId, code: row.code, item: row.itemId } });
      }
    }
    res.redirect(`/invoices/${result.invoiceId}`);
  } catch (error) {
    const messages = {
      no_lines_reviewed: 'مفيش سطر معلّم — علّم السطور اللي بصيت عليها الأول',
      supplier_not_found: 'المورد مش موجود',
    };
    res.status(400).render('invoice_extract', {
      suppliers,
      providers: extraction.providers(),
      error: messages[error.message] ?? error.message,
    });
  }
});

// The distributor's code to our item. Visible and correctable, because a wrong mapping does not
// fail: it quietly sends every future invoice of that code to the wrong batch and the wrong cost.
app.get('/suppliers/:id/codes', requireUser, (req, res) => {
  const supplier = db.prepare('SELECT * FROM suppliers WHERE id = ?').get(Number(req.params.id));
  if (!supplier) return res.status(404).send('المورد مش موجود');
  const q = String(req.query.q ?? '').trim();
  res.render('supplier_codes', {
    supplier,
    codes: supplierCodes.listCodes(db, supplier.id, { q }),
    codeCount: supplierCodes.countCodes(db, supplier.id),
    results: supplierCodes.searchItems(db, q),
    q,
    code: String(req.query.code ?? '').trim(),
    saved: req.query.saved === '1',
    error: req.query.error ?? null,
  });
});

app.post('/suppliers/:id/codes', requireUser, (req, res) => {
  const supplierId = Number(req.params.id);
  const code = String(req.body.supplier_code ?? '').trim();
  try {
    supplierCodes.setCode(db, { supplierId, supplierCode: code, itemId: Number(req.body.item_id), userId: req.user.id });
    res.redirect(`/suppliers/${supplierId}/codes?saved=1`);
  } catch (error) {
    const messages = {
      supplier_code_required: 'اكتب كود المورد',
      item_not_found: 'الصنف مش موجود',
      supplier_not_found: 'المورد مش موجود',
    };
    res.redirect(`/suppliers/${supplierId}/codes?error=${encodeURIComponent(messages[error.message] ?? error.message)}`);
  }
});

app.post('/suppliers/:id/codes/remove', requireUser, (req, res) => {
  const supplierId = Number(req.params.id);
  try {
    supplierCodes.removeCode(db, { supplierId, supplierCode: req.body.supplier_code, userId: req.user.id });
    res.redirect(`/suppliers/${supplierId}/codes?saved=1`);
  } catch (error) {
    res.redirect(`/suppliers/${supplierId}/codes?error=${encodeURIComponent(error.message)}`);
  }
});

app.get('/invoices/:id', requireUser, (req, res) => {
  const invoice = db
    .prepare('SELECT i.*, s.name AS supplier FROM purchase_invoices i JOIN suppliers s ON s.id = i.supplier_id WHERE i.id = ?')
    .get(Number(req.params.id));
  if (!invoice) return res.status(404).send('not found');
  const lines = db
    .prepare(
      `SELECT l.*, i.name_en, i.name_ar, b.id AS batch_id, b.qty_on_hand
         FROM purchase_invoice_lines l
         JOIN items i ON i.id = l.item_id
         LEFT JOIN batches b ON b.purchase_invoice_line_id = l.id
        WHERE l.invoice_id = ? ORDER BY l.line_no`
    )
    .all(invoice.id);
  res.render('invoice', { invoice, lines });
});

app.get('/batches', requireUser, (req, res) => {
  const q = String(req.query.q ?? '').trim();
  const like = `%${q}%`;
  const batches = db
    .prepare(
      `SELECT b.*, i.name_en, i.name_ar, s.name AS supplier
         FROM batches b JOIN items i ON i.id = b.item_id JOIN suppliers s ON s.id = b.supplier_id
        WHERE ? = '' OR i.name_en LIKE ? OR i.name_ar LIKE ? OR b.batch_no LIKE ? OR i.barcode LIKE ?
        ORDER BY b.expiry_month ASC, b.received_at ASC, b.id ASC LIMIT 200`
    )
    .all(q, like, like, like, like);
  const total = db
    .prepare(
      `SELECT COUNT(*) AS n FROM batches b JOIN items i ON i.id = b.item_id
        WHERE ? = '' OR i.name_en LIKE ? OR i.name_ar LIKE ? OR b.batch_no LIKE ? OR i.barcode LIKE ?`
    )
    .get(q, like, like, like, like).n;
  res.render('batches', { batches, q, total });
});

// One digest for the purchasing person: what is at or under its minimum, with what is left
// and what to order. It is a page, not a notification per item. The email copy waits for an
// outbound mail path to be chosen; the address is already a setting so nothing else changes.
app.get('/reorder', requireUser, (req, res) => {
  // The digest only lists items that already carry a minimum, so the screen needs its own way
  // to give an item one: without it a pharmacy starting from nothing could never set a point,
  // because nothing is below a minimum that was never set.
  const q = String(req.query.q ?? '').trim();
  const like = `%${q}%`;
  const items = db
    .prepare(
      `SELECT i.id, i.name_ar, i.name_en, i.barcode, i.reorder_min, i.reorder_qty,
              COALESCE((SELECT SUM(b.qty_on_hand) FROM batches b WHERE b.item_id = i.id), 0) AS on_hand
         FROM items i
        WHERE ? = '' OR i.name_en LIKE ? OR i.name_ar LIKE ? OR i.barcode LIKE ?
        ORDER BY i.name_en LIMIT 40`
    )
    .all(q, like, like, like);
  res.render('reorder', {
    lines: reorder.digest(db),
    items,
    q,
    emailTo: getSetting('reorder_email_to', ''),
    saved: req.query.saved === '1',
    error: req.query.error ?? null,
  });
});

app.post('/reorder/points', requireUser, (req, res) => {
  if (!['owner', 'purchasing'].includes(req.user.role)) return res.redirect('/reorder?error=' + encodeURIComponent('نقاط الطلب لصاحب الصيدلية أو المشتريات'));
  try {
    reorder.setPoints(db, {
      itemId: Number(req.body.item_id),
      reorderMin: req.body.reorder_min,
      reorderQty: req.body.reorder_qty,
      userId: req.user.id,
    });
    res.redirect('/reorder?saved=1');
  } catch (error) {
    const messages = { reorder_min_invalid: 'الحد الأدنى غلط', reorder_qty_invalid: 'كمية الطلب غلط', item_not_found: 'الصنف مش موجود' };
    res.redirect('/reorder?error=' + encodeURIComponent(messages[error.message] ?? error.message));
  }
});

// Claims: the paper sent to a distributor for expired stock, with the two decree clocks on
// the page rather than in someone's head.
app.get('/claims', requireUser, (req, res) => {
  // The 3% pot is per month, so the screen has to be able to look at a month that is not this
  // one: on the first of the month the owner still needs last month's budget and what he used
  // of it. The builder itself always files into the current month, because that is the month
  // the claim is made in.
  const asked = String(req.query.month ?? '');
  const month = /^\d{4}-\d{2}$/.test(asked) ? asked : new Date().toISOString().slice(0, 7);
  const suppliers = db.prepare('SELECT * FROM suppliers ORDER BY name').all();
  res.render('claims', {
    claims: claims.listClaims(db).map((claim) => ({
      ...claim,
      request_days_late: claim.sent_at || claim.request_due_at < new Date().toISOString()
        ? Math.max(0, Math.floor((Date.now() - new Date(claim.request_due_at).getTime()) / 86400000))
        : 0,
      collection_days_late: claim.collection_due_at && !claim.collected_at
        ? Math.max(0, Math.floor((Date.now() - new Date(claim.collection_due_at).getTime()) / 86400000))
        : 0,
    })),
    suppliers,
    budgets: suppliers.map((s) => ({ supplier: s, ...claims.budget(db, s.id, month) })),
    month,
    error: req.query.error ?? null,
  });
});

app.get('/claims/new', requireUser, (req, res) => {
  const supplierId = Number(req.query.supplier_id ?? 0);
  const suppliers = db.prepare('SELECT * FROM suppliers ORDER BY name').all();
  const supplier = suppliers.find((s) => s.id === supplierId) ?? suppliers[0];
  if (!supplier) return res.status(404).send('مفيش موردين');
  const month = new Date().toISOString().slice(0, 7);
  // Only batches that are expired and still on the shelf can be claimed, and only from this
  // supplier's own invoices.
  const batches = db
    .prepare(
      `SELECT b.*, i.name_ar, i.name_en FROM batches b JOIN items i ON i.id = b.item_id
        WHERE b.supplier_id = ? AND b.qty_on_hand > 0 AND b.expiry_month <= ?
        ORDER BY b.expiry_month, i.name_en`
    )
    .all(supplier.id, month)
    .map((batch) => {
      const due = claims.requestDueAt(batch.expiry_month);
      return { ...batch, request_due_at: due, days_late: Math.max(0, Math.floor((Date.now() - new Date(due).getTime()) / 86400000)) };
    });
  res.render('claim_new', {
    supplier,
    suppliers,
    batches,
    budget: claims.budget(db, supplier.id, month),
    month,
    error: req.query.error ?? null,
  });
});

app.post('/claims', requireUser, (req, res) => {
  const supplierId = Number(req.body.supplier_id);
  try {
    const batchIds = [].concat(req.body.batch_id ?? []);
    const quantities = [].concat(req.body.qty ?? []);
    const lines = batchIds
      .map((id, i) => ({ batchId: Number(id), qty: Number(quantities[i] ?? 0) }))
      .filter((l) => Number.isInteger(l.qty) && l.qty > 0);
    const claim = claims.createClaim(db, {
      supplierId,
      lines,
      userId: req.user.id,
      note: String(req.body.note ?? '').trim() || null,
      budgetOverrideNote: String(req.body.budget_override_note ?? '').trim() || null,
    });
    res.redirect(`/claims/${claim.id}`);
  } catch (error) {
    const messages = {
      claim_exceeds_budget: 'المطالبة أكبر من سقف ٣٪ للشهر ده — محتاج سبب للتجاوز',
      claim_lines_empty: 'اختار صنف واحد على الأقل',
      claim_qty_exceeds_stock: 'الكمية أكبر من الموجود',
      batch_not_from_supplier: 'الدفعة مش من المورد ده',
    };
    res.redirect(`/claims/new?supplier_id=${supplierId}&error=${encodeURIComponent(messages[error.message] ?? error.message)}`);
  }
});

app.get('/claims/:id', requireUser, (req, res) => {
  try {
    const claim = claims.getClaim(db, Number(req.params.id));
    res.render('claim', { claim, saved: req.query.saved === '1', error: req.query.error ?? null });
  } catch {
    res.status(404).send('المطالبة مش موجودة');
  }
});

app.post('/claims/:id/send', requireUser, (req, res) => {
  try {
    claims.sendClaim(db, { claimId: Number(req.params.id), userId: req.user.id });
    res.redirect(`/claims/${req.params.id}?saved=1`);
  } catch (error) {
    res.redirect(`/claims/${req.params.id}?error=${encodeURIComponent(error.message)}`);
  }
});

app.post('/claims/lines/:lineId/reject', requireUser, (req, res) => {
  try {
    const updated = claims.rejectLine(db, {
      lineId: Number(req.params.lineId),
      qty: Number(req.body.qty),
      reason: String(req.body.reason ?? '').trim() || null,
      userId: req.user.id,
    });
    res.redirect(`/claims/${updated.id}?saved=1`);
  } catch (error) {
    const messages = {
      reject_exceeds_line: 'الكمية المرفوضة أكبر من كمية السطر',
      reject_reason_required: 'اكتب سبب الرفض — هو اللي الموزع بيتناقش فيه',
    };
    res.redirect(`/claims?error=${encodeURIComponent(messages[error.message] ?? error.message)}`);
  }
});

app.post('/claims/:id/credit-notes', requireUser, (req, res) => {
  try {
    claims.addCreditNote(db, {
      claimId: Number(req.params.id),
      noteNo: String(req.body.note_no ?? '').trim() || null,
      amountPiasters: Math.round(Number(req.body.amount ?? 0) * 100),
      userId: req.user.id,
    });
    res.redirect(`/claims/${req.params.id}?saved=1`);
  } catch (error) {
    const messages = { credit_note_exceeds_outstanding: 'المبلغ أكبر من المتبقي على المطالبة', credit_note_amount_invalid: 'المبلغ غلط' };
    res.redirect(`/claims/${req.params.id}?error=${encodeURIComponent(messages[error.message] ?? error.message)}`);
  }
});

// What the pharmacy owes each distributor, aged. Payments settle the oldest invoice first, so
// the ageing shows the debt that has been sitting longest instead of flattering the total.
app.get('/dues', requireUser, (req, res) => {
  res.render('dues', { rows: dues.supplierDues(db), buckets: dues.BUCKETS, saved: req.query.saved === '1', error: req.query.error ?? null });
});

app.post('/dues/payments', requireUser, (req, res) => {
  try {
    dues.recordSupplierPayment(db, {
      supplierId: Number(req.body.supplier_id),
      amountPiasters: Math.round(Number(req.body.amount ?? 0) * 100),
      method: String(req.body.method ?? 'bank'),
      note: String(req.body.note ?? '').trim() || null,
      userId: req.user.id,
    });
    res.redirect('/dues?saved=1');
  } catch (error) {
    res.redirect('/dues?error=' + encodeURIComponent(error.message === 'supplier_payment_invalid' ? 'المبلغ غلط' : error.message));
  }
});

// The margin report reads what the till froze: revenue net, cost from the batches that were
// actually taken. It never re-prices a past sale from today's cost.
app.get('/margin', requireUser, (req, res) => {
  const month = String(req.query.month ?? new Date().toISOString().slice(0, 7));
  res.render('margin', { month, report: margin.monthMargin(db, month), items: margin.itemMargins(db, month) });
});

// A pharmacy's catalogue is thousands of items and its shelf is thousands of batches. A page that
// renders all of them is not a list anyone can use, and it is slow enough to feel broken, so both
// screens search first and show the first two hundred matches with the real count beside it.
app.get('/items', requireUser, (req, res) => {
  const q = String(req.query.q ?? '').trim();
  const like = `%${q}%`;
  const items = db
    .prepare(
      `SELECT i.*, COALESCE((SELECT SUM(b.qty_on_hand) FROM batches b WHERE b.item_id = i.id), 0) AS on_hand
         FROM items i
        WHERE ? = '' OR i.name_en LIKE ? OR i.name_ar LIKE ? OR i.barcode LIKE ?
        ORDER BY i.name_en LIMIT 200`
    )
    .all(q, like, like, like);
  const total = db
    .prepare("SELECT COUNT(*) AS n FROM items WHERE ? = '' OR name_en LIKE ? OR name_ar LIKE ? OR barcode LIKE ?")
    .get(q, like, like, like).n;
  res.render('items', { items, q, total });
});


function getSetting(key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

app.get('/register', requireUser, (req, res) => {
  res.render('register', {
    entries: register.listRegister(db),
    summary: register.registerSummary(db),
    unregistered: register.unregisteredExpired(db),
    month: register.currentMonth(),
  });
});

app.post('/register/scan', requireUser, (req, res) => {
  const result = register.scanExpired(db, { userId: req.user.id });
  res.redirect(`/register?registered=${result.registered.length}`);
});

app.post('/register/:id', requireUser, (req, res) => {
  try {
    register.updateEntry(db, Number(req.params.id), {
      stamped: req.body.stamped === 'on' || req.body.stamped === '1',
      location: req.body.location ?? undefined,
      manufacturer: req.body.manufacturer ?? undefined,
      userId: req.user.id,
    });
    res.redirect('/register');
  } catch (error) {
    res.status(400).send(`<p dir="rtl">${error.message}</p><p><a href="/register">رجوع</a></p>`);
  }
});

app.get('/register/export', requireUser, (req, res) => {
  const entries = register.listRegister(db);
  const claimList = claims.claimsForExport(db);
  // Which claim took each register entry's batch. An inspector holding the register asks what
  // happened to these units, and the answer is the claim number, not a note in a drawer.
  const claimByBatch = new Map();
  for (const claim of claimList) {
    for (const line of claim.lines) claimByBatch.set(line.batch_id, claim);
  }
  res.render('register_export', {
    pharmacy: getSetting('pharmacy_name', 'صيدلية'),
    entries: entries.map((entry) => ({ ...entry, claim: claimByBatch.get(entry.batch_id) ?? null })),
    claims: claimList,
    summary: register.registerSummary(db),
    printedAt: new Date().toISOString(),
  });
});

// The count screen's scope picker searches instead of listing the catalogue: a pharmacy with five
// thousand items cannot pick a shelf out of a five thousand row list, and the page took 390ms to
// render it. The chosen items ride in the URL while the user searches, so narrowing the search
// never loses what was already picked.
function countsScreen(req) {
  const open = counts.getOpenCount(db);
  const history = db
    .prepare(
      `SELECT c.*, (SELECT COUNT(*) FROM stock_count_lines l WHERE l.count_id = c.id) AS lines
         FROM stock_counts c ORDER BY c.id DESC LIMIT 30`
    )
    .all();
  const chosen = String(req.query.chosen ?? '')
    .split(',')
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0);
  const chosenItems = chosen.length
    ? db
        .prepare(`SELECT id, name_ar, name_en, barcode FROM items WHERE id IN (${chosen.map(() => '?').join(',')}) ORDER BY name_en`)
        .all(...chosen)
    : [];
  const q = String(req.query.q ?? '').trim();
  const items = q
    ? db
        .prepare(
          `SELECT id, name_ar, name_en, barcode FROM items
            WHERE name_en LIKE ? OR name_ar LIKE ? OR barcode LIKE ?
            ORDER BY name_en LIMIT 100`
        )
        .all(`%${q}%`, `%${q}%`, `%${q}%`)
    : [];
  return { open, history, items, q, chosenItems, chosen: chosenItems.map((item) => item.id).join(','), error: null };
}

app.get('/counts', requireUser, (req, res) => {
  res.render('counts', countsScreen(req));
});

app.post('/counts', requireUser, (req, res) => {
  try {
    const itemIds = [].concat(req.body.item_ids ?? []).map(Number).filter(Boolean);
    const count = counts.startCount(db, {
      userId: req.user.id,
      note: String(req.body.note ?? '').trim() || null,
      scopeType: String(req.body.scope_type ?? 'fast_movers'),
      scopeLabel: req.body.scope_label ?? null,
      itemIds,
    });
    res.redirect(`/counts/${count.id}`);
  } catch (error) {
    res.status(400).render('counts', { ...countsScreen(req), error: error.message });
  }
});

app.get('/counts/:id', requireUser, (req, res) => {
  const count = db.prepare('SELECT * FROM stock_counts WHERE id = ?').get(Number(req.params.id));
  if (!count) return res.status(404).send('not found');
  const query = String(req.query.q ?? '').trim();
  res.render('count', {
    count,
    query,
    results: query ? counts.searchBatches(db, query) : [],
    worksheet: counts.worksheet(db, count.id),
    lines: counts.countLines(db, count.id),
    summary: counts.countSummary(db, count.id),
    causes: counts.CAUSE_OPTIONS,
  });
});

app.post('/counts/:id/lines', requireUser, (req, res) => {
  const countId = Number(req.params.id);
  const back = `/counts/${countId}?q=${encodeURIComponent(String(req.body.q ?? ''))}`;
  try {
    counts.recordCountLine(db, {
      countId,
      batchId: Number(req.body.batch_id),
      countedQty: Number(req.body.counted_qty),
      reason: String(req.body.reason ?? '').trim() || null,
      userId: req.user.id,
    });
    res.redirect(back);
  } catch (error) {
    res.status(400).send(`<p dir="rtl">${error.message}</p><p><a href="${back}">رجوع</a></p>`);
  }
});

app.post('/counts/:id/worksheet', requireUser, (req, res) => {
  const countId = Number(req.params.id);
  try {
    const batchIds = [].concat(req.body.batch_id ?? []);
    const counted = [].concat(req.body.counted ?? []);
    const causesIn = [].concat(req.body.cause ?? []);
    const reasons = [].concat(req.body.reason ?? []);
    const rows = batchIds.map((id, i) => ({ batchId: Number(id), countedQty: counted[i], causeCode: causesIn[i] || null, reason: reasons[i] || null }));
    const result = counts.recordWorksheet(db, { countId, rows, userId: req.user.id });
    res.redirect(`/counts/${countId}?saved=${result.recorded}&skipped=${result.skipped}`);
  } catch (error) {
    res.status(400).send(`<p dir="rtl">${error.message}</p><p><a href="/counts/${countId}">رجوع</a></p>`);
  }
});

app.post('/counts/:id/cancel', requireUser, (req, res) => {
  const countId = Number(req.params.id);
  try {
    counts.cancelCount(db, { countId, userId: req.user.id, note: String(req.body.note ?? '').trim() || null });
    res.redirect('/counts');
  } catch (error) {
    res.status(400).send(`<p dir="rtl">${error.message}</p><p><a href="/counts/${countId}">رجوع</a></p>`);
  }
});

app.post('/counts/:id/close', requireUser, (req, res) => {
  const countId = Number(req.params.id);
  try {
    const result = counts.closeCount(db, { countId, userId: req.user.id });
    res.render('count_closed', { result, summary: counts.countSummary(db, countId) });
  } catch (error) {
    res.status(400).send(`<p dir="rtl">${error.message}</p><p><a href="/counts/${countId}">رجوع</a></p>`);
  }
});

app.get('/counts/:id/report', requireUser, (req, res) => {
  try {
    const report = counts.shortageReport(db, Number(req.params.id));
    const counter = report.count.user_id ? db.prepare('SELECT name, role FROM users WHERE id = ?').get(report.count.user_id) : null;
    res.render('count_report', { report, pharmacy: getSetting('pharmacy_name', 'صيدلية'), money: formatPiasters, counter });
  } catch (error) {
    res.status(404).send(`<p dir="rtl">${error.message}</p>`);
  }
});

app.post('/counts/:id/decision', requireUser, (req, res) => {
  const countId = Number(req.params.id);
  if (req.user.role !== 'owner') return res.status(403).send('<p dir="rtl">القرار لصاحب الصيدلية فقط</p>');
  try {
    counts.decide(db, { countId, decision: String(req.body.decision), note: String(req.body.note ?? '').trim() || null, userId: req.user.id });
    res.redirect(`/counts/${countId}/report`);
  } catch (error) {
    res.status(400).send(`<p dir="rtl">${error.message}</p><p><a href="/counts/${countId}/report">رجوع</a></p>`);
  }
});

app.get('/settings', requireUser, (req, res) => {
  res.render('settings', { receipt: receipt.readReceiptSettings(db), holdHours: holds.holdHours(db), emailTo: getSetting('reorder_email_to', ''), saved: req.query.saved === '1', error: null });
});

app.post('/settings', requireUser, (req, res) => {
  if (req.user.role !== 'owner') return res.status(403).render('settings', { receipt: receipt.readReceiptSettings(db), holdHours: holds.holdHours(db), emailTo: getSetting('reorder_email_to', ''), saved: false, error: 'الإعدادات لصاحب الصيدلية فقط' });
  const name = String(req.body.pharmacy_name ?? '').trim();
  if (!name) return res.status(400).render('settings', { pharmacy: getSetting('pharmacy_name', 'صيدلية'), holdHours: holds.holdHours(db), saved: false, error: 'الاسم مطلوب' });
  const hours = Number(req.body.hold_hours ?? 24);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 720) return res.status(400).render('settings', { receipt: receipt.readReceiptSettings(db), holdHours: holds.holdHours(db), saved: false, error: 'مدة الحجز لازم تكون بين ساعة و٧٢٠ ساعة' });
  try {
    receipt.saveReceiptSettings(db, { userId: req.user.id, input: req.body });
  } catch (error) {
    const messages = {
      paper_width_invalid: 'عرض الورق لازم يكون ٥٨ أو ٨٠ مم',
      pharmacy_name_required: 'الاسم مطلوب',
      logo_must_be_an_image: 'اللوجو لازم يكون صورة',
      logo_too_large: 'اللوجو كبير أوي، خليه أصغر من ٣٠٠ كيلوبايت',
    };
    return res.status(400).render('settings', { receipt: receipt.readReceiptSettings(db), holdHours: holds.holdHours(db), emailTo: getSetting('reorder_email_to', ''), saved: false, error: messages[error.message] ?? error.message });
  }
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run('hold_hours', String(hours));
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run('reorder_email_to', String(req.body.reorder_email_to ?? '').trim());
  res.redirect('/settings?saved=1');
});

const port = Number(process.env.PORT ?? 3000);
if (require.main === module) {
  app.listen(port, () => console.log(`صيدلية on http://localhost:${port}`));
}

module.exports = { app, db };
