'use strict';

// One seam for turning a supplier's paper into lines this system can post.
//
// Every source goes through `extract`: a provider takes the raw material (text today, a photo
// later) and returns lines with a confidence each. Nothing here decides what to believe: the
// matching screen shows the lines with their confidence to a person, and nothing becomes an
// invoice until that person has looked at every line. Confidence orders the work and flags the
// doubtful lines; it never stands in for a human.
//
// A provider is registered with `register(name, fn)` and must return:
//   { lines: [{ code, name, qty, bonus, price, discount, batch, expiry, confidence, missing }],
//     warnings: [string] }
// where `confidence` is 0..1 for that line and `missing` names the fields the provider could not
// find. A provider that cannot read something returns a line with confidence 0 and the reason in
// `missing`, never a guess.
//
// Only the `paste` provider ships today. It parses text a person pasted or typed, deterministically.
// No model provider is registered and none is called: picking one, and paying for it, is a
// decision for the owner, and a stub that looks like it reads a photo would be worse than none.

const REVIEW_THRESHOLD = 0.7;

const PROVIDERS = new Map();

function register(name, fn) {
  if (typeof name !== 'string' || !name.trim()) throw new Error('provider_name_invalid');
  if (typeof fn !== 'function') throw new Error('provider_invalid');
  PROVIDERS.set(name, fn);
  return name;
}

function providers() {
  return [...PROVIDERS.keys()];
}

function extract({ provider = 'paste', text = '', supplierId = null }) {
  const fn = PROVIDERS.get(String(provider));
  if (!fn) throw new Error('provider_unknown');
  const result = fn({ text: String(text ?? ''), supplierId });
  const lines = (result.lines ?? []).map((line, index) => normaliseLine(line, index + 1));
  return {
    provider,
    lines,
    warnings: result.warnings ?? [],
    needsReview: lines.filter((line) => line.confidence < REVIEW_THRESHOLD).length,
  };
}

const EXPIRY = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONEY = /^-?\d+(?:[.,]\d{1,2})?$/;
const COUNT = /^\d+$/;

function toPiasters(value) {
  const text = String(value ?? '').trim().replace(/,/g, '');
  if (!MONEY.test(text)) return null;
  const negative = text.startsWith('-');
  const [whole, frac = ''] = text.replace('-', '').split('.');
  const piasters = Number(whole) * 100 + Number(frac.padEnd(2, '0').slice(0, 2));
  return negative ? -piasters : piasters;
}

function normaliseLine(line, no) {
  const missing = [...new Set([...(line.missing ?? [])])];
  const qty = Number.isInteger(line.qty) && line.qty > 0 ? line.qty : null;
  if (qty === null) missing.push('qty');
  const price = Number.isInteger(line.pricePiasters) ? line.pricePiasters : null;
  if (price === null) missing.push('price');
  if (!line.code && !line.name) missing.push('name');
  if (!line.batch) missing.push('batch');
  if (!line.expiry || !EXPIRY.test(String(line.expiry))) missing.push('expiry');
  const confidence = Math.max(0, Math.min(1, Number(line.confidence ?? 0)));
  return {
    no,
    // The line exactly as the distributor sent it, so a reviewer compares against the paper
    // rather than trusting a percentage that only says the columns were read.
    raw: line.raw ?? null,
    code: line.code ?? null,
    name: line.name ?? null,
    qty,
    bonus: Number.isInteger(line.bonus) && line.bonus >= 0 ? line.bonus : 0,
    pricePiasters: price,
    discountPiasters: Number.isInteger(line.discountPiasters) ? line.discountPiasters : 0,
    batch: line.batch ?? null,
    expiry: line.expiry ?? null,
    confidence,
    needsReview: confidence < REVIEW_THRESHOLD || missing.length > 0,
    missing: [...new Set(missing)],
  };
}

// The paste provider reads one line per row, columns separated by a tab or by two or more spaces.
// It knows three shapes and says so: eight columns with a line discount, seven without, and six
// where the price stands in for both. Anything else is read loosely at low confidence, and a row
// it cannot read at all comes back at 0 so the screen makes a person look at it.
function pasteProvider({ text }) {
  const warnings = [];
  const lines = [];
  const rows = String(text ?? '').split(/\r?\n/);
  for (const row of rows) {
    const trimmed = row.trim();
    if (!trimmed) continue;
    if (/^(invoice|فاتورة|date|تاريخ|total|إجمالي|supplier|المورد)\b/i.test(trimmed)) {
      warnings.push(`header row skipped: ${trimmed.slice(0, 40)}`);
      continue;
    }
    lines.push({ ...readRow(trimmed), raw: trimmed });
  }
  if (lines.length === 0) warnings.push('no lines found in the pasted text');
  return { lines, warnings };
}

function readRow(row) {
  const cells = row.split(/\t|\s{2,}/).map((cell) => cell.trim()).filter(Boolean);
  const expiry = cells.length ? cells[cells.length - 1] : '';
  const shaped = EXPIRY.test(expiry);

  if (shaped && cells.length === 8) {
    const [code, name, qty, bonus, price, discount, batch] = cells;
    return {
      code, name,
      qty: COUNT.test(qty) ? Number(qty) : null,
      bonus: COUNT.test(bonus) ? Number(bonus) : 0,
      pricePiasters: toPiasters(price),
      discountPiasters: toPiasters(discount) ?? 0,
      batch, expiry, confidence: 0.95, missing: [],
    };
  }
  if (shaped && cells.length === 7) {
    const [code, name, qty, bonus, price, batch] = cells;
    return {
      code, name,
      qty: COUNT.test(qty) ? Number(qty) : null,
      bonus: COUNT.test(bonus) ? Number(bonus) : 0,
      pricePiasters: toPiasters(price),
      batch, expiry, confidence: 0.85, missing: ['discount'],
    };
  }
  if (shaped && cells.length === 6) {
    const [code, name, qty, price, batch] = cells;
    return {
      code, name,
      qty: COUNT.test(qty) ? Number(qty) : null,
      pricePiasters: toPiasters(price),
      batch, expiry, confidence: 0.8, missing: ['bonus', 'discount'],
    };
  }

  // Loose read: a row that does not fit a known shape. It keeps whatever it can recognise and
  // says plainly what it could not, so a person decides instead of the parser guessing.
  const missing = [];
  const looseExpiry = cells.find((cell) => EXPIRY.test(cell)) ?? null;
  if (!looseExpiry) missing.push('expiry');
  const numbers = cells.filter((cell) => COUNT.test(cell) || MONEY.test(cell));
  const words = cells.filter((cell) => !COUNT.test(cell) && !MONEY.test(cell) && cell !== looseExpiry);
  const code = words.length > 1 && /^[A-Z0-9-]{3,}$/i.test(words[0]) ? words[0] : null;
  const name = (code ? words.slice(1) : words).join(' ') || null;
  const qty = numbers.find((n) => COUNT.test(n)) ?? null;
  const money = numbers.filter((n) => MONEY.test(n) && !COUNT.test(n));
  return {
    code,
    name,
    qty: qty ? Number(qty) : null,
    pricePiasters: money.length ? toPiasters(money[money.length - 1]) : null,
    batch: null,
    expiry: looseExpiry,
    confidence: 0.3,
    missing: [...missing, 'batch', 'column layout not recognised'],
  };
}

register('paste', pasteProvider);

module.exports = { register, providers, extract, REVIEW_THRESHOLD, toPiasters };
