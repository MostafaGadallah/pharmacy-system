'use strict';

// Matching a parsed line to an item. It suggests, and only suggests: the screen shows what it
// found and why, and a person either accepts the suggestion or picks another item. It never
// creates an item, because two distributors name the same product differently and the same name
// can be two products, so an exact string match is evidence, not a decision.

function bySupplierCode(db, supplierId, code) {
  if (!code) return null;
  return db
    .prepare(
      `SELECT i.* FROM supplier_item_codes c JOIN items i ON i.id = c.item_id
        WHERE c.supplier_id = ? AND c.supplier_code = ?`
    )
    .get(Number(supplierId), String(code)) ?? null;
}

function byBarcode(db, code) {
  if (!code) return null;
  return db.prepare('SELECT * FROM items WHERE barcode = ?').get(String(code)) ?? null;
}

function byExactName(db, name) {
  if (!name) return null;
  return db.prepare('SELECT * FROM items WHERE lower(name_en) = lower(?)').get(String(name).trim()) ?? null;
}

// A short list to choose from when nothing matched exactly: name fragments first, then the same
// supplier's other codes, so the screen can offer something better than an empty box.
function candidates(db, supplierId, line, limit = 5) {
  const name = String(line.name ?? '').trim();
  const tokens = name.split(/\s+/).filter((t) => t.length >= 3).slice(0, 3);
  const found = new Map();
  for (const token of tokens) {
    const rows = db
      .prepare('SELECT * FROM items WHERE lower(name_en) LIKE ? OR name_ar LIKE ? LIMIT ?')
      .all(`%${token.toLowerCase()}%`, `%${token}%`, limit);
    for (const row of rows) found.set(row.id, row);
  }
  if (found.size === 0) {
    const rows = db
      .prepare(
        `SELECT i.* FROM supplier_item_codes c JOIN items i ON i.id = c.item_id
          WHERE c.supplier_id = ? ORDER BY i.name_en LIMIT ?`
      )
      .all(Number(supplierId), limit);
    for (const row of rows) found.set(row.id, row);
  }
  // Closest first: more shared words beats fewer, and a name that starts with the same word
  // beats one that merely contains it somewhere.
  const words = new Set(tokens.map((t) => t.toLowerCase()));
  const scored = [...found.values()].map((item) => {
    const name = String(item.name_en ?? '').toLowerCase();
    let score = 0;
    for (const word of words) if (name.includes(word)) score += 2;
    if (tokens.length && name.startsWith(tokens[0].toLowerCase())) score += 1;
    return { item, score };
  });
  scored.sort((a, b) => b.score - a.score || String(a.item.name_en).localeCompare(String(b.item.name_en)));
  return scored.slice(0, limit).map((row) => row.item);
}

function matchLine(db, supplierId, line) {
  const byCode = bySupplierCode(db, supplierId, line.code);
  if (byCode) return { item: byCode, by: 'supplier_code', candidates: [] };
  const byScan = byBarcode(db, line.code);
  if (byScan) return { item: byScan, by: 'barcode', candidates: [] };
  const byName = byExactName(db, line.name);
  if (byName) return { item: byName, by: 'name', candidates: [] };
  return { item: null, by: null, candidates: candidates(db, supplierId, line) };
}

function matchLines(db, supplierId, lines) {
  return lines.map((line) => ({ ...line, match: matchLine(db, supplierId, line) }));
}

module.exports = { matchLine, matchLines, candidates };
