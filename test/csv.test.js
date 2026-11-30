import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readOrdersCsv } from '../src/importers/csv.js';

const opts = { baseCurrency: 'USD', fxRates: {} };

async function tmpFile(name, content) {
  const dir = await mkdtemp(path.join(tmpdir(), 'ltv-csv-'));
  const f = path.join(dir, name);
  await writeFile(f, content);
  return f;
}

test('Shopify export: line-item rows merge into one order, refunds and statuses kept', async () => {
  const f = await tmpFile('shopify.csv', [
    'Name,Email,Financial Status,Paid at,Created at,Total,Currency,Refunded Amount,Lineitem name,Billing Name,Billing Country',
    '#1001,ann@example.com,paid,2025-01-05 10:00:00 +0000,2025-01-05 10:00:00 +0000,120.00,USD,0.00,Mug,Ann Lee,US',
    '#1001,ann@example.com,,,,,,,Plate,,',
    '#1002,bob@example.com,partially_refunded,,2025-02-01 09:00:00 +0000,80.00,USD,20.00,Cup,Bob Ray,GB',
    '#1003,ann@example.com,refunded,,2025-03-01 09:00:00 +0000,50.00,USD,50.00,Bowl,Ann Lee,US',
    '#1004,cat@example.com,voided,,2025-03-02 09:00:00 +0000,30.00,USD,0,Bowl,Cat Moe,US',
  ].join('\n'));
  const r = await readOrdersCsv(f, opts);
  assert.equal(r.preset, 'shopify');
  assert.equal(r.source, 'shopify');
  assert.equal(r.orders.length, 4);
  assert.equal(r.merged, 1);
  const byId = Object.fromEntries(r.orders.map((o) => [o.orderId, o]));
  assert.equal(byId['shopify:#1001'].amount, 120);
  assert.equal(byId['shopify:#1001'].name, 'Ann Lee');
  assert.equal(byId['shopify:#1002'].refundedAmount, 20);
  assert.equal(byId['shopify:#1002'].status, 'paid');
  assert.equal(byId['shopify:#1003'].status, 'refunded');
  assert.equal(byId['shopify:#1004'].status, 'cancelled');
});

test('semicolon CSV with EU numbers, BOM and quoted fields', async () => {
  const f = await tmpFile('eu.csv', '﻿Bestellnummer;Kunde;E-Mail;Datum;Betrag;Status\n"A-1";"Müller, Hans";h@example.com;25/03/2025;"1.234,50";paid\nA-2;X;x@example.com;26/03/2025;10,00;paid\n');
  const r = await readOrdersCsv(f, { ...opts, overrides: { order_id: 'Bestellnummer', name: 'Kunde', order_date: 'Datum', amount: 'Betrag' } });
  assert.equal(r.delimiter, ';');
  assert.equal(r.orders.length, 2);
  assert.equal(r.orders[0].amount, 1234.5);
  assert.equal(r.orders[0].name, 'Müller, Hans');
  assert.equal(r.orders[0].orderedAt.toISOString().slice(0, 10), '2025-03-25');
});

test('generic line-level CSV: repeated order id with amounts is summed', async () => {
  const f = await tmpFile('lines.csv', 'order_id,email,order_date,amount\n9,a@example.com,2025-01-01,10\n9,a@example.com,2025-01-01,15.5\n10,a@example.com,2025-01-09,bad\n');
  const r = await readOrdersCsv(f, opts);
  assert.equal(r.orders.length, 1);
  assert.equal(r.orders[0].amount, 25.5);
  assert.equal(r.skipped.length, 1);
  assert.match(r.skipped[0].reason, /bad amount/);
  assert.equal(r.skipped[0].line, 4);
});

test('missing required columns gives a helpful error', async () => {
  const f = await tmpFile('bad.csv', 'foo,bar\n1,2\n');
  await assert.rejects(readOrdersCsv(f, opts), /order_date, amount.*--map/);
});

test('empty file yields no orders', async () => {
  const f = await tmpFile('empty.csv', 'order_id,email,order_date,amount\n');
  const r = await readOrdersCsv(f, opts);
  assert.equal(r.orders.length, 0);
});
