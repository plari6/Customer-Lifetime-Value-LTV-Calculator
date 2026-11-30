import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db/index.js';
import { ingestOrders } from '../src/ingest.js';
import { normalizeRecords } from '../src/importers/csv.js';
import { generateOrders } from '../src/demo.js';
import { loadConfig } from '../src/config.js';
import { runAnalysis, listCustomers, cohortCurves, monthlyRevenue, customerDetail, recentChanges, computeMetrics } from '../src/analyze.js';
import { assignSegment, quintileScores, resolveThresholds } from '../src/segments.js';

const asOf = new Date('2026-06-30T00:00:00Z');
const cfg = loadConfig({ FX_RATES: 'EUR=1.08', GROSS_MARGIN: '0.5', CAC: '40' });
let db;

async function load(records) {
  const parsed = await normalizeRecords(records, Object.keys(records[0]), { baseCurrency: 'USD', fxRates: cfg.fxRates, source: 'demo' });
  return ingestOrders(db, parsed.orders, { source: 'demo' });
}

before(async () => {
  db = await openDb({ memory: true });
  const w = await load(generateOrders({ customers: 600, months: 24, seed: 3, asOf }));
  assert.equal(w.customers, 600);
});
after(() => db.close());

test('full analysis: model fit, consistent totals, all segments', async () => {
  const a = await runAnalysis(db, cfg, { asOf });
  const s = a.summary;
  assert.equal(s.model.name, 'mbg-nbd+gamma-gamma');
  assert.equal(s.segments.reduce((x, y) => x + y.customers, 0), s.totals.customers);
  for (const key of ['vip', 'vip_slipping', 'loyal', 'promising', 'at_risk', 'inactive']) {
    assert.ok(s.segments.find((x) => x.key === key).customers > 0, `segment ${key} is empty`);
  }
  const revenue = s.segments.reduce((x, y) => x + y.revenue, 0);
  assert.ok(Math.abs(revenue - s.totals.revenue) < 1);
  assert.ok(s.totals.top20RevenueShare > 0.5);
  assert.equal(s.totals.ltvToCac, Math.round((s.totals.avgTotalLtv / 40) * 100) / 100);
  // gross margin applied
  assert.ok(Math.abs(s.totals.avgHistoricalLtv - (s.totals.revenue * 0.5) / s.totals.customers) < 0.01);
  // VIPs are worth more and more likely active than inactive customers
  const vip = await listCustomers(db, { segment: 'vip', limit: 1000 });
  const inactive = await listCustomers(db, { segment: 'inactive', limit: 1000 });
  const avg = (rows, k) => rows.reduce((x, r) => x + r[k], 0) / rows.length;
  assert.ok(avg(vip, 'total_ltv') > 5 * avg(inactive, 'total_ltv'));
  assert.ok(avg(vip, 'p_alive') > avg(inactive, 'p_alive'));
  assert.ok(vip.every((c) => c.recency_days <= s.thresholds.riskDays));
  assert.equal(a.changes.length, 0, 'first run records no moves');
});

test('re-import is idempotent and a later run records segment moves', async () => {
  const w = await load(generateOrders({ customers: 600, months: 24, seed: 3, asOf }));
  assert.equal(w.inserted, 0);
  assert.ok(w.updated > 0);
  const later = await runAnalysis(db, cfg, { asOf: new Date(asOf.getTime() + 120 * 86_400_000) });
  assert.ok(later.changes.length > 0);
  assert.ok(later.changes.some((c) => c.from === 'vip' && c.to === 'vip_slipping'));
  const stored = await db.query('SELECT count(*)::int AS n FROM segment_changes');
  assert.equal(stored[0].n, later.changes.length);
  await runAnalysis(db, cfg, { asOf }); // restore
});

test('refunds reduce revenue; cancelled orders are ignored', async () => {
  await load([
    { order_id: 'r1', customer_id: 'REF', email: 'ref@example.com', order_date: '2026-05-01', amount: '100', status: 'paid', refunded_amount: '40' },
    { order_id: 'r2', customer_id: 'REF', email: 'ref@example.com', order_date: '2026-05-10', amount: '70', status: 'refunded', refunded_amount: '70' },
    { order_id: 'r3', customer_id: 'REF', email: 'ref@example.com', order_date: '2026-05-20', amount: '500', status: 'cancelled', refunded_amount: '0' },
  ]);
  await runAnalysis(db, cfg, { asOf });
  const d = await customerDetail(db, 'ref@example.com');
  assert.equal(d.customer.orders, 1);
  assert.equal(d.customer.revenue, 60);
  assert.equal(d.orders.length, 3);
});

test('cohorts, monthly revenue, search', async () => {
  const cohorts = await cohortCurves(db, { asOf, months: 6 });
  assert.ok(cohorts.length >= 5);
  for (const c of cohorts) for (let i = 1; i < c.cumulative.length; i++) assert.ok(c.cumulative[i] >= c.cumulative[i - 1]);
  const monthly = await monthlyRevenue(db, { asOf, months: 12 });
  assert.ok(monthly.length >= 11 && monthly.length <= 12);
  assert.ok(monthly.some((m) => m.repeat_revenue > 0));
  const found = await listCustomers(db, { search: 'C00001' });
  assert.equal(found[0].id, 'C00001');
  assert.ok(Array.isArray(await recentChanges(db)));
});

test('small store falls back to the heuristic model', () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({
    id: `c${i}`, orders: 1 + (i % 3), purchase_days: 1 + (i % 3), revenue: 50 * (1 + i),
    first_at: new Date(asOf.getTime() - (200 + i * 10) * 86_400_000), last_at: new Date(asOf.getTime() - i * 20 * 86_400_000),
  }));
  const r = computeMetrics(rows, cfg, asOf);
  assert.equal(r.model.name, 'heuristic');
  assert.match(r.model.reason, /not enough history/);
  assert.ok(r.customers.every((c) => c.predictedLtv >= 0 && c.pAlive >= 0 && c.pAlive <= 1));
  const recent = r.customers.find((c) => c.id === 'c0');
  const old = r.customers.find((c) => c.id === 'c9');
  assert.ok(recent.pAlive > old.pAlive);
});

test('segment rules', () => {
  const t = { riskDays: 60, inactiveDays: 180, newDays: 30, loyalOrders: 3, vipShare: 0.1 };
  const base = { ltvPercentile: 0.5, recencyDays: 10, tenureDays: 300, orders: 2, revenue: 100 };
  assert.equal(assignSegment({ ...base, ltvPercentile: 0.95 }, t), 'vip');
  assert.equal(assignSegment({ ...base, ltvPercentile: 0.95, recencyDays: 90 }, t), 'vip_slipping');
  assert.equal(assignSegment({ ...base, ltvPercentile: 0.95, recencyDays: 400 }, t), 'inactive');
  assert.equal(assignSegment({ ...base, recencyDays: 200 }, t), 'inactive');
  assert.equal(assignSegment({ ...base, recencyDays: 90 }, t), 'at_risk');
  assert.equal(assignSegment({ ...base, tenureDays: 5 }, t), 'new');
  assert.equal(assignSegment({ ...base, orders: 5 }, t), 'loyal');
  assert.equal(assignSegment(base, t), 'promising');

  assert.deepEqual(quintileScores([1, 2, 3, 4, 5]), [1, 2, 3, 4, 5]);
  assert.deepEqual(quintileScores([1, 2, 3, 4, 5], false), [5, 4, 3, 2, 1]);
  assert.deepEqual(quintileScores([7, 7, 7, 7, 7]), [1, 1, 1, 1, 1]);

  const auto = resolveThresholds([10, 20, 30, 40, 50].map((g) => ({ avgGapDays: g })), { riskDays: 'auto', inactiveDays: 'auto', newDays: 30, loyalOrders: 3, vipShare: 0.1 });
  assert.equal(auto.riskDays, 60);
  assert.equal(auto.inactiveDays, 120);
  const fixed = resolveThresholds([], { riskDays: 45, inactiveDays: 30, newDays: 30, loyalOrders: 3, vipShare: 0.1 });
  assert.equal(fixed.riskDays, 45);
  assert.equal(fixed.inactiveDays, 46);
});
