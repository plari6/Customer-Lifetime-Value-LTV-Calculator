// @ts-check
/**
 * Service layer shared by the CLI and the HTTP server.
 */
import { loadConfig } from './config.js';
import { openDb } from './db/index.js';
import { readOrdersCsv, normalizeRecords } from './importers/csv.js';
import { ingestOrders } from './ingest.js';
import { latestRun, runAnalysis } from './analyze.js';
import { buildInsights } from './insights.js';
import { notifyChanges } from './alerts.js';
import { createRouterFromEnv } from './ai/index.js';

/**
 * @param {object} [opts]
 * @param {Record<string, string | undefined>} [opts.env]
 * @param {boolean} [opts.memory]         in-memory database (tests)
 * @param {import('./ai/index.js').LLMRouter | null} [opts.ai]   override (tests); undefined -> from env
 * @param {typeof fetch} [opts.fetchImpl]
 * @param {(msg: string) => void} [opts.log]
 * @param {string[]} [opts.simulateOutage]
 */
export async function createApp({ env = process.env, memory = false, ai, fetchImpl, log = () => {}, simulateOutage } = {}) {
  const cfg = loadConfig(env);
  const db = await openDb({ databaseUrl: cfg.databaseUrl, pgliteDir: cfg.pgliteDir, memory });
  const router = ai !== undefined ? ai : createRouterFromEnv(env, {
    fetchImpl,
    simulate: simulateOutage,
    onEvent: (e) => { if (e.type === 'failure') log(`[ai] ${e.target} ${e.kind} -> next model`); },
  });
  /** @type {import('./insights.js').Insights | null} */
  let lastInsights = null;

  return {
    cfg,
    db,
    ai: router,

    /**
     * @param {string} file
     * @param {{ preset?: string, overrides?: Record<string, string>, dateFormat?: 'auto'|'dmy'|'mdy', source?: string }} [o]
     */
    async importFile(file, o = {}) {
      const parsed = await readOrdersCsv(file, { ...o, baseCurrency: cfg.baseCurrency, fxRates: cfg.fxRates });
      const written = await ingestOrders(db, parsed.orders, { source: parsed.source });
      return { ...parsed, ...written, orders: parsed.orders.length };
    },

    /**
     * Import JSON records (API / webhooks). Keys may be canonical names or any known alias.
     * @param {Record<string, unknown>[]} records
     * @param {{ source?: string, dateFormat?: 'auto'|'dmy'|'mdy' }} [o]
     */
    async importRecords(records, o = {}) {
      const headers = [...new Set(records.flatMap((r) => Object.keys(r)))];
      const parsed = await normalizeRecords(records, headers, { ...o, source: o.source ?? 'api', baseCurrency: cfg.baseCurrency, fxRates: cfg.fxRates });
      const written = await ingestOrders(db, parsed.orders, { source: parsed.source });
      return { ...parsed, ...written, orders: parsed.orders.length };
    },

    /**
     * @param {{ asOf?: Date, forceModel?: 'auto'|'heuristic', ai?: boolean, notify?: boolean, dryRunAlerts?: boolean }} [o]
     */
    async analyze(o = {}) {
      const result = await runAnalysis(db, cfg, o);
      const insights = await buildInsights(result.summary, { ai: o.ai === false ? null : router, onWarn: log });
      lastInsights = insights;
      const alert = o.notify === false ? null : await notifyChanges(result.changes, cfg, { fetchImpl, dryRun: o.dryRunAlerts });
      return { ...result, insights, alert };
    },

    /** Latest stored summary (or null when analyze never ran). */
    async latest() {
      const run = await latestRun(db);
      return run ? /** @type {ReturnType<typeof import('./analyze.js').summarize>} */ (typeof run.summary === 'string' ? JSON.parse(run.summary) : run.summary) : null;
    },

    /** Insights for the latest run: cached from analyze, else rule-based (no AI call on page views). */
    async insightsFor(/** @type {any} */ summary) {
      if (lastInsights) return lastInsights;
      return buildInsights(summary, { ai: null });
    },

    close: () => db.close(),
  };
}

/** @typedef {Awaited<ReturnType<typeof createApp>>} App */
