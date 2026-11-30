// @ts-check
/**
 * Streamed CSV import: sniff delimiter, detect the export format, normalize every row,
 * merge line-item rows into one order (Shopify writes one row per line item).
 */
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { parse } from 'csv-parse';
import { normalizeRow, resolveMapping, round2 } from './normalize.js';

/** @param {string} file */
async function sniffDelimiter(file) {
  const fh = await open(file, 'r');
  try {
    const { buffer, bytesRead } = await fh.read(Buffer.alloc(8192), 0, 8192, 0);
    const firstLine = buffer.subarray(0, bytesRead).toString('utf8').split(/\r?\n/)[0] ?? '';
    const counts = [',', ';', '\t', '|'].map((d) => /** @type {[string, number]} */ ([d, firstLine.split(d).length - 1]));
    counts.sort((a, b) => b[1] - a[1]);
    return counts[0][1] > 0 ? counts[0][0] : ',';
  } finally {
    await fh.close();
  }
}

/**
 * @param {AsyncIterable<Record<string, unknown>> | Iterable<Record<string, unknown>>} records
 * @param {string[]} headers
 * @param {object} opts
 * @param {string} [opts.preset]
 * @param {Record<string, string>} [opts.overrides]
 * @param {string} opts.baseCurrency
 * @param {Record<string, number>} opts.fxRates
 * @param {'auto'|'dmy'|'mdy'} [opts.dateFormat]
 * @param {string} [opts.source]
 */
export async function normalizeRecords(records, headers, opts) {
  const { preset, mapping } = resolveMapping(headers, { preset: opts.preset, overrides: opts.overrides });
  const missing = ['order_date', 'amount'].filter((f) => !mapping[f]);
  if (missing.length) {
    throw new Error(`Could not find column(s) for ${missing.join(', ')}. Headers: ${headers.join(', ')}. Use --map ${missing[0]}="Your Column".`);
  }
  if (!mapping.customer_id && !mapping.email && !mapping.name) {
    throw new Error(`Could not find a customer column (customer id, email or name). Headers: ${headers.join(', ')}. Use --map email="Your Column".`);
  }
  const source = opts.source || (preset === 'generic' ? 'csv' : preset);
  /** @type {Map<string, import('./normalize.js').CleanOrder>} */
  const orders = new Map();
  /** @type {{ line: number, reason: string }[]} */
  const skipped = [];
  let rows = 0;
  let merged = 0;
  for await (const row of records) {
    rows += 1;
    const amountCell = mapping.amount ? String(row[mapping.amount] ?? '').trim() : '';
    const idCell = mapping.order_id ? String(row[mapping.order_id] ?? '').trim() : '';
    const existing = idCell ? orders.get(`${source}:${idCell}`) : undefined;
    if (existing && !amountCell) { merged += 1; continue; } // line-item continuation row
    const r = normalizeRow(row, mapping, { ...opts, source });
    if (!r.ok) { skipped.push({ line: rows + 1, reason: r.reason }); continue; }
    const prev = orders.get(r.order.orderId);
    if (prev) {
      // same order on several lines with amounts -> line items: add them up
      prev.amount = round2(prev.amount + r.order.amount);
      prev.refundedAmount = round2(prev.refundedAmount + r.order.refundedAmount);
      prev.originalAmount += r.order.originalAmount;
      merged += 1;
      continue;
    }
    orders.set(r.order.orderId, r.order);
  }
  return { preset, mapping, source, rows, merged, orders: [...orders.values()], skipped };
}

/**
 * @param {string} file
 * @param {Omit<Parameters<typeof normalizeRecords>[2], never>} opts
 */
export async function readOrdersCsv(file, opts) {
  const delimiter = await sniffDelimiter(file);
  /** @type {string[]} */
  let headers = [];
  const parser = createReadStream(file).pipe(parse({
    delimiter,
    bom: true,
    columns: (h) => { headers = h.map((/** @type {string} */ x) => x.trim()); return headers; },
    skip_empty_lines: true,
    relax_column_count: true,
    relax_quotes: true,
    trim: true,
  }));
  // Pull the first record so the header callback has run before mapping.
  const it = parser[Symbol.asyncIterator]();
  const first = await it.next();
  if (first.done) return { preset: 'generic', mapping: {}, source: opts.source ?? 'csv', rows: 0, merged: 0, orders: [], skipped: [], delimiter };
  async function* all() { yield first.value; for (;;) { const n = await it.next(); if (n.done) return; yield n.value; } }
  const out = await normalizeRecords(all(), headers, opts);
  return { ...out, delimiter };
}
