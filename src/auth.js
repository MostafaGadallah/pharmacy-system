'use strict';

const crypto = require('node:crypto');

function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPin(pin, stored) {
  const [scheme, salt, hash] = String(stored ?? '').split('$');
  if (scheme !== 'scrypt' || !salt || !hash) return false;
  const candidate = crypto.scryptSync(String(pin), salt, 32);
  const expected = Buffer.from(hash, 'hex');
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected);
}

// Sessions live in memory: this is one laptop on one counter. A restart logs everyone out,
// which is the right trade until phase 2 adds a session table.
const sessions = new Map();

function createSession(userId) {
  const sid = crypto.randomBytes(24).toString('hex');
  sessions.set(sid, { userId, at: Date.now() });
  return sid;
}

function readSession(sid) {
  return sid ? sessions.get(sid) ?? null : null;
}

function destroySession(sid) {
  if (sid) sessions.delete(sid);
}

module.exports = { hashPin, verifyPin, createSession, readSession, destroySession };
