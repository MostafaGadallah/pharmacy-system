'use strict';

// All money in this system is an integer number of piasters. 12.50 EGP is 1250.

function parseMoneyToPiasters(input) {
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) throw new Error('money_not_finite');
    return Math.round(input * 100);
  }
  const text = String(input ?? '').trim().replace(/,/g, '');
  if (text === '') throw new Error('money_empty');
  if (!/^-?\d+(\.\d{1,2})?$/.test(text)) throw new Error(`money_malformed:${text}`);
  const negative = text.startsWith('-');
  const [whole, frac = ''] = text.replace('-', '').split('.');
  const value = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  return negative ? -value : value;
}

function formatPiasters(piasters) {
  const n = Number(piasters);
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

// Split `total` across `weights` so the parts are integers and sum to `total` exactly.
// Largest remainder: floor everything, then hand the leftover piasters to the biggest fractions.
function allocateProRata(total, weights) {
  if (!Number.isInteger(total) || total < 0) throw new Error('allocate_total_invalid');
  if (!Array.isArray(weights) || weights.length === 0) throw new Error('allocate_weights_empty');
  if (weights.some((w) => !Number.isInteger(w) || w < 0)) throw new Error('allocate_weight_invalid');
  const sum = weights.reduce((a, b) => a + b, 0);
  if (total === 0) return weights.map(() => 0);
  if (sum === 0) throw new Error('allocate_weights_zero');

  const parts = weights.map((w) => Math.floor((total * w) / sum));
  const remainders = weights.map((w, i) => ({ i, rem: (total * w) % sum }));
  let left = total - parts.reduce((a, b) => a + b, 0);
  remainders.sort((a, b) => b.rem - a.rem || a.i - b.i);
  for (let k = 0; k < remainders.length && left > 0; k += 1) {
    parts[remainders[k].i] += 1;
    left -= 1;
  }
  return parts;
}

module.exports = { parseMoneyToPiasters, formatPiasters, allocateProRata };
