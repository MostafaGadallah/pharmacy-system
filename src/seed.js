'use strict';

const { open } = require('./db');
const { migrate } = require('./migrate');
const { hashPin } = require('./auth');

const at = new Date().toISOString();

function seed(db) {
  const users = [
    { name: 'صاحب الصيدلية', role: 'owner', staff_code: '1001', pin: '1234' },
    { name: 'صيدلي الوردية', role: 'pharmacist', staff_code: '1002', pin: '2345' },
    { name: 'مسؤول المشتريات', role: 'purchasing', staff_code: '1003', pin: '3456' },
  ];
  const insertUser = db.prepare(
    'INSERT OR IGNORE INTO users (name, role, staff_code, pin_hash, active, created_at) VALUES (?, ?, ?, ?, 1, ?)'
  );
  for (const user of users) insertUser.run(user.name, user.role, user.staff_code, hashPin(user.pin), at);

  const insertSupplier = db.prepare(
    'INSERT OR IGNORE INTO suppliers (name, code, return_window_days, requires_original_invoice, terms_note, created_at) VALUES (?, ?, ?, 1, ?, ?)'
  );
  insertSupplier.run('شركة توزيع النيل', 'NILE', 90, 'مرتجع قبل الانتهاء بـ 3 شهور، بفاتورة', at);
  insertSupplier.run('المتحدة للأدوية', 'UNITED', 60, 'مرتجع قبل الانتهاء بشهرين', at);

  return { users: users.length, suppliers: 2 };
}

if (require.main === module) {
  const db = open();
  migrate(db);
  const result = seed(db);
  console.log('seeded', JSON.stringify(result));
  console.log('staff codes: 1001/1234 owner, 1002/2345 pharmacist, 1003/3456 purchasing');
  db.close();
}

module.exports = { seed };
