'use strict';

// Every page, loaded once, against a database built the way a pharmacy's would be on its first
// day. Templates fail in ways unit tests cannot see — a variable a route forgot to pass, a filter
// that throws on an empty table — and those failures are only visible when the page renders.
//
// This is a smoke test, not a substitute for the tests that check the numbers: it proves the
// pages answer, not that they answer correctly.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DB_FILE = path.join('/tmp', `routes-smoke-${process.pid}.db`);

test('every page answers for a signed-in user, on an empty day and a day with data', async (t) => {
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_FILE + suffix, { force: true });
  process.env.DB_FILE = DB_FILE;
  const { app, db } = require('../src/server');
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(() => {
    server.close();
    db.close();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(DB_FILE + suffix, { force: true });
  });

  // sign in the way a person does
  const login = await fetch(`${base}/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ staff_code: '1001', pin: '1234' }),
    redirect: 'manual',
  });
  assert.equal(login.status, 302);
  const cookie = (login.headers.get('set-cookie') ?? '').split(';')[0];
  assert.match(cookie, /^sid=/);

  const pages = [
    '/', '/till', '/holds', '/sales', '/customers', '/invoices', '/invoices/new',
    '/invoices/extract', '/items', '/batches', '/reorder', '/claims', '/claims/new?supplier_id=1',
    '/dues', '/margin', '/register', '/register/export', '/counts', '/settings',
    '/suppliers/1/codes', '/suppliers/1/codes?q=item',
  ];
  for (const page of pages) {
    const response = await fetch(base + page, { headers: { cookie }, redirect: 'manual' });
    const body = await response.text();
    assert.equal(response.status, 200, `${page} answered ${response.status}`);
    assert.ok(!/ReferenceError|is not defined|Cannot read propert/i.test(body), `${page} rendered a broken template`);
    assert.ok(body.length > 200, `${page} rendered almost nothing`);
  }

  // The same pages again with data behind them: an empty table can hide a template bug that a
  // populated one shows, and the other way round.
  const { ingestInvoice } = require('../src/services/invoices');
  const { recordSale } = require('../src/services/sales');
  const supplier = db.prepare("SELECT * FROM suppliers WHERE code = 'NILE'").get();
  ingestInvoice(db, {
    supplierId: supplier.id,
    invoiceNo: 'SMOKE-1',
    invoiceDate: new Date().toISOString().slice(0, 10),
    headerDiscountPiasters: 0,
    lines: [{ supplierCode: 'SM-1', nameEn: 'SMOKE ITEM', qty: 10, bonusQty: 0, unitPricePiasters: 2000, lineDiscountPiasters: 0, batchNo: 'SM-LOT', expiryMonth: '2027-12' }],
    source: 'manual',
    userId: 1,
  });
  const item = db.prepare("SELECT * FROM items WHERE name_en = 'SMOKE ITEM'").get();
  db.prepare('UPDATE items SET default_price_piasters = 4000 WHERE id = ?').run(item.id);
  const customer = db.prepare("INSERT INTO customers (name, phone, created_at) VALUES ('عميل', '01000000009', ?)").run(new Date().toISOString());
  recordSale(db, { lines: [{ itemId: item.id, qty: 2 }], source: 'walk_in', paymentMethod: 'credit', customerId: Number(customer.lastInsertRowid), paidNowPiasters: 3000, userId: 1 });
  db.prepare("INSERT INTO shifts (opened_at, user_id) VALUES (?, 1)").run(new Date().toISOString());

  const withData = ['/', '/till', '/sales', '/sales/1', '/sales/1/receipt', '/customers', '/customers/1/ledger', '/customers/1/statement', '/invoices', '/invoices/1', '/batches', '/reorder', '/claims', '/dues', '/margin', '/register', '/register/export', '/items'];
  for (const page of withData) {
    const response = await fetch(base + page, { headers: { cookie }, redirect: 'manual' });
    const body = await response.text();
    assert.equal(response.status, 200, `${page} with data answered ${response.status}`);
    assert.ok(!/ReferenceError|is not defined|Cannot read propert/i.test(body), `${page} with data rendered a broken template`);
  }
});
