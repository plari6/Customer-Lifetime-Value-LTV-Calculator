#!/usr/bin/env node
// @ts-check
/**
 * ltv - Customer Lifetime Value calculator CLI.
 * Run `ltv --help` or `ltv <command> --help`.
 */
import { Command, Option } from 'commander';
import { writeFile, rm, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import dotenv from 'dotenv';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (!process.env.LTV_SKIP_DOTENV) {
  dotenv.config({ quiet: true });
  dotenv.config({ path: path.join(ROOT, '.env'), quiet: true });
}

const { createApp } = await import('../src/app.js');
const { listCustomers, customerDetail, recentChanges } = await import('../src/analyze.js');
const { buildDashboard, inlineChartJs } = await import('../src/report/html.js');
const { buildInsights, money, pct } = await import('../src/insights.js');
const { formatExport } = await import('../src/export.js');
const { writeDemoCsv } = await import('../src/demo.js');
const { SEGMENTS, SEGMENT_BY_KEY } = await import('../src/segments.js');
const { createServer } = await import('../src/server.js');

const log = (/** @type {string} */ m) => console.error(m);
const color = process.stdout.isTTY && !process.env.NO_COLOR;
const bold = (/** @type {string} */ s) => (color ? `\x1b[1m${s}\x1b[0m` : s);
const dim = (/** @type {string} */ s) => (color ? `\x1b[2m${s}\x1b[0m` : s);

/** Plain text table. @param {string[]} head @param {(string|number)[][]} rows @param {boolean[]} [right] */
function table(head, rows, right = []) {
  const all = [head, ...rows.map((r) => r.map(String))];
  const w = head.map((_, i) => Math.max(...all.map((r) => String(r[i] ?? '').length)));
  const line = (/** @type {any[]} */ r) => r.map((c, i) => (right[i] ? String(c).padStart(w[i]) : String(c).padEnd(w[i]))).join('  ');
  return [bold(line(head)), ...rows.map(line)].join('\n');
}

/** @param {any} opts */
function envWith(opts) {
  const env = { ...process.env };
  if (opts.dbDir) env.PGLITE_DIR = opts.dbDir;
  if (opts.databaseUrl) env.DATABASE_URL = opts.databaseUrl;
  return env;
}

/** @param {any} cmd */
const globalOpts = (cmd) => cmd.optsWithGlobals();

/** @template T @param {any} cmd @param {(app: import('../src/app.js').App) => Promise<T>} fn @param {object} [extra] */
async function withApp(cmd, fn, extra = {}) {
  const o = globalOpts(cmd);
  const app = await createApp({ env: envWith(o), log, simulateOutage: o.simulateOutage ? String(o.simulateOutage).split(',') : undefined, ...extra });
  try {
    return await fn(app);
  } finally {
    await app.close();
  }
}

/** @param {any} summary */
function printSummary(summary) {
  const t = summary.totals;
  const cur = summary.currency;
  console.log(bold(`\nCustomer Lifetime Value - as of ${summary.asOf.slice(0, 10)} (${cur})`));
  console.log(`Customers ${t.customers.toLocaleString('en-US')} · orders ${t.orders.toLocaleString('en-US')} · revenue ${money(t.revenue, cur)} · AOV ${money(t.aov, cur)} · repeat rate ${pct(t.repeatRate)}`);
  console.log(`Avg LTV ${bold(money(t.avgTotalLtv, cur))} (${money(t.avgHistoricalLtv, cur)} to date + ${money(t.avgPredictedLtv, cur)} expected in ${summary.horizonMonths} mo${summary.grossMargin < 1 ? `, at ${pct(summary.grossMargin)} margin` : ''})`);
  console.log(`Expected revenue from existing customers, next ${summary.horizonMonths} mo: ${money(t.predictedRevenueNext, cur)}`);
  console.log(`Top 20% of customers = ${pct(t.top20RevenueShare)} of revenue · value at risk ${money(t.valueAtRisk, cur)}/yr${t.ltvToCac !== null ? ` · LTV:CAC ${t.ltvToCac}:1` : ''}`);
  console.log(dim(`Model: ${summary.model.name}${summary.model.reason ? ` (${summary.model.reason})` : ''} · at risk after ${summary.thresholds.riskDays}d, inactive after ${summary.thresholds.inactiveDays}d\n`));
  console.log(table(
    ['Segment', 'Customers', 'Share', 'Revenue', 'Rev share', 'Avg LTV', 'Avg days since order'],
    summary.segments.map((/** @type {any} */ s) => [s.label, s.customers, pct(s.share), money(s.revenue, cur), pct(s.revenueShare), money(s.avgLtv, cur), s.avgRecencyDays]),
    [false, true, true, true, true, true, true],
  ));
}

/** @param {any[]} rows @param {string} cur */
function printCustomers(rows, cur) {
  console.log(table(
    ['Customer', 'Email', 'Segment', 'Orders', 'Revenue', 'Last order', 'P(active)', 'Total LTV'],
    rows.map((c) => [String(c.name ?? c.id).slice(0, 28), String(c.email ?? '').slice(0, 34), SEGMENT_BY_KEY[c.segment]?.label ?? c.segment, c.orders, money(c.revenue, cur), `${c.recency_days}d`, pct(c.p_alive), money(c.total_ltv, cur)]),
    [false, false, false, true, true, true, true, true],
  ));
}

/** @param {string[] | undefined} pairs */
function parseMap(pairs) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const p of pairs ?? []) {
    const i = p.indexOf('=');
    if (i < 1) throw new Error(`--map expects field="Column Name", got "${p}"`);
    out[p.slice(0, i).trim()] = p.slice(i + 1).trim();
  }
  return out;
}

const program = new Command();
program
  .name('ltv')
  .description('Customer Lifetime Value calculator: import purchase history, predict LTV, segment VIP vs inactive customers, report and act.')
  .version('1.0.0')
  .option('--db-dir <dir>', 'embedded database folder (overrides PGLITE_DIR)')
  .option('--database-url <url>', 'PostgreSQL connection string (overrides DATABASE_URL)')
  .option('--simulate-outage <providers>', 'demo the AI fallback: pretend these providers are down (e.g. gemini,groq)')
  .showHelpAfterError();

program.command('init')
  .description('create the database tables (safe to run again)')
  .action(async (_o, cmd) => withApp(cmd, async (app) => {
    console.log(`Database ready (${app.db.engine}${app.db.engine === 'pglite' ? `: ${path.resolve(app.cfg.pgliteDir)}` : ''}).`);
  }));

program.command('import')
  .description('import orders from a CSV export (Shopify, Stripe, WooCommerce or any CSV)')
  .argument('<file>', 'CSV file')
  .addOption(new Option('--preset <name>', 'export format').choices(['auto', 'shopify', 'stripe', 'woocommerce', 'generic']).default('auto'))
  .option('--map <field=Column...>', 'map a column by hand, e.g. --map amount="Net Sales" email="Buyer"')
  .addOption(new Option('--date-format <fmt>', 'for dates like 03/04/2025').choices(['auto', 'dmy', 'mdy']).default('auto'))
  .option('--source <name>', 'source label; order ids are stored as <source>:<id>')
  .option('--dry-run', 'parse and show the mapping without writing')
  .option('--analyze', 'run the analysis right after the import')
  .action(async (file, o, cmd) => withApp(cmd, async (app) => {
    const opts = { preset: o.preset, overrides: parseMap(o.map), dateFormat: o.dateFormat, source: o.source };
    if (o.dryRun) {
      const { readOrdersCsv } = await import('../src/importers/csv.js');
      const r = await readOrdersCsv(file, { ...opts, baseCurrency: app.cfg.baseCurrency, fxRates: app.cfg.fxRates });
      console.log(`Format: ${r.preset} · delimiter "${r.delimiter}" · ${r.rows} rows -> ${r.orders.length} orders (${r.merged} line-item rows merged), ${r.skipped.length} skipped`);
      console.log(table(['Field', 'Column'], Object.entries(r.mapping)));
      if (r.orders[0]) console.log(dim(`First order: ${JSON.stringify(r.orders[0])}`));
      for (const s of r.skipped.slice(0, 10)) console.log(dim(`  line ${s.line}: ${s.reason}`));
      return;
    }
    const r = await app.importFile(file, opts);
    console.log(`Imported ${r.orders} orders (${r.inserted} new, ${r.updated} updated) for ${r.customers} customers · format ${r.preset} · ${r.merged} line-item rows merged.`);
    if (r.skipped.length) {
      const reasons = new Map();
      for (const s of r.skipped) reasons.set(s.reason, (reasons.get(s.reason) ?? 0) + 1);
      console.log(`Skipped ${r.skipped.length} rows:`);
      for (const [reason, n] of [...reasons].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(dim(`  ${n} x ${reason}`));
    }
    if (o.analyze) {
      const a = await app.analyze({ ai: false });
      printSummary(a.summary);
    }
  }));

program.command('analyze')
  .description('fit the LTV model, score and segment every customer, record segment moves and send alerts')
  .option('--as-of <date>', 'analysis date (default: now)')
  .option('--heuristic', 'skip the probabilistic model and use the simple heuristic')
  .option('--no-ai', 'rule-based insights only')
  .option('--no-alerts', 'do not send segment-move alerts')
  .option('--dry-run-alerts', 'print the alert instead of sending it')
  .option('--json', 'print the summary as JSON')
  .action(async (o, cmd) => withApp(cmd, async (app) => {
    const asOf = o.asOf ? new Date(o.asOf) : new Date();
    if (Number.isNaN(asOf.getTime())) throw new Error(`bad --as-of date: ${o.asOf}`);
    const a = await app.analyze({ asOf, forceModel: o.heuristic ? 'heuristic' : 'auto', ai: o.ai, notify: o.alerts, dryRunAlerts: o.dryRunAlerts });
    if (o.json) { console.log(JSON.stringify({ summary: a.summary, insights: a.insights, changes: a.changes }, null, 2)); return; }
    if (!a.summary.totals.customers) { console.log('No paid orders found. Import some first: ltv import <file.csv>'); return; }
    printSummary(a.summary);
    console.log(bold(`\n${a.insights.headline}`) + dim(`  [${a.insights.source}]`));
    for (const f of a.insights.findings) console.log(`  - ${f}`);
    if (a.changes.length) console.log(`\n${a.changes.length} customers changed segment since the last run (ltv changes).`);
    if (a.alert) console.log(dim(`Alerts: ${a.alert.count} important moves · ${a.alert.reason}`));
    if (a.alert?.text && (o.dryRunAlerts || !app.cfg.alerts.webhookUrl) && a.alert.count) console.log(`\n${a.alert.text}`);
  }));

program.command('segments')
  .description('show the latest segment summary and the play for each segment')
  .action(async (_o, cmd) => withApp(cmd, async (app) => {
    const s = await app.latest();
    if (!s) throw new Error('no analysis yet: run `ltv analyze`');
    printSummary(s);
    console.log('');
    for (const seg of SEGMENTS) console.log(`${bold(seg.label)}: ${seg.play}\n  ${dim(`Channel: ${seg.channel}`)}`);
  }));

program.command('customers')
  .description('list customers by lifetime value')
  .addOption(new Option('--segment <key>', 'filter by segment').choices(SEGMENTS.map((s) => s.key)))
  .option('--limit <n>', 'rows', '20')
  .option('--search <text>', 'match id, email or name')
  .addOption(new Option('--sort <by>', 'sort order').choices(['total_ltv', 'predicted_ltv', 'revenue', 'recency', 'p_alive']).default('total_ltv'))
  .action(async (o, cmd) => withApp(cmd, async (app) => {
    const rows = await listCustomers(app.db, { segment: o.segment, limit: Number(o.limit), search: o.search, sort: o.sort });
    if (!rows.length) { console.log('No customers (run `ltv analyze` first?).'); return; }
    printCustomers(rows, app.cfg.baseCurrency);
  }));

program.command('customer')
  .description('one customer: metrics, orders, segment history')
  .argument('<id>', 'customer id or email')
  .action(async (id, _o, cmd) => withApp(cmd, async (app) => {
    const d = await customerDetail(app.db, id);
    if (!d) throw new Error(`customer not found: ${id}`);
    const c = d.customer, cur = app.cfg.baseCurrency;
    console.log(bold(`${c.name ?? c.id} <${c.email ?? '-'}>`) + `  ${SEGMENT_BY_KEY[c.segment]?.label ?? 'not analyzed'}`);
    if (c.segment) {
      console.log(`Orders ${c.orders} · revenue ${money(c.revenue, cur)} · AOV ${money(c.aov, cur)} · last order ${c.recency_days}d ago · avg gap ${c.avg_gap_days ?? '-'}d`);
      console.log(`P(active) ${pct(c.p_alive)} · expected orders ${Number(c.expected_orders).toFixed(2)} · LTV ${money(c.historical_ltv, cur)} to date + ${money(c.predicted_ltv, cur)} expected = ${bold(money(c.total_ltv, cur))} (top ${Math.max(1, Math.round((1 - c.ltv_percentile) * 100))}%) · RFM ${c.r_score}${c.f_score}${c.m_score}`);
      console.log(dim(`Next action: ${SEGMENT_BY_KEY[c.segment].play}`));
    }
    console.log('');
    console.log(table(['Date', 'Order', 'Amount', 'Refunded', 'Status'], d.orders.slice(0, 30).map((x) => [new Date(x.ordered_at).toISOString().slice(0, 10), x.id, money(x.amount, cur), x.refunded_amount ? money(x.refunded_amount, cur) : '', x.status]), [false, false, true, true, false]));
    if (d.segmentHistory.length) console.log('\n' + d.segmentHistory.map((h) => `${new Date(h.changed_at).toISOString().slice(0, 10)}  ${h.from_segment ?? '-'} -> ${h.to_segment}`).join('\n'));
  }));

program.command('changes')
  .description('customers who changed segment recently (sales triggers)')
  .option('--days <n>', 'look-back window', '30')
  .action(async (o, cmd) => withApp(cmd, async (app) => {
    const rows = await recentChanges(app.db, { sinceDays: Number(o.days) });
    if (!rows.length) { console.log(`No segment moves in the last ${o.days} days.`); return; }
    console.log(table(['Customer', 'Email', 'From', 'To', 'Total LTV', 'When'], rows.map((r) => [r.name ?? r.customer_id, r.email ?? '', SEGMENT_BY_KEY[r.from_segment]?.label ?? '-', SEGMENT_BY_KEY[r.to_segment]?.label ?? r.to_segment, money(r.total_ltv, app.cfg.baseCurrency), new Date(r.changed_at).toISOString().slice(0, 10)]), [false, false, false, false, true, false]));
  }));

program.command('report')
  .description('write the HTML dashboard (self-contained, works offline, Chart.js inlined)')
  .option('--out <file>', 'output file', 'ltv-report.html')
  .option('--title <text>', 'report title (e.g. the client name)')
  .option('--no-ai', 'rule-based insights only')
  .action(async (o, cmd) => withApp(cmd, async (app) => {
    const summary = await app.latest();
    if (!summary) throw new Error('no analysis yet: run `ltv analyze`');
    const insights = await buildInsights(summary, { ai: o.ai ? app.ai : null, onWarn: log });
    const html = await buildDashboard(app.db, { summary, insights, chartJs: await inlineChartJs(), title: o.title });
    await writeFile(o.out, html);
    console.log(`Report written: ${path.resolve(o.out)} (insights: ${insights.source})`);
  }));

program.command('export')
  .description('export customers with LTV and segment (CRM CSV, JSON, Meta / Google ads audiences)')
  .addOption(new Option('--segment <key>', 'only this segment').choices(SEGMENTS.map((s) => s.key)))
  .addOption(new Option('--format <fmt>', 'csv = CRM/spreadsheet, meta = Meta custom audience with value, google = Customer Match').choices(['csv', 'json', 'meta', 'google']).default('csv'))
  .option('--out <file>', 'output file (default: stdout)')
  .action(async (o, cmd) => withApp(cmd, async (app) => {
    const rows = await listCustomers(app.db, { segment: o.segment, limit: 100_000 });
    const text = formatExport(rows, o.format);
    if (o.out) { await writeFile(o.out, text); console.error(`Exported ${rows.length} customers to ${path.resolve(o.out)}`); } else process.stdout.write(text);
  }));

program.command('serve')
  .description('start the API + live dashboard (Express)')
  .option('--port <n>', 'port (default PORT or 3000)')
  .option('--host <host>', 'bind address (default HOST, or 127.0.0.1 when no LTV_API_KEY)')
  .option('--analyze-every <hours>', 're-run the analysis on a schedule (and send alerts)')
  .action(async (o, cmd) => {
    const g = globalOpts(cmd);
    const app = await createApp({ env: envWith(g), log, simulateOutage: g.simulateOutage ? String(g.simulateOutage).split(',') : undefined });
    const port = Number(o.port ?? app.cfg.server.port);
    const host = o.host ?? process.env.HOST ?? (app.cfg.server.apiKey ? '0.0.0.0' : '127.0.0.1');
    if (!app.cfg.server.apiKey && !/^(127\.0\.0\.1|localhost|::1)$/.test(host)) log('WARNING: no LTV_API_KEY set and the server is reachable from the network; customer data is exposed.');
    const server = createServer(app, { log }).listen(port, host, () => {
      console.log(`LTV dashboard on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}  (db: ${app.db.engine}${app.cfg.server.apiKey ? ', API key required' : ', read-only, local only'})`);
    });
    /** @type {NodeJS.Timeout | undefined} */
    let timer;
    if (o.analyzeEvery) {
      const ms = Number(o.analyzeEvery) * 3_600_000;
      if (!(ms >= 60_000)) throw new Error('--analyze-every must be at least 0.0167 hours (1 minute)');
      const tick = async () => {
        try { const a = await app.analyze(); log(`[schedule] analysis done: ${a.summary.totals.customers} customers, ${a.changes.length} moves, alert: ${a.alert?.reason ?? '-'}`); } catch (err) { log(`[schedule] analysis failed: ${/** @type {Error} */ (err).message}`); }
      };
      timer = setInterval(tick, ms);
      tick();
    }
    const stop = async () => { clearInterval(timer); server.close(); await app.close(); process.exit(0); };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });

program.command('demo')
  .description('generate a realistic demo store, import, analyze and write the dashboard (no keys needed)')
  .option('--customers <n>', 'number of customers', '1500')
  .option('--months <n>', 'months of history', '24')
  .option('--seed <n>', 'random seed', '42')
  .option('--out <file>', 'report file', 'ltv-demo-report.html')
  .option('--no-ai', 'rule-based insights only')
  .action(async (o, cmd) => {
    const g = globalOpts(cmd);
    const dir = g.dbDir ?? './data/demo';
    if (!g.databaseUrl) await rm(dir, { recursive: true, force: true });
    await mkdir('./data', { recursive: true });
    const csv = './data/demo-orders.csv';
    const rows = await writeDemoCsv(csv, { customers: Number(o.customers), months: Number(o.months), seed: Number(o.seed) });
    console.log(`Generated ${rows} demo orders -> ${path.resolve(csv)}`);
    const env = { ...envWith({ ...g, dbDir: dir }), FX_RATES: process.env.FX_RATES || 'EUR=1.08', GROSS_MARGIN: process.env.GROSS_MARGIN || '0.6', CAC: process.env.CAC || '45' };
    const app = await createApp({ env, log, simulateOutage: g.simulateOutage ? String(g.simulateOutage).split(',') : undefined });
    try {
      const imp = await app.importFile(csv);
      console.log(`Imported ${imp.orders} orders for ${imp.customers} customers (${imp.skipped.length} skipped).`);
      const a = await app.analyze({ ai: o.ai, notify: false });
      printSummary(a.summary);
      const html = await buildDashboard(app.db, { summary: a.summary, insights: a.insights, chartJs: await inlineChartJs(), title: 'Demo Store - Customer Lifetime Value' });
      await writeFile(o.out, html);
      console.log(`\n${bold(a.insights.headline)}  ${dim(`[${a.insights.source}]`)}`);
      console.log(`\nDashboard: ${path.resolve(o.out)}`);
      console.log(dim(`Explore: ltv --db-dir ${dir} customers --segment vip_slipping   |   ltv --db-dir ${dir} serve`));
    } finally {
      await app.close();
    }
  });

program.command('doctor')
  .description('check configuration, database and AI providers')
  .option('--ping', 'send a tiny prompt to every configured AI model')
  .action(async (o, cmd) => withApp(cmd, async (app) => {
    const { cfg, db } = app;
    const [counts] = await db.query('SELECT (SELECT count(*) FROM customers)::int AS customers, (SELECT count(*) FROM orders)::int AS orders, (SELECT max(ordered_at) FROM orders) AS last_order');
    const s = await app.latest();
    console.log(`Database      ${db.engine}${db.engine === 'pglite' ? ` (${path.resolve(cfg.pgliteDir)})` : ''} · ${counts.customers} customers · ${counts.orders} orders${counts.last_order ? ` · last order ${new Date(counts.last_order).toISOString().slice(0, 10)}` : ''}`);
    console.log(`Last analysis ${s ? `${s.asOf.slice(0, 10)} (${s.model.name})` : 'never - run `ltv analyze`'}`);
    console.log(`Currency      ${cfg.baseCurrency}${Object.keys(cfg.fxRates).length ? ` · FX ${Object.entries(cfg.fxRates).map(([k, v]) => `${k}=${v}`).join(', ')}` : ''} · margin ${pct(cfg.grossMargin)} · horizon ${cfg.horizonMonths} mo · discount ${pct(cfg.discountRate)}/yr${cfg.cac ? ` · CAC ${cfg.cac}` : ''}`);
    console.log(`Segments      VIP top ${pct(cfg.segments.vipShare)} · risk ${cfg.segments.riskDays}${cfg.segments.riskDays === 'auto' ? '' : 'd'} · inactive ${cfg.segments.inactiveDays}${cfg.segments.inactiveDays === 'auto' ? '' : 'd'}`);
    console.log(`Alerts        ${cfg.alerts.webhookUrl ? `webhook ${new URL(cfg.alerts.webhookUrl).hostname}` : 'off (set ALERT_WEBHOOK_URL)'}`);
    console.log(`API           ${cfg.server.apiKey ? 'LTV_API_KEY set (read + write)' : 'no LTV_API_KEY: local read-only'}`);
    const st = app.ai.status();
    console.log(`AI models     ${st.filter((x) => x.enabled).length}/${st.length} configured${st.some((x) => x.enabled) ? '' : ' (insights fall back to rules; add GEMINI_API_KEY etc.)'}`);
    for (const t of st) {
      let line = `  ${t.enabled ? '+' : '-'} ${t.id}${t.enabled ? '' : dim(` (${t.disabledReason})`)}`;
      if (o.ping && t.enabled) {
        try {
          const r = await app.ai.generate({ only: t.id, messages: [{ role: 'user', content: 'Reply with OK' }], maxTokens: 1024, timeoutMs: 15000, totalBudgetMs: 15000 });
          line += ` -> ok ${r.ms}ms`;
        } catch (err) { line += ` -> ${/** @type {any} */ (err).attempts?.[0]?.kind ?? /** @type {Error} */ (err).message}`; }
      }
      console.log(line);
    }
  }));

program.command('reset')
  .description('delete all imported data and results')
  .requiredOption('--yes', 'confirm')
  .action(async (_o, cmd) => withApp(cmd, async (app) => {
    await app.db.exec('TRUNCATE segment_changes, customer_metrics, analysis_runs, orders, customers RESTART IDENTITY CASCADE');
    console.log('All data deleted.');
  }));

try {
  await program.parseAsync(process.argv);
} catch (err) {
  console.error(`Error: ${/** @type {Error} */ (err).message}`);
  process.exitCode = 1;
}
