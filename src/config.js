// @ts-check
/**
 * Runtime configuration, read once from the environment.
 * Every value has a safe default so `ltv demo` works with an empty .env.
 */

/** @param {string | undefined} v @param {number} d */
const num = (v, d) => {
  if (v === undefined || v === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

/** @param {string | undefined} v @returns {number | 'auto'} */
const daysOrAuto = (v) => (!v || v === 'auto' ? 'auto' : num(v, 0) || 'auto');

/**
 * Parse "EUR=1.08,GBP=1.27" into { EUR: 1.08, GBP: 1.27 } (rates to the base currency).
 * @param {string | undefined} spec
 */
export function parseFxRates(spec) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const part of (spec ?? '').split(',')) {
    const [cur, rate] = part.split('=').map((s) => s?.trim());
    if (cur && rate && Number.isFinite(Number(rate))) out[cur.toUpperCase()] = Number(rate);
  }
  return out;
}

/** @param {Record<string, string | undefined>} [env] */
export function loadConfig(env = process.env) {
  return {
    /** postgres://... -> real PostgreSQL. Empty -> embedded PostgreSQL (PGlite) in PGLITE_DIR. */
    databaseUrl: env.DATABASE_URL || '',
    pgliteDir: env.PGLITE_DIR || './data/pglite',
    baseCurrency: (env.BASE_CURRENCY || 'USD').toUpperCase(),
    fxRates: parseFxRates(env.FX_RATES),
    /** Gross margin applied to revenue to get profit-based LTV (0-1). */
    grossMargin: Math.min(1, Math.max(0, num(env.GROSS_MARGIN, 1))),
    /** Prediction horizon in months. */
    horizonMonths: Math.max(1, num(env.HORIZON_MONTHS, 12)),
    /** Annual discount rate for future cash flows (0.1 = 10%). */
    discountRate: Math.max(0, num(env.DISCOUNT_RATE, 0.1)),
    /** Customer acquisition cost for LTV:CAC ratio (0 = not shown). */
    cac: Math.max(0, num(env.CAC, 0)),
    segments: {
      /** Top share of customers by LTV that count as VIP (0.1 = top 10%). */
      vipShare: Math.min(0.5, Math.max(0.01, num(env.VIP_SHARE, 0.1))),
      /** Days without an order before an active customer is "at risk". 'auto' = from the store's buying cycle. */
      riskDays: daysOrAuto(env.RISK_DAYS),
      /** Days without an order before a customer is "inactive". 'auto' = 2 x riskDays (min 120). */
      inactiveDays: daysOrAuto(env.INACTIVE_DAYS),
      /** First order within this many days -> "new". */
      newDays: num(env.NEW_DAYS, 30),
      /** Minimum orders for "loyal". */
      loyalOrders: num(env.LOYAL_ORDERS, 3),
    },
    server: {
      port: num(env.PORT, 3000),
      /** Required for POST /api/orders and POST /api/analyze. Empty -> write endpoints disabled. */
      apiKey: env.LTV_API_KEY || '',
    },
    alerts: {
      /** Slack/Discord/Teams-compatible incoming webhook or any JSON endpoint. */
      webhookUrl: env.ALERT_WEBHOOK_URL || '',
      /** Only alert on moves of customers worth at least this much (total LTV). */
      minValue: num(env.ALERT_MIN_VALUE, 0),
    },
  };
}

/** @typedef {ReturnType<typeof loadConfig>} Config */
