'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { open } = require('./db');

const DIR = path.join(__dirname, '..', 'migrations');

function migrate(db) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL) STRICT');
  const applied = new Set(db.prepare('SELECT name FROM schema_migrations').all().map((r) => r.name));
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.sql')).sort();
  const record = db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)');
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(DIR, file), 'utf8');
    db.transaction(() => {
      db.exec(sql);
      record.run(file, new Date().toISOString());
    })();
  }
  return files.filter((f) => !applied.has(f));
}

if (require.main === module) {
  const db = open();
  const ran = migrate(db);
  console.log(ran.length ? `applied: ${ran.join(', ')}` : 'already up to date');
  db.close();
}

module.exports = { migrate };
