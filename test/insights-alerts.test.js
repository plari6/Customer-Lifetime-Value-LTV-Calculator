import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLLMRouter } from '../src/ai/index.js';
import { buildInsights, ruleInsights, assertGrounded, factsFor } from '../src/insights.js';
import { importantChanges, formatAlert, sendWebhook, notifyChanges } from '../src/alerts.js';
import { computeMetrics, summarize } from '../src/analyze.js';
import { loadConfig } from '../src/config.js';
import { formatExport } from '../src/export.js';

const cfg = loadConfig({ CAC: '30' });
const asOf = new Date('2026-01-01T00:00:00Z');
const rows = Array.from({ length: 40 }, (_, i) => ({
  id: `c${i}`, email: `c${i}@example.com`, name: `Cust ${i}`, orders: 1 + (i % 5), purchase_days: 1 + (i % 5), revenue: 40 * (1 + i),
  first_at: new Date(asOf.getTime() - 400 * 86_400_000), last_at: new Date(asOf.getTime() - (i * 9) * 86_400_000),
}));
const summary = summarize(computeMetrics(rows, cfg, asOf), cfg);

const fakeRouter = (texts) => {
  const providers = {};
  const chain = texts.map((t, i) => {
    providers[`p${i}`] = { configured: true, complete: async () => { if (t instanceof Error) throw t; return { text: t }; } };
    return { provider: `p${i}`, model: 'm' };
  });
  return createLLMRouter({ chain, providers, hedgeAfterMs: 0 });
};

test('rule insights are complete and grounded', () => {
  const r = ruleInsights(summary);
  assert.equal(r.source, 'rules');
  assert.ok(r.headline.length > 10);
  assert.ok(r.findings.length >= 3);
  assert.ok(r.actions.length >= 2);
  assert.ok(r.findings.some((f) => f.includes('LTV:CAC')));
});

test('grounding check rejects invented numbers', () => {
  const facts = factsFor(summary);
  assert.doesNotThrow(() => assertGrounded(`Revenue ${summary.totals.revenue} and ${summary.totals.customers} customers, call within 48 hours`, facts));
  assert.throws(() => assertGrounded('You will earn 987654 more', facts), /ungrounded/);
});

test('AI insights: invalid / ungrounded model output falls through to the next model', async () => {
  const good = JSON.stringify({
    headline: `Top customers drive ${Math.round(summary.totals.top20RevenueShare * 100)}% of revenue`,
    findings: [`${summary.totals.customers} customers analysed.`],
    actions: [{ segment: 'VIP', action: 'Call them', why: 'They matter', impact: 'Retention' }],
  });
  const bad = JSON.stringify({ headline: 'x', findings: ['Revenue will grow by 123456'], actions: [{ action: 'y' }] });
  const ai = fakeRouter(['not json', bad, good]);
  const r = await buildInsights(summary, { ai });
  assert.equal(r.source, 'ai:p2:m');
  assert.match(r.headline, /Top customers/);
});

test('AI insights: total outage falls back to rules', async () => {
  const warnings = [];
  const ai = fakeRouter([new Error('boom'), 'nope']);
  const r = await buildInsights(summary, { ai, onWarn: (m) => warnings.push(m) });
  assert.equal(r.source, 'rules');
  assert.equal(warnings.length, 1);
});

test('important segment moves and alert formatting', () => {
  const changes = [
    { customerId: 'a', name: 'Ann', from: 'vip', to: 'vip_slipping', totalLtv: 900, recencyDays: 80 },
    { customerId: 'b', name: 'Bob', from: 'promising', to: 'at_risk', totalLtv: 50 },
    { customerId: 'c', name: 'Cat', from: 'loyal', to: 'vip', totalLtv: 1200 },
    { customerId: 'd', name: 'Dan', from: null, to: 'vip', totalLtv: 5000 },
    { customerId: 'e', name: 'Eve', from: 'loyal', to: 'at_risk', totalLtv: 10 },
  ];
  const imp = importantChanges(changes, { minValue: 20 });
  assert.deepEqual(imp.map((c) => c.customerId), ['c', 'a']);
  const text = formatAlert(imp, 'USD');
  assert.match(text, /1 valuable customer\(s\) slipping/);
  assert.match(text, /Ann - VIP → VIP slipping · LTV \$900\.00 · last order 80d ago/);
  assert.match(text, /1 customer\(s\) moved up/);
});

test('webhook delivery: Slack/Discord payloads, retry on 5xx, no retry on 4xx', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: calls.length > 1, status: calls.length > 1 ? 200 : 503 };
  };
  const r = await sendWebhook('https://hooks.slack.com/services/x', 'hi', [], { fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].body, { text: 'hi' });

  const d = [];
  await sendWebhook('https://discord.com/api/webhooks/1/x', 'yo', [], { fetchImpl: async (u, i) => { d.push(JSON.parse(i.body)); return { ok: true, status: 204 }; } });
  assert.deepEqual(d[0], { content: 'yo' });

  let n = 0;
  const r4 = await sendWebhook('https://example.com/hook', 'x', [], { fetchImpl: async () => { n++; return { ok: false, status: 400 }; } });
  assert.equal(r4.ok, false);
  assert.equal(n, 1);
});

test('notifyChanges without webhook reports instead of sending', async () => {
  const r = await notifyChanges([{ customerId: 'a', from: 'vip', to: 'vip_slipping', totalLtv: 100 }], cfg);
  assert.equal(r.sent, false);
  assert.match(r.reason, /ALERT_WEBHOOK_URL/);
  assert.equal(r.count, 1);
});

test('export formats', () => {
  const row = { id: 'c1', email: 'a@example.com', name: 'Ann Marie Lee', country: 'US', segment: 'vip', orders: 3, revenue: 300, aov: 100, first_order_at: '2025-01-01', last_order_at: '2025-06-01', recency_days: 10, avg_gap_days: 75, p_alive: 0.9, expected_orders: 2, historical_ltv: 300, predicted_ltv: 150, total_ltv: 450, ltv_percentile: 0.97, r_score: 5, f_score: 4, m_score: 5 };
  const csv = formatExport([row], 'csv');
  assert.match(csv.split('\n')[0], /^customer_id,email,name,country,segment,segment_label,next_action/);
  assert.match(csv, /,VIP,/);
  assert.match(csv, /,545\n$/);
  assert.equal(formatExport([row], 'meta'), 'email,fn,ln,country,value\na@example.com,Ann,Marie Lee,US,450.00\n');
  assert.match(formatExport([row], 'google'), /^Email,First Name,Last Name,Country\n/);
  assert.equal(JSON.parse(formatExport([row], 'json'))[0].id, 'c1');
});
