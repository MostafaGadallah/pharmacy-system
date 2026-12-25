'use strict';

function openShift(db, userId) {
  const at = new Date().toISOString();
  const existing = db.prepare('SELECT * FROM shifts WHERE user_id = ? AND closed_at IS NULL').get(userId);
  if (existing) return existing;
  const info = db.prepare('INSERT INTO shifts (user_id, opened_at) VALUES (?, ?)').run(userId, at);
  return db.prepare('SELECT * FROM shifts WHERE id = ?').get(info.lastInsertRowid);
}

function closeShift(db, shiftId) {
  db.prepare('UPDATE shifts SET closed_at = ? WHERE id = ? AND closed_at IS NULL').run(new Date().toISOString(), shiftId);
}

module.exports = { openShift, closeShift };
