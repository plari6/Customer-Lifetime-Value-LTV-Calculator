// @ts-check
/**
 * Synthetic store: realistic purchase history for demos and tests (no client data needed).
 * Customers follow the same buy/churn process the model assumes, with personas that
 * produce clear VIPs, loyal regulars, one-time buyers and lapsed customers.
 * All emails use example.com (reserved, never delivered).
 */
import { writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { rng } from './model/random.js';

const FIRST = ['Amira', 'Liam', 'Sofia', 'Noah', 'Yara', 'Lucas', 'Lina', 'Omar', 'Emma', 'Adam', 'Maya', 'Karim', 'Nora', 'Elias', 'Zara', 'Leo', 'Hana', 'Sami', 'Ines', 'Jonas', 'Layla', 'Felix', 'Mila', 'Rami', 'Clara', 'Theo', 'Salma', 'Hugo', 'Dina', 'Malik'];
const LAST = ['Haddad', 'Novak', 'Rossi', 'Berg', 'Nasser', 'Silva', 'Meyer', 'Khalil', 'Laurent', 'Costa', 'Weber', 'Saleh', 'Moreau', 'Jansen', 'Farah', 'Larsen', 'Ortiz', 'Aziz', 'Dubois', 'Keller'];
const COUNTRIES = ['US', 'US', 'US', 'GB', 'DE', 'FR', 'AE', 'SA', 'CA', 'NL'];
const CHANNELS = ['online_store', 'online_store', 'online_store', 'instagram', 'google_ads', 'email', 'marketplace'];

const PERSONAS = [
  // share, purchase rate (orders/week) gamma(shape, mean), churn prob per order, mean order value
  { share: 0.06, rateMean: 0.35, rateShape: 4, churn: 0.03, aov: 115 }, // whales
  { share: 0.22, rateMean: 0.09, rateShape: 2, churn: 0.10, aov: 95 },  // regulars
  { share: 0.42, rateMean: 0.03, rateShape: 1.2, churn: 0.45, aov: 80 }, // occasional
  { share: 0.30, rateMean: 0.02, rateShape: 1, churn: 0.85, aov: 70 },  // one-and-done
];

/**
 * @param {{ customers?: number, months?: number, seed?: number, asOf?: Date }} [opts]
 * @returns {Record<string, string | number>[]}
 */
export function generateOrders({ customers = 1500, months = 24, seed = 42, asOf = new Date() } = {}) {
  const R = rng(seed);
  const end = asOf.getTime();
  const start = end - months * 30.44 * 86_400_000;
  const WEEK = 7 * 86_400_000;
  /** @type {Record<string, string | number>[]} */
  const rows = [];
  let orderNo = 10000;
  for (let i = 0; i < customers; i++) {
    let u = R.next();
    let persona = PERSONAS[PERSONAS.length - 1];
    for (const p of PERSONAS) { if (u < p.share) { persona = p; break; } u -= p.share; }
    const first = R.pick(FIRST), last = R.pick(LAST);
    const id = `C${String(i + 1).padStart(5, '0')}`;
    const email = `${first}.${last}.${i + 1}@example.com`.toLowerCase();
    const country = R.pick(COUNTRIES);
    const rate = R.gamma(persona.rateShape, persona.rateMean / persona.rateShape);
    const custAov = persona.aov * Math.exp(R.normal() * 0.35);
    // acquisition spread over the window, slightly growing over time
    let t = start + Math.pow(R.next(), 0.8) * (end - start);
    const currency = country === 'DE' || country === 'FR' || country === 'NL' ? (R.next() < 0.5 ? 'EUR' : 'USD') : 'USD';
    for (;;) {
      const amountUsd = Math.max(8, custAov * Math.exp(R.normal() * 0.3));
      const amount = currency === 'EUR' ? amountUsd / 1.08 : amountUsd;
      const roll = R.next();
      const status = roll < 0.02 ? 'cancelled' : roll < 0.045 ? 'refunded' : roll < 0.06 ? 'partially_refunded' : 'paid';
      const refunded = status === 'refunded' ? amount : status === 'partially_refunded' ? amount * 0.3 : 0;
      rows.push({
        order_id: `#${orderNo++}`,
        customer_id: id,
        email,
        name: `${first} ${last}`,
        order_date: new Date(t).toISOString().replace('.000Z', 'Z'),
        amount: amount.toFixed(2),
        currency,
        status,
        refunded_amount: refunded.toFixed(2),
        country,
        channel: R.pick(CHANNELS),
      });
      if (R.next() < persona.churn) break;
      t += R.exponential(Math.max(rate, 1e-4)) * WEEK + 86_400_000;
      if (t > end) break;
    }
  }
  rows.sort((a, b) => String(a.order_date).localeCompare(String(b.order_date)));
  return rows;
}

/** @param {Record<string, string | number>[]} rows */
export function toCsv(rows) {
  if (!rows.length) return '';
  const headers = Object.keys(rows[0]);
  const esc = (/** @type {unknown} */ v) => {
    const s = String(v ?? '');
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [headers.join(','), ...rows.map((r) => headers.map((h) => esc(r[h])).join(','))].join('\n') + '\n';
}

/**
 * @param {string} file
 * @param {Parameters<typeof generateOrders>[0]} [opts]
 */
export async function writeDemoCsv(file, opts) {
  const rows = generateOrders(opts);
  await mkdir(path.dirname(path.resolve(file)), { recursive: true });
  await writeFile(file, toCsv(rows));
  return rows.length;
}
