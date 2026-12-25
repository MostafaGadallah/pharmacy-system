'use strict';

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const DEFAULT_FILE = path.join(__dirname, '..', 'data', 'pharmacy.db');

function open(file = process.env.DB_FILE || DEFAULT_FILE) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  return db;
}

// Every write that touches stock goes through an IMMEDIATE transaction: one writer,
// no upgrade deadlocks, and the read that decides the write sees the same state the write acts on.
function immediate(db, fn) {
  return db.transaction(fn).immediate();
}

function audit(db, { userId = null, action, entity, entityId = null, before = null, after = null }) {
  db.prepare(
    'INSERT INTO audit_log (at, user_id, action, entity, entity_id, before_json, after_json) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(
    new Date().toISOString(),
    userId,
    action,
    entity,
    entityId === null ? null : String(entityId),
    before === null ? null : JSON.stringify(before),
    after === null ? null : JSON.stringify(after)
  );
}

module.exports = { open, immediate, audit, DEFAULT_FILE };
