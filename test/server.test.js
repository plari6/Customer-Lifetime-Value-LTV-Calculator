import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { createServer } from '../src/server.js';
import { generateOrders } from '../src/demo.js';

const KEY = 'test-key-123';
let app, server, base;
const auth = { authorization: `Bearer ${KEY}` };

before(async () => {
  app = await createApp({ env: { LTV_API_KEY: KEY, FX_RATES: 'EUR=1.08' }, memory: true, ai: null });
  server = createServer(app).listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { server.close(); await app.close(); });

test('health is public, everything else needs the key', async () => {
  const h = await fetch(`${base}/health`);
  assert.equal(h.status, 200);
  assert.equal((await h.json()).engine, 'pglite-memory');
  const denied = await fetch(`${base}/api/summary`);
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get('www-authenticate'), /Basic/);
  const wrong = await fetch(`${base}/api/summary`, { headers: { 'x-api-key': 'nope' } });
  assert.equal(wrong.status, 401);
});

test('no analysis yet -> 409 and a helpful dashboard page', async () => {
  assert.equal((await fetch(`${base}/api/summary`, { headers: auth })).status, 409);
  const page = await fetch(`${base}/`, { headers: { authorization: 'Basic ' + Buffer.from(`any:${KEY}`).toString('base64') } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /No analysis yet/);
});

test('ingest orders by API, analyze, then query', async () => {
  const records = generateOrders({ customers: 300, months: 18, seed: 8 });
  const bad = await fetch(`${base}/api/orders`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{oops' });
  assert.equal(bad.status, 400);
  const imp = await fetch(`${base}/api/orders?source=shop`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ orders: records }) });
  assert.equal(imp.status, 200);
  const ij = await imp.json();
  assert.equal(ij.imported, records.length);
  assert.equal(ij.customers, 300);

  const an = await fetch(`${base}/api/analyze?ai=0`, { method: 'POST', headers: auth });
  assert.equal(an.status, 200);
  const aj = await an.json();
  assert.equal(aj.summary.totals.customers > 250, true);
  assert.equal(aj.insights.source, 'rules');

  const summary = await (await fetch(`${base}/api/summary`, { headers: auth })).json();
  assert.equal(summary.segments.length, 7);

  const vips = await (await fetch(`${base}/api/customers?segment=vip&limit=5`, { headers: auth })).json();
  assert.ok(vips.length > 0 && vips.length <= 5);
  assert.ok(vips.every((c) => c.segment === 'vip'));
  assert.equal((await fetch(`${base}/api/customers?segment=nope`, { headers: auth })).status, 400);

  const one = await (await fetch(`${base}/api/customers/${encodeURIComponent(vips[0].email)}`, { headers: auth })).json();
  assert.equal(one.customer.id, vips[0].id);
  assert.ok(one.orders.length >= 1);
  assert.equal((await fetch(`${base}/api/customers/missing`, { headers: auth })).status, 404);

  const exp = await fetch(`${base}/api/export?segment=vip&format=meta`, { headers: auth });
  assert.match(exp.headers.get('content-disposition'), /ltv-vip-meta\.csv/);
  assert.match(await exp.text(), /^email,fn,ln,country,value\n/);

  assert.ok((await (await fetch(`${base}/api/cohorts`, { headers: auth })).json()).length > 0);
  assert.ok((await (await fetch(`${base}/api/revenue/monthly`, { headers: auth })).json()).length > 0);

  const page = await fetch(`${base}/`, { headers: auth });
  const html = await page.text();
  assert.match(html, /Customer Lifetime Value Report/);
  assert.match(html, /src="\/assets\/chart\.umd\.min\.js"/);
  const js = await fetch(`${base}/assets/chart.umd.min.js`, { headers: auth });
  assert.equal(js.status, 200);
  assert.ok((await js.text()).length > 100_000);
});

test('write endpoints are disabled without a key', async () => {
  const open = await createApp({ env: {}, memory: true, ai: null });
  const s = createServer(open).listen(0);
  await new Promise((r) => s.once('listening', r));
  const res = await fetch(`http://127.0.0.1:${s.address().port}/api/analyze`, { method: 'POST' });
  assert.equal(res.status, 403);
  s.close();
  await open.close();
});
