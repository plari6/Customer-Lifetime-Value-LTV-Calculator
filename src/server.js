// @ts-check
/**
 * Express 5 API + live dashboard.
 *
 * Auth: when LTV_API_KEY is set, every route except /health needs it
 * (header "Authorization: Bearer <key>", "x-api-key: <key>", or HTTP Basic with the key as password
 * so a browser can open the dashboard). Without a key the server binds to localhost only and
 * write endpoints are disabled.
 */
import express from 'express';
import { timingSafeEqual, createHash } from 'node:crypto';
import { cohortCurves, customerDetail, listCustomers, monthlyRevenue, recentChanges } from './analyze.js';
import { buildDashboard, CHART_JS_PATH } from './report/html.js';
import { formatExport } from './export.js';
import { SEGMENTS } from './segments.js';

/** @param {string} a @param {string} b */
function safeEqual(a, b) {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** @param {import('express').Request} req */
function presentedKey(req) {
  const auth = req.get('authorization') ?? '';
  if (/^bearer /i.test(auth)) return auth.slice(7).trim();
  if (/^basic /i.test(auth)) {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    return decoded.slice(decoded.indexOf(':') + 1);
  }
  return req.get('x-api-key') ?? '';
}

/**
 * @param {import('./app.js').App} app
 * @param {{ log?: (msg: string) => void }} [opts]
 */
export function createServer(app, { log = () => {} } = {}) {
  const { db, cfg } = app;
  const key = cfg.server.apiKey;
  const server = express();
  server.disable('x-powered-by');
  server.use(express.json({ limit: '10mb' }));

  server.get('/health', async (_req, res) => {
    const summary = await app.latest().catch(() => null);
    res.json({ ok: true, engine: db.engine, lastAnalysis: summary?.asOf ?? null, customers: summary?.totals.customers ?? 0, ai: app.ai ? app.ai.status().map((s) => ({ id: s.id, state: s.state })) : [] });
  });

  // auth gate
  server.use((req, res, next) => {
    if (!key) return next();
    const k = presentedKey(req);
    if (k && safeEqual(k, key)) return next();
    res.set('WWW-Authenticate', 'Basic realm="LTV dashboard"').status(401).json({ error: 'unauthorized' });
  });
  const requireWrite = (/** @type {any} */ _req, /** @type {any} */ res, /** @type {any} */ next) => {
    if (!key) return res.status(403).json({ error: 'write endpoints are disabled: set LTV_API_KEY' });
    next();
  };

  server.get('/assets/chart.umd.min.js', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=86400').sendFile(CHART_JS_PATH);
  });

  /** @type {{ asOf: string, html: string } | null} */
  let cache = null;
  server.get('/', async (_req, res) => {
    const summary = await app.latest();
    if (!summary) {
      return res.type('html').send('<!doctype html><meta charset="utf-8"><title>LTV</title><body style="font-family:system-ui;padding:40px"><h1>No analysis yet</h1><p>Import orders and run <code>ltv analyze</code> (or <code>POST /api/analyze</code>).</p></body>');
    }
    if (!cache || cache.asOf !== summary.asOf) {
      const insights = await app.insightsFor(summary);
      cache = { asOf: summary.asOf, html: await buildDashboard(db, { summary, insights, chartJs: { src: '/assets/chart.umd.min.js' } }) };
    }
    res.type('html').set('Cache-Control', 'no-store').send(cache.html);
  });

  const needSummary = async (/** @type {any} */ res) => {
    const s = await app.latest();
    if (!s) res.status(409).json({ error: 'no analysis yet: import orders and POST /api/analyze' });
    return s;
  };

  server.get('/api/summary', async (_req, res) => {
    const s = await needSummary(res);
    if (s) res.json({ ...s, insights: await app.insightsFor(s) });
  });
  server.get('/api/segments', async (_req, res) => {
    const s = await needSummary(res);
    if (s) res.json(s.segments);
  });

  const segmentKeys = new Set(SEGMENTS.map((x) => x.key));
  /** @param {any} q */
  const listQuery = (q) => ({
    segment: q.segment && segmentKeys.has(String(q.segment)) ? String(q.segment) : undefined,
    limit: Number(q.limit) || 50,
    offset: Number(q.offset) || 0,
    search: q.q ? String(q.q).slice(0, 100) : undefined,
    sort: q.sort ? String(q.sort) : undefined,
  });
  server.get('/api/customers', async (req, res) => {
    if (req.query.segment && !segmentKeys.has(String(req.query.segment))) {
      return res.status(400).json({ error: `unknown segment; use one of ${[...segmentKeys].join(', ')}` });
    }
    res.json(await listCustomers(db, listQuery(req.query)));
  });
  server.get('/api/customers/:id', async (req, res) => {
    const d = await customerDetail(db, req.params.id);
    if (!d) return res.status(404).json({ error: 'customer not found' });
    res.json(d);
  });
  server.get('/api/changes', async (req, res) => {
    res.json(await recentChanges(db, { sinceDays: Number(req.query.days) || 30, limit: Number(req.query.limit) || 200 }));
  });
  server.get('/api/cohorts', async (req, res) => res.json(await cohortCurves(db, { months: Number(req.query.months) || 12 })));
  server.get('/api/revenue/monthly', async (req, res) => res.json(await monthlyRevenue(db, { months: Number(req.query.months) || 24 })));
  server.get('/api/export', async (req, res) => {
    const format = /** @type {'csv'|'json'|'meta'|'google'} */ (['csv', 'json', 'meta', 'google'].includes(String(req.query.format)) ? String(req.query.format) : 'csv');
    const q = listQuery({ ...req.query, limit: 100_000 });
    const rows = await listCustomers(db, q);
    const name = `ltv-${q.segment ?? 'all'}-${format}.${format === 'json' ? 'json' : 'csv'}`;
    res.type(format === 'json' ? 'json' : 'text/csv').set('Content-Disposition', `attachment; filename="${name}"`).send(formatExport(rows, format));
  });

  server.post('/api/orders', requireWrite, async (req, res) => {
    const body = req.body;
    const records = Array.isArray(body) ? body : Array.isArray(body?.orders) ? body.orders : body && typeof body === 'object' ? [body] : [];
    if (!records.length) return res.status(400).json({ error: 'send an order object, an array, or {"orders": [...]}' });
    try {
      const r = await app.importRecords(records, { source: typeof req.query.source === 'string' ? req.query.source : 'api' });
      let analysis = null;
      if (req.query.analyze === '1' || req.query.analyze === 'true') {
        const a = await app.analyze({ ai: false });
        analysis = { asOf: a.summary.asOf, changes: a.changes.length, alert: a.alert?.reason ?? null };
      }
      res.status(r.skipped.length && !r.orders ? 422 : 200).json({ imported: r.orders, inserted: r.inserted, updated: r.updated, customers: r.customers, skipped: r.skipped.slice(0, 50), analysis });
    } catch (err) {
      res.status(400).json({ error: /** @type {Error} */ (err).message });
    }
  });

  server.post('/api/analyze', requireWrite, async (req, res) => {
    const a = await app.analyze({ ai: req.query.ai !== '0', dryRunAlerts: req.query.dryRun === '1' });
    cache = null;
    res.json({ summary: a.summary, insights: a.insights, changes: a.changes.length, alert: a.alert ? { sent: a.alert.sent, reason: a.alert.reason, count: a.alert.count } : null });
  });

  server.use((/** @type {any} */ _req, /** @type {any} */ res) => res.status(404).json({ error: 'not found' }));
  server.use((/** @type {any} */ err, /** @type {any} */ _req, /** @type {any} */ res, /** @type {any} */ _next) => {
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON' });
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'payload too large' });
    log(`[server] ${err?.stack ?? err}`);
    res.status(500).json({ error: 'internal error' });
  });
  return server;
}
