// @ts-check
/**
 * Turn one raw row (CSV line, JSON body, API record) into a clean order.
 * Handles: header aliases, EU/US number formats, many date formats, refund
 * columns, order status vocabularies, FX conversion to the base currency.
 */
import { createHash } from 'node:crypto';

/** Canonical fields. */
export const FIELDS = /** @type {const} */ ([
  'order_id', 'customer_id', 'email', 'name', 'first_name', 'last_name', 'order_date',
  'amount', 'currency', 'status', 'refunded_amount', 'country', 'channel',
]);

/** @param {string} h */
export const normHeader = (h) => String(h ?? '').toLowerCase().replace(/^﻿/, '').replace(/[^a-z0-9]/g, '');

/** Header aliases (normalized). First match in a file wins. */
const ALIASES = {
  order_id: ['orderid', 'ordernumber', 'orderno', 'ordername', 'invoiceid', 'invoicenumber', 'transactionid', 'chargeid', 'paymentid', 'id'],
  customer_id: ['customerid', 'customer', 'clientid', 'userid', 'accountid', 'buyerid', 'customeruser', 'contactid'],
  email: ['email', 'customeremail', 'billingemail', 'emailaddress', 'buyeremail', 'contactemail', 'mail'],
  name: ['customername', 'fullname', 'billingname', 'clientname', 'buyername', 'customerdescription', 'name'],
  first_name: ['firstname', 'billingfirstname', 'givenname'],
  last_name: ['lastname', 'billinglastname', 'surname', 'familyname'],
  order_date: ['orderdate', 'createddateutc', 'createdat', 'paidat', 'date', 'purchasedate', 'transactiondate', 'orderedat', 'created', 'timestamp', 'datecreated', 'invoicedate'],
  amount: ['amount', 'total', 'ordertotal', 'totalamount', 'grandtotal', 'revenue', 'value', 'price', 'net', 'sales', 'totalsales', 'amountpaid', 'subtotal'],
  currency: ['currency', 'ordercurrency', 'currencycode'],
  status: ['status', 'financialstatus', 'orderstatus', 'paymentstatus', 'state'],
  refunded_amount: ['refundedamount', 'amountrefunded', 'refunds', 'refund', 'totalrefunded', 'orderrefundamount'],
  country: ['country', 'billingcountry', 'shippingcountry', 'countrycode', 'cardissuecountry'],
  channel: ['channel', 'source', 'sourcename', 'utmsource', 'saleschannel', 'referringsite'],
};

/** Known export formats: detected by tell-tale headers, then mapped exactly. */
export const PRESETS = {
  shopify: {
    detect: ['financialstatus', 'lineitemname'],
    map: { order_id: 'Name', email: 'Email', name: 'Billing Name', order_date: 'Created at', amount: 'Total', currency: 'Currency', status: 'Financial Status', refunded_amount: 'Refunded Amount', country: 'Billing Country', channel: 'Source' },
  },
  stripe: {
    detect: ['createddateutc', 'amountrefunded'],
    map: { order_id: 'id', customer_id: 'Customer ID', email: 'Customer Email', name: 'Customer Description', order_date: 'Created date (UTC)', amount: 'Amount', currency: 'Currency', status: 'Status', refunded_amount: 'Amount Refunded', country: 'Card Issue Country' },
  },
  woocommerce: {
    detect: ['orderstatus', 'billingemail'],
    map: { order_id: 'Order ID', customer_id: 'Customer User', email: 'Billing Email', first_name: 'Billing First Name', last_name: 'Billing Last Name', order_date: 'Order Date', amount: 'Order Total', currency: 'Order Currency', status: 'Order Status', refunded_amount: 'Order Refund Amount', country: 'Billing Country' },
  },
};

/**
 * Work out which header feeds which field.
 * @param {string[]} headers
 * @param {{ preset?: string, overrides?: Record<string, string> }} [opts]
 * @returns {{ preset: string, mapping: Record<string, string> }}
 */
export function resolveMapping(headers, { preset = 'auto', overrides = {} } = {}) {
  const byNorm = new Map(headers.map((h) => [normHeader(h), h]));
  let chosen = preset;
  if (preset === 'auto') {
    chosen = 'generic';
    for (const [name, p] of Object.entries(PRESETS)) {
      if (p.detect.every((d) => byNorm.has(d))) { chosen = name; break; }
    }
  }
  /** @type {Record<string, string>} */
  const mapping = {};
  const preMap = /** @type {Record<string, string> | undefined} */ (PRESETS[/** @type {keyof typeof PRESETS} */ (chosen)]?.map);
  if (preMap) {
    for (const [field, header] of Object.entries(preMap)) {
      const real = byNorm.get(normHeader(header));
      if (real) mapping[field] = real;
    }
  }
  const used = new Set(Object.values(mapping));
  for (const [field, aliases] of Object.entries(ALIASES)) {
    if (mapping[field]) continue;
    for (const a of aliases) {
      const real = byNorm.get(a);
      if (real && !used.has(real)) { mapping[field] = real; used.add(real); break; }
    }
  }
  for (const [field, header] of Object.entries(overrides)) {
    const real = byNorm.get(normHeader(header)) ?? header;
    mapping[field] = real;
  }
  return { preset: chosen, mapping };
}

/**
 * "1.234,56" / "1,234.56" / "$1 234.56" / "(12.00)" / "12,5" -> number (NaN when not a number).
 * @param {unknown} v
 */
export function parseAmount(v) {
  if (typeof v === 'number') return v;
  let s = String(v ?? '').trim();
  if (!s) return NaN;
  const negative = /^\(.*\)$/.test(s) || /^-/.test(s) || /-$/.test(s);
  s = s.replace(/[^0-9.,]/g, '');
  if (!s) return NaN;
  const lastDot = s.lastIndexOf('.');
  const lastComma = s.lastIndexOf(',');
  if (lastDot >= 0 && lastComma >= 0) {
    // the separator that comes last is the decimal one
    s = lastComma > lastDot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  } else if (lastComma >= 0) {
    const decimals = s.length - lastComma - 1;
    const commas = (s.match(/,/g) ?? []).length;
    s = commas === 1 && decimals !== 3 ? s.replace(',', '.') : s.replace(/,/g, '');
  } else if ((s.match(/\./g) ?? []).length > 1) {
    s = s.replace(/\./g, ''); // 1.234.567 thousands
  }
  const n = Number(s);
  return negative ? -n : n;
}

/**
 * Parse common date formats. dateFormat: 'auto' | 'dmy' | 'mdy'.
 * Returns null when the value is not a date.
 * @param {unknown} v
 * @param {'auto' | 'dmy' | 'mdy'} [dateFormat]
 * @returns {Date | null}
 */
export function parseDate(v, dateFormat = 'auto') {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v === 'number') {
    // unix seconds or ms
    const d = new Date(v < 1e12 ? v * 1000 : v);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const s = String(v ?? '').trim();
  if (!s) return null;
  if (/^\d{10}(\d{3})?$/.test(s)) return parseDate(Number(s));

  // 2024-03-05, 2024-03-05 10:00, 2024-03-05T10:00:00Z, 2024-03-05 10:00:00 +0100
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?\s*(Z|[+-]\d{2}:?\d{2}|UTC)?$/i);
  if (m) {
    const [, y, mo, d, hh = '0', mi = '0', ss = '0', tz] = m;
    let iso = `${y}-${mo.padStart(2, '0')}-${d.padStart(2, '0')}T${hh.padStart(2, "0")}:${mi.padStart(2, "0")}:${ss.padStart(2, "0")}`;
    if (!tz || /^(z|utc)$/i.test(tz)) iso += 'Z';
    else iso += tz.includes(':') ? tz : `${tz.slice(0, 3)}:${tz.slice(3)}`;
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? null : date;
  }
  // 05/03/2024, 5.3.2024, 05-03-2024 (+ optional time)
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})(?:[ ,T]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?)?$/i);
  if (m) {
    const [, a, b, yRaw, hh = '0', mi = '0', ss = '0', ampm] = m;
    let day = Number(a), month = Number(b);
    const fmt = dateFormat === 'auto' ? (Number(a) > 12 ? 'dmy' : Number(b) > 12 ? 'mdy' : 'mdy') : dateFormat;
    if (fmt === 'mdy') { month = Number(a); day = Number(b); }
    let year = Number(yRaw);
    if (year < 100) year += 2000;
    let hour = Number(hh);
    if (ampm) hour = (hour % 12) + (ampm.toLowerCase() === 'pm' ? 12 : 0);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return new Date(Date.UTC(year, month - 1, day, hour, Number(mi), Number(ss)));
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/**
 * Map the many status words to paid | refunded | cancelled | pending.
 * @param {unknown} v
 * @param {number} amount
 * @param {number} refunded
 */
export function normalizeStatus(v, amount, refunded) {
  const s = String(v ?? '').toLowerCase().trim().replace(/[\s-]+/g, '_');
  if (amount > 0 && refunded >= amount - 0.005) return 'refunded';
  if (!s) return 'paid';
  if (/^(refunded|fully_refunded|chargeback|charged_back|disputed_lost)$/.test(s)) return 'refunded';
  if (/(cancel|void|fail|declin|expired|trash|abandon|incomplete|requires_payment)/.test(s)) return 'cancelled';
  if (/^(pending|on_hold|authorized|unpaid|draft|awaiting|processing_payment|requires_action|uncaptured)/.test(s)) return 'pending';
  return 'paid'; // paid, completed, succeeded, partially_refunded, processing, fulfilled, shipped, closed...
}

/**
 * @typedef {object} CleanOrder
 * @property {string} orderId
 * @property {string} customerId
 * @property {string | null} email
 * @property {string | null} name
 * @property {string | null} country
 * @property {string | null} channel
 * @property {Date} orderedAt
 * @property {number} amount            base currency
 * @property {number} refundedAmount    base currency
 * @property {number} originalAmount
 * @property {string} originalCurrency
 * @property {'paid' | 'refunded' | 'cancelled' | 'pending'} status
 */

/**
 * @param {Record<string, unknown>} row
 * @param {Record<string, string>} mapping   field -> header
 * @param {{ baseCurrency: string, fxRates: Record<string, number>, dateFormat?: 'auto' | 'dmy' | 'mdy', source?: string }} opts
 * @returns {{ ok: true, order: CleanOrder } | { ok: false, reason: string }}
 */
export function normalizeRow(row, mapping, { baseCurrency, fxRates, dateFormat = 'auto', source = 'csv' }) {
  /** @param {string} f */
  const get = (f) => {
    const h = mapping[f];
    const v = h === undefined ? undefined : row[h];
    return v === undefined || v === null ? '' : String(v).trim();
  };

  const orderedAt = parseDate(get('order_date'), dateFormat);
  if (!orderedAt) return { ok: false, reason: get('order_date') ? `bad date "${get('order_date')}"` : 'no order date' };

  const rawAmount = parseAmount(get('amount'));
  if (!Number.isFinite(rawAmount)) return { ok: false, reason: get('amount') ? `bad amount "${get('amount')}"` : 'no amount' };
  const rawRefund = Math.abs(parseAmount(get('refunded_amount'))) || 0;

  const email = get('email').toLowerCase() || null;
  const first = get('first_name');
  const last = get('last_name');
  const name = get('name') || [first, last].filter(Boolean).join(' ') || null;
  let customerId = get('customer_id');
  if (!customerId || customerId === '0') customerId = email ?? ''; // WooCommerce guests have Customer User = 0
  if (!customerId && name) customerId = `name:${name.toLowerCase()}`;
  if (!customerId) return { ok: false, reason: 'no customer id, email or name' };

  const currency = (get('currency') || baseCurrency).toUpperCase();
  let rate = 1;
  if (currency !== baseCurrency) {
    const r = fxRates[currency];
    if (!r) return { ok: false, reason: `no FX rate for ${currency} (set FX_RATES=${currency}=<rate to ${baseCurrency}> or BASE_CURRENCY=${currency})` };
    rate = r;
  }

  let orderId = get('order_id');
  if (!orderId) {
    orderId = 'h_' + createHash('sha1').update(`${customerId}|${orderedAt.toISOString()}|${rawAmount}`).digest('hex').slice(0, 16);
  }
  // A negative line (credit note / refund row) is kept as a refund on its own id.
  const amount = Math.max(0, rawAmount);
  const refundedAmount = rawAmount < 0 ? 0 : Math.min(rawRefund, amount);
  const status = rawAmount < 0 ? 'refunded' : normalizeStatus(get('status'), amount, refundedAmount);

  return {
    ok: true,
    order: {
      orderId: `${source}:${orderId}`,
      customerId: String(customerId),
      email,
      name,
      country: get('country') || null,
      channel: get('channel') || null,
      orderedAt,
      amount: round2(amount * rate),
      refundedAmount: round2(refundedAmount * rate),
      originalAmount: rawAmount,
      originalCurrency: currency,
      status: /** @type {CleanOrder['status']} */ (status),
    },
  };
}

/** @param {number} n */
export const round2 = (n) => Math.round(n * 100) / 100;
