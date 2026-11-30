import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAmount, parseDate, normalizeStatus, resolveMapping, normalizeRow } from '../src/importers/normalize.js';

test('parseAmount handles US, EU, symbols, negatives', () => {
  assert.equal(parseAmount('1,234.56'), 1234.56);
  assert.equal(parseAmount('1.234,56'), 1234.56);
  assert.equal(parseAmount('$ 99.90'), 99.9);
  assert.equal(parseAmount('12,5'), 12.5);
  assert.equal(parseAmount('1,000'), 1000);
  assert.equal(parseAmount('€1.234.567'), 1234567);
  assert.equal(parseAmount('(15.00)'), -15);
  assert.equal(parseAmount('-7.5'), -7.5);
  assert.equal(parseAmount(42), 42);
  assert.ok(Number.isNaN(parseAmount('')));
  assert.ok(Number.isNaN(parseAmount('n/a')));
});

test('parseDate handles ISO, Shopify offsets, d/m/y, m/d/y, unix', () => {
  assert.equal(parseDate('2025-03-05').toISOString(), '2025-03-05T00:00:00.000Z');
  assert.equal(parseDate('2025-03-05 10:00:00 +0100').toISOString(), '2025-03-05T09:00:00.000Z');
  assert.equal(parseDate('2025-03-05T10:00:00Z').toISOString(), '2025-03-05T10:00:00.000Z');
  assert.equal(parseDate('25/03/2025').toISOString().slice(0, 10), '2025-03-25'); // day > 12 -> dmy
  assert.equal(parseDate('03/04/2025', 'dmy').toISOString().slice(0, 10), '2025-04-03');
  assert.equal(parseDate('03/04/2025', 'mdy').toISOString().slice(0, 10), '2025-03-04');
  assert.equal(parseDate('3/4/25 2:30 pm', 'mdy').toISOString(), '2025-03-04T14:30:00.000Z');
  assert.equal(parseDate('1735689600').toISOString(), '2025-01-01T00:00:00.000Z');
  assert.equal(parseDate('not a date'), null);
  assert.equal(parseDate(''), null);
});

test('normalizeStatus maps vocabularies', () => {
  assert.equal(normalizeStatus('Paid', 10, 0), 'paid');
  assert.equal(normalizeStatus('completed', 10, 0), 'paid');
  assert.equal(normalizeStatus('partially_refunded', 10, 3), 'paid');
  assert.equal(normalizeStatus('paid', 10, 10), 'refunded');
  assert.equal(normalizeStatus('Refunded', 10, 0), 'refunded');
  assert.equal(normalizeStatus('Failed', 10, 0), 'cancelled');
  assert.equal(normalizeStatus('voided', 10, 0), 'cancelled');
  assert.equal(normalizeStatus('pending', 10, 0), 'pending');
  assert.equal(normalizeStatus('', 10, 0), 'paid');
});

test('resolveMapping detects Shopify, Stripe, WooCommerce and generic', () => {
  const shopify = resolveMapping(['Name', 'Email', 'Financial Status', 'Paid at', 'Created at', 'Total', 'Currency', 'Refunded Amount', 'Lineitem name', 'Billing Name']);
  assert.equal(shopify.preset, 'shopify');
  assert.equal(shopify.mapping.order_id, 'Name');
  assert.equal(shopify.mapping.name, 'Billing Name');
  assert.equal(shopify.mapping.amount, 'Total');

  const stripe = resolveMapping(['id', 'Created date (UTC)', 'Amount', 'Amount Refunded', 'Currency', 'Status', 'Customer ID', 'Customer Email']);
  assert.equal(stripe.preset, 'stripe');
  assert.equal(stripe.mapping.customer_id, 'Customer ID');
  assert.equal(stripe.mapping.refunded_amount, 'Amount Refunded');

  const woo = resolveMapping(['Order ID', 'Order Date', 'Order Status', 'Order Total', 'Billing Email', 'Billing First Name', 'Billing Last Name', 'Customer User']);
  assert.equal(woo.preset, 'woocommerce');
  assert.equal(woo.mapping.first_name, 'Billing First Name');

  const generic = resolveMapping(['Invoice #', 'Client', 'Invoice Date', 'Grand Total', 'E-mail']);
  assert.equal(generic.preset, 'generic');
  assert.equal(generic.mapping.amount, 'Grand Total');
  assert.equal(generic.mapping.email, 'E-mail');
  assert.equal(generic.mapping.order_date, 'Invoice Date');

  const overridden = resolveMapping(['when', 'who', 'how much'], { overrides: { order_date: 'when', email: 'who', amount: 'how much' } });
  assert.deepEqual(overridden.mapping, { order_date: 'when', email: 'who', amount: 'how much' });
});

test('normalizeRow converts currency, uses email as customer id, rejects bad rows', () => {
  const mapping = { order_id: 'id', email: 'email', order_date: 'date', amount: 'amount', currency: 'cur', refunded_amount: 'ref' };
  const opts = { baseCurrency: 'USD', fxRates: { EUR: 1.1 }, source: 't' };
  const ok = normalizeRow({ id: '1', email: 'A@X.COM', date: '2025-01-02', amount: '100,00', cur: 'eur', ref: '10' }, mapping, opts);
  assert.equal(ok.ok, true);
  assert.equal(ok.order.customerId, 'a@x.com');
  assert.equal(ok.order.orderId, 't:1');
  assert.equal(ok.order.amount, 110);
  assert.equal(ok.order.refundedAmount, 11);
  assert.equal(ok.order.status, 'paid');

  const noFx = normalizeRow({ id: '2', email: 'a@x.com', date: '2025-01-02', amount: '5', cur: 'GBP' }, mapping, opts);
  assert.equal(noFx.ok, false);
  assert.match(noFx.reason, /FX_RATES=GBP/);

  assert.match(normalizeRow({ id: '3', email: 'a@x.com', date: 'x', amount: '5' }, mapping, opts).reason, /bad date/);
  assert.match(normalizeRow({ id: '4', date: '2025-01-01', amount: '5' }, mapping, opts).reason, /no customer/);

  const credit = normalizeRow({ id: '5', email: 'a@x.com', date: '2025-01-02', amount: '-20' }, mapping, opts);
  assert.equal(credit.order.status, 'refunded');
  assert.equal(credit.order.amount, 0);

  const noId = normalizeRow({ email: 'a@x.com', date: '2025-01-02', amount: '5' }, mapping, opts);
  assert.match(noId.order.orderId, /^t:h_[0-9a-f]{16}$/);
});
