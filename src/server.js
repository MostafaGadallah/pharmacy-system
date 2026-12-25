'use strict';

const path = require('node:path');
const express = require('express');
const { open, audit } = require('./db');
const { migrate } = require('./migrate');
const { seed } = require('./seed');
const { ingestInvoice } = require('./services/invoices');
const { report: driftReport } = require('./services/recompute');
const { parseMoneyToPiasters, formatPiasters } = require('./domain/money');
const auth = require('./auth');

const db = open();
migrate(db);
if (db.prepare('SELECT COUNT(*) AS n FROM users').get().n === 0) seed(db);

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, '..', 'views'));
app.use(express.urlencoded({ extended: false }));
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
  next();
});

function requireUser(req, res, next) {
  if (!req.user) return res.redirect('/login');
  next();
}

app.get('/login', (req, res) => res.render('login', { error: null }));

app.post('/login', (req, res) => {
  const user = db.prepare('SELECT * FROM users WHERE staff_code = ? AND active = 1').get(String(req.body.staff_code ?? ''));
  if (!user || !auth.verifyPin(req.body.pin ?? '', user.pin_hash)) {
    return res.status(401).render('login', { error: 'الكود أو الرقم السري غلط' });
  }
  const sid = auth.createSession(user.id);
  res.setHeader('Set-Cookie', `sid=${sid}; HttpOnly; SameSite=Lax; Path=/`);
  res.redirect('/');
});

app.post('/logout', (req, res) => {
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
  };
  const stock = db
    .prepare('SELECT COALESCE(SUM(qty_on_hand * unit_cost_piasters + cost_remainder_piasters), 0) AS v FROM batches WHERE qty_on_hand > 0')
    .get().v;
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
  res.render('dashboard', { counts, stock, invoices, expiring, drift });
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
  const batches = db
    .prepare(
      `SELECT b.*, i.name_en, i.name_ar, s.name AS supplier
         FROM batches b JOIN items i ON i.id = b.item_id JOIN suppliers s ON s.id = b.supplier_id
        ORDER BY b.expiry_month ASC, b.received_at ASC, b.id ASC`
    )
    .all();
  res.render('batches', { batches });
});

app.get('/items', requireUser, (req, res) => {
  const items = db
    .prepare(
      `SELECT i.*, COALESCE(SUM(b.qty_on_hand), 0) AS on_hand
         FROM items i LEFT JOIN batches b ON b.item_id = i.id
        GROUP BY i.id ORDER BY i.name_en`
    )
    .all();
  res.render('items', { items });
});

const port = Number(process.env.PORT ?? 3000);
if (require.main === module) {
  app.listen(port, () => console.log(`صيدلية on http://localhost:${port}`));
}

module.exports = { app, db };
