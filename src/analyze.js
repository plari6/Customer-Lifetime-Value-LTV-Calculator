// @ts-check
/**
 * The analysis run: pull per-customer purchase history from PostgreSQL, fit the CLV models,
 * compute historical / predicted / total LTV, RFM scores and segments, store a snapshot
 * and record segment moves (the sales triggers).
 */
import {
  fitGammaGamma, fitIsUsable, fitMbgNbd, freqValueCorrelation, ggExpectedValue, mbgExpected, mbgProbAlive,
} from './model/clv.js';
import { assignSegment, quintileScores, resolveThresholds, SEGMENTS } from './segments.js';

const DAY = 86_400_000;
const WEEKS_PER_MONTH = 52 / 12;
const MIN_CUSTOMERS_FOR_MODEL = 50;
const MIN_REPEATERS_FOR_MODEL = 20;

/** @param {number} n */
const r2 = (n) => Math.round(n * 100) / 100;

/**
 * Per-customer aggregates. A fully refunded order counts as no purchase; partial refunds reduce revenue.
 * @param {import('./db/index.js').Db} db
 * @param {Date} asOf
 */
export async function loadCustomerHistory(db, asOf) {
  return db.query(
    `SELECT c.id, c.email, c.name, c.country,
            count(*)::int AS orders,
            count(DISTINCT date_trunc('day', o.ordered_at))::int AS purchase_days,
            sum(o.amount - o.refunded_amount)::float8 AS revenue,
            min(o.ordered_at) AS first_at,
            max(o.ordered_at) AS last_at
       FROM customers c
       JOIN orders o ON o.customer_id = c.id
      WHERE o.status = 'paid' AND o.ordered_at <= $1
      GROUP BY c.id, c.email, c.name, c.country`,
    [asOf.toISOString()],
  );
}

/**
 * Pure computation (no DB) - exported for tests.
 * @param {any[]} rows from loadCustomerHistory
 * @param {import('./config.js').Config} cfg
 * @param {Date} asOf
 * @param {{ forceModel?: 'auto' | 'heuristic' }} [opts]
 */
export function computeMetrics(rows, cfg, asOf, { forceModel = 'auto' } = {}) {
  const now = asOf.getTime();
  const horizonWeeks = cfg.horizonMonths * WEEKS_PER_MONTH;
  const margin = cfg.grossMargin;

  const base = rows.map((row) => {
    const first = new Date(row.first_at).getTime();
    const last = new Date(row.last_at).getTime();
    const orders = Number(row.orders);
    const revenue = Math.max(0, Number(row.revenue));
    const x = Math.max(0, Number(row.purchase_days) - 1);
    const tenureDays = Math.max(0, (now - first) / DAY);
    const recencyDays = Math.max(0, (now - last) / DAY);
    return {
      id: String(row.id), email: row.email ?? null, name: row.name ?? null, country: row.country ?? null,
      orders, revenue, aov: orders ? revenue / orders : 0,
      firstOrderAt: new Date(first), lastOrderAt: new Date(last),
      recencyDays, tenureDays,
      avgGapDays: x > 0 ? (last - first) / DAY / x : null,
      rf: { x, tx: (last - first) / DAY / 7, T: Math.max(tenureDays / 7, 1 / 7) },
    };
  });

  // ---- model fit ----
  const repeaters = base.filter((c) => c.rf.x > 0).length;
  /** @type {{ name: string, reason?: string, mbg?: any, gg?: any, freqValueCorr?: number }} */
  let model = { name: 'heuristic' };
  if (forceModel === 'auto' && base.length >= MIN_CUSTOMERS_FOR_MODEL && repeaters >= MIN_REPEATERS_FOR_MODEL) {
    try {
      const mbg = fitMbgNbd(base.map((c) => c.rf));
      const spend = base.filter((c) => c.aov > 0).map((c) => ({ n: c.orders, m: c.aov }));
      const gg = fitGammaGamma(spend);
      if (fitIsUsable(mbg.params, gg.params)) {
        model = { name: 'mbg-nbd+gamma-gamma', mbg: mbg.params, gg: gg.params, freqValueCorr: freqValueCorrelation(spend) };
      } else model.reason = 'model fit not usable (degenerate parameters)';
    } catch (err) {
      model.reason = `model fit failed: ${/** @type {Error} */ (err).message}`;
    }
  } else if (forceModel === 'auto') {
    model.reason = `not enough history for the probabilistic model (${base.length} customers, ${repeaters} repeat; needs ${MIN_CUSTOMERS_FOR_MODEL}/${MIN_REPEATERS_FOR_MODEL})`;
  } else model.reason = 'forced';

  // Heuristic fallback inputs: population purchase rate and buying gap.
  const totalOrders = base.reduce((s, c) => s + c.orders, 0);
  const totalWeeks = base.reduce((s, c) => s + Math.max(c.rf.T, 4), 0);
  const popRate = totalWeeks ? totalOrders / totalWeeks : 0; // orders per customer-week
  const gaps = base.map((c) => c.avgGapDays).filter((g) => g !== null);
  const popGap = gaps.length ? /** @type {number[]} */ (gaps).sort((a, b) => a - b)[gaps.length >> 1] : 90;
  const popAov = totalOrders ? base.reduce((s, c) => s + c.revenue, 0) / totalOrders : 0;

  const monthlyDiscount = Array.from({ length: Math.ceil(cfg.horizonMonths) }, (_, k) => 1 / Math.pow(1 + cfg.discountRate, (k + 1) / 12));

  const computed = base.map((c) => {
    let pAlive, expectedOrders, discountedOrders, expectedAov;
    if (model.mbg) {
      pAlive = c.rf.x === 0 && c.rf.T < 1 ? 1 : mbgProbAlive(c.rf, model.mbg);
      let prev = 0;
      discountedOrders = 0;
      for (let k = 0; k < monthlyDiscount.length; k++) {
        const t = Math.min(horizonWeeks, (k + 1) * WEEKS_PER_MONTH);
        const e = mbgExpected(t, c.rf, model.mbg);
        discountedOrders += (e - prev) * monthlyDiscount[k];
        prev = e;
      }
      expectedOrders = prev;
      expectedAov = c.aov > 0 ? ggExpectedValue({ n: c.orders, m: c.aov }, model.gg) : 0;
    } else {
      // Heuristic: own purchase rate shrunk toward the population rate, decayed by time since last order vs usual gap.
      const weeks = Math.max(c.rf.T, 4);
      const rate = (c.orders + popRate * 8) / (weeks + 8);
      const gap = c.avgGapDays ?? popGap;
      pAlive = Math.exp(-Math.max(0, c.recencyDays - gap) / Math.max(gap * 1.5, 30));
      expectedOrders = rate * horizonWeeks * pAlive;
      discountedOrders = expectedOrders * (monthlyDiscount.reduce((s, d) => s + d, 0) / monthlyDiscount.length);
      expectedAov = c.aov > 0 ? (c.revenue + popAov * 2) / (c.orders + 2) : 0;
    }
    const historicalLtv = c.revenue * margin;
    const predictedLtv = discountedOrders * expectedAov * margin;
    return {
      ...c,
      pAlive: Math.min(1, Math.max(0, pAlive)),
      expectedOrders,
      expectedAov,
      historicalLtv,
      predictedLtv,
      totalLtv: historicalLtv + predictedLtv,
      /** What this customer used to be worth per year (revenue x margin); the "value at risk" if they leave. */
      annualValue: (c.revenue / Math.max(c.tenureDays, 90)) * 365 * margin,
    };
  });

  // ---- ranks, RFM, segments ----
  const thresholds = resolveThresholds(computed, cfg.segments);
  const sorted = computed.map((c, i) => [c.totalLtv, i]).sort((a, b) => a[0] - b[0]);
  const pct = new Array(computed.length);
  sorted.forEach(([, i], rank) => { pct[i] = computed.length > 1 ? rank / (computed.length - 1) : 1; });
  const R = quintileScores(computed.map((c) => c.recencyDays), false);
  const F = quintileScores(computed.map((c) => c.orders), true);
  const M = quintileScores(computed.map((c) => c.revenue), true);

  const customers = computed.map((c, i) => {
    const withPct = { ...c, ltvPercentile: pct[i], rScore: R[i], fScore: F[i], mScore: M[i] };
    return { ...withPct, segment: assignSegment(withPct, thresholds) };
  }).sort((a, b) => b.totalLtv - a.totalLtv);

  return { customers, model, thresholds, asOf };
}

/**
 * @param {ReturnType<typeof computeMetrics>} result
 * @param {import('./config.js').Config} cfg
 */
export function summarize({ customers, model, thresholds, asOf }, cfg) {
  const n = customers.length;
  const revenue = customers.reduce((s, c) => s + c.revenue, 0);
  const orders = customers.reduce((s, c) => s + c.orders, 0);
  const predicted = customers.reduce((s, c) => s + c.predictedLtv, 0);
  const totalLtv = customers.reduce((s, c) => s + c.totalLtv, 0);
  const byRevenue = [...customers].sort((a, b) => b.revenue - a.revenue);
  const top20 = byRevenue.slice(0, Math.max(1, Math.round(n * 0.2))).reduce((s, c) => s + c.revenue, 0);
  const repeat = customers.filter((c) => c.orders > 1).length;

  const segments = SEGMENTS.map((s) => {
    const list = customers.filter((c) => c.segment === s.key);
    const segRevenue = list.reduce((a, c) => a + c.revenue, 0);
    const segPredicted = list.reduce((a, c) => a + c.predictedLtv, 0);
    return {
      key: s.key, label: s.label, color: s.color, play: s.play, channel: s.channel, who: s.who,
      customers: list.length,
      share: n ? list.length / n : 0,
      revenue: r2(segRevenue),
      revenueShare: revenue ? segRevenue / revenue : 0,
      avgLtv: list.length ? r2(list.reduce((a, c) => a + c.totalLtv, 0) / list.length) : 0,
      avgOrders: list.length ? r2(list.reduce((a, c) => a + c.orders, 0) / list.length) : 0,
      avgRecencyDays: list.length ? Math.round(list.reduce((a, c) => a + c.recencyDays, 0) / list.length) : 0,
      predicted: r2(segPredicted),
      annualValue: r2(list.reduce((a, c) => a + c.annualValue, 0)),
    };
  });
  const seg = Object.fromEntries(segments.map((s) => [s.key, s]));
  const avgTotalLtv = n ? totalLtv / n : 0;

  return {
    asOf: asOf.toISOString(),
    currency: cfg.baseCurrency,
    grossMargin: cfg.grossMargin,
    horizonMonths: cfg.horizonMonths,
    model: {
      name: model.name,
      reason: model.reason ?? null,
      params: model.mbg ? { ...model.mbg, ...model.gg } : null,
      freqValueCorr: model.freqValueCorr ?? null,
    },
    thresholds,
    totals: {
      customers: n,
      orders,
      revenue: r2(revenue),
      aov: orders ? r2(revenue / orders) : 0,
      avgOrdersPerCustomer: n ? r2(orders / n) : 0,
      repeatRate: n ? repeat / n : 0,
      avgHistoricalLtv: n ? r2((revenue * cfg.grossMargin) / n) : 0,
      avgPredictedLtv: n ? r2(predicted / n) : 0,
      avgTotalLtv: r2(avgTotalLtv),
      predictedRevenueNext: r2(predicted / (cfg.grossMargin || 1)),
      top20RevenueShare: revenue ? top20 / revenue : 0,
      vipRevenueShare: seg.vip.revenueShare + seg.vip_slipping.revenueShare,
      valueAtRisk: r2(seg.vip_slipping.annualValue + seg.at_risk.annualValue),
      ltvToCac: cfg.cac > 0 ? r2(avgTotalLtv / cfg.cac) : null,
      cac: cfg.cac || null,
    },
    segments,
  };
}

/**
 * Full run: load, compute, store, diff segments.
 * @param {import('./db/index.js').Db} db
 * @param {import('./config.js').Config} cfg
 * @param {{ asOf?: Date, forceModel?: 'auto' | 'heuristic' }} [opts]
 */
export async function runAnalysis(db, cfg, { asOf = new Date(), forceModel = 'auto' } = {}) {
  const rows = await loadCustomerHistory(db, asOf);
  const result = computeMetrics(rows, cfg, asOf, { forceModel });
  const summary = summarize(result, cfg);
  const changes = await persist(db, result, summary);
  return { ...result, summary, changes };
}

/**
 * @param {import('./db/index.js').Db} db
 * @param {ReturnType<typeof computeMetrics>} result
 * @param {ReturnType<typeof summarize>} summary
 */
async function persist(db, { customers, model, asOf }, summary) {
  return db.transaction(async (tx) => {
    const prev = new Map((await tx.query('SELECT customer_id, segment FROM customer_metrics')).map((r) => [r.customer_id, r.segment]));
    const firstRun = prev.size === 0;
    await tx.query('DELETE FROM customer_metrics');
    const CH = 500;
    for (let i = 0; i < customers.length; i += CH) {
      const ch = customers.slice(i, i + CH);
      /** @param {(c: typeof ch[number]) => unknown} f */
      const col = (f) => ch.map(f);
      await tx.query(
        `INSERT INTO customer_metrics (customer_id, orders, revenue, aov, first_order_at, last_order_at, recency_days, tenure_days,
            avg_gap_days, p_alive, expected_orders, expected_aov, historical_ltv, predicted_ltv, total_ltv, ltv_percentile,
            r_score, f_score, m_score, segment, model, computed_at)
         SELECT u.*, $21::text, $22::timestamptz FROM unnest($1::text[], $2::int[], $3::numeric[], $4::numeric[], $5::timestamptz[], $6::timestamptz[],
            $7::int[], $8::int[], $9::numeric[], $10::numeric[], $11::numeric[], $12::numeric[], $13::numeric[], $14::numeric[],
            $15::numeric[], $16::numeric[], $17::smallint[], $18::smallint[], $19::smallint[], $20::text[]) AS u`,
        [
          col((c) => c.id), col((c) => c.orders), col((c) => r2(c.revenue)), col((c) => r2(c.aov)),
          col((c) => c.firstOrderAt.toISOString()), col((c) => c.lastOrderAt.toISOString()),
          col((c) => Math.floor(c.recencyDays)), col((c) => Math.floor(c.tenureDays)),
          col((c) => (c.avgGapDays === null ? null : Math.round(c.avgGapDays * 10) / 10)),
          col((c) => Math.round(c.pAlive * 1e4) / 1e4), col((c) => Math.round(c.expectedOrders * 1000) / 1000),
          col((c) => r2(c.expectedAov)), col((c) => r2(c.historicalLtv)), col((c) => r2(c.predictedLtv)),
          col((c) => r2(c.totalLtv)), col((c) => Math.round(c.ltvPercentile * 1e4) / 1e4),
          col((c) => c.rScore), col((c) => c.fScore), col((c) => c.mScore), col((c) => c.segment),
          model.name, asOf.toISOString(),
        ],
      );
    }
    const changes = firstRun ? [] : customers
      .filter((c) => prev.get(c.id) !== c.segment)
      .map((c) => ({ customerId: c.id, email: c.email, name: c.name, from: prev.get(c.id) ?? null, to: c.segment, totalLtv: r2(c.totalLtv), annualValue: r2(c.annualValue), recencyDays: Math.floor(c.recencyDays) }));
    for (let i = 0; i < changes.length; i += CH) {
      const ch = changes.slice(i, i + CH);
      await tx.query(
        `INSERT INTO segment_changes (customer_id, from_segment, to_segment, total_ltv, changed_at)
         SELECT u.*, $5::timestamptz FROM unnest($1::text[], $2::text[], $3::text[], $4::numeric[]) AS u`,
        [ch.map((c) => c.customerId), ch.map((c) => c.from), ch.map((c) => c.to), ch.map((c) => c.totalLtv), asOf.toISOString()],
      );
    }
    await tx.query('INSERT INTO analysis_runs (as_of, model, params, summary) VALUES ($1, $2, $3, $4)', [
      asOf.toISOString(), model.name, JSON.stringify(summary.model), JSON.stringify(summary),
    ]);
    return changes;
  });
}

/**
 * Monthly acquisition cohorts: cumulative revenue per acquired customer by months since first order.
 * @param {import('./db/index.js').Db} db
 * @param {{ months?: number, asOf?: Date }} [opts]
 */
export async function cohortCurves(db, { months = 12, asOf = new Date() } = {}) {
  const rows = await db.query(
    `WITH firsts AS (
       SELECT customer_id, date_trunc('month', min(ordered_at)) AS cohort
         FROM orders WHERE status = 'paid' AND ordered_at <= $1 GROUP BY customer_id
     ), cohort_size AS (
       SELECT cohort, count(*)::int AS customers FROM firsts GROUP BY cohort
     ), rev AS (
       SELECT f.cohort,
              ((extract(year FROM o.ordered_at) - extract(year FROM f.cohort)) * 12
                + extract(month FROM o.ordered_at) - extract(month FROM f.cohort))::int AS offset_m,
              sum(o.amount - o.refunded_amount)::float8 AS revenue
         FROM orders o JOIN firsts f USING (customer_id)
        WHERE o.status = 'paid' AND o.ordered_at <= $1
        GROUP BY 1, 2
     )
     SELECT to_char(r.cohort, 'YYYY-MM') AS cohort, cs.customers, r.offset_m, r.revenue
       FROM rev r JOIN cohort_size cs USING (cohort)
      WHERE r.cohort >= date_trunc('month', $1::timestamptz) - make_interval(months => $2::int)
      ORDER BY r.cohort, r.offset_m`,
    [asOf.toISOString(), months],
  );
  /** @type {Map<string, { cohort: string, customers: number, cumulative: number[] }>} */
  const out = new Map();
  const asOfMonth = asOf.getUTCFullYear() * 12 + asOf.getUTCMonth();
  for (const r of rows) {
    let c = out.get(r.cohort);
    if (!c) {
      const [y, m] = r.cohort.split('-').map(Number);
      const age = asOfMonth - (y * 12 + m - 1);
      c = { cohort: r.cohort, customers: r.customers, cumulative: new Array(age + 1).fill(0) };
      out.set(r.cohort, c);
    }
    if (r.offset_m < c.cumulative.length) c.cumulative[r.offset_m] += r.revenue;
  }
  for (const c of out.values()) {
    let run = 0;
    c.cumulative = c.cumulative.map((v) => r2((run += v) / c.customers));
  }
  return [...out.values()];
}

/**
 * Monthly revenue split into first orders vs repeat orders.
 * @param {import('./db/index.js').Db} db
 * @param {{ months?: number, asOf?: Date }} [opts]
 */
export async function monthlyRevenue(db, { months = 24, asOf = new Date() } = {}) {
  return db.query(
    `WITH ranked AS (
       SELECT o.*, row_number() OVER (PARTITION BY customer_id ORDER BY ordered_at, id) AS n
         FROM orders o WHERE status = 'paid' AND ordered_at <= $1
     )
     SELECT to_char(date_trunc('month', ordered_at), 'YYYY-MM') AS month,
            COALESCE(sum(amount - refunded_amount) FILTER (WHERE n = 1), 0)::float8 AS new_revenue,
            COALESCE(sum(amount - refunded_amount) FILTER (WHERE n > 1), 0)::float8 AS repeat_revenue,
            count(*) FILTER (WHERE n = 1)::int AS new_customers
       FROM ranked
      WHERE ordered_at >= date_trunc('month', $1::timestamptz) - make_interval(months => $2::int - 1)
      GROUP BY 1 ORDER BY 1`,
    [asOf.toISOString(), months],
  );
}

/**
 * Read stored metrics (after runAnalysis) - used by API, export and CLI listings.
 * @param {import('./db/index.js').Db} db
 * @param {{ segment?: string, limit?: number, offset?: number, search?: string, sort?: string }} [q]
 */
export async function listCustomers(db, { segment, limit = 50, offset = 0, search, sort = 'total_ltv' } = {}) {
  const sorts = { total_ltv: 'm.total_ltv DESC', predicted_ltv: 'm.predicted_ltv DESC', recency: 'm.recency_days ASC', revenue: 'm.revenue DESC', p_alive: 'm.p_alive ASC' };
  const order = sorts[/** @type {keyof typeof sorts} */ (sort)] ?? sorts.total_ltv;
  return db.query(
    `SELECT c.id, c.email, c.name, c.country, m.orders, m.revenue::float8, m.aov::float8, m.first_order_at, m.last_order_at,
            m.recency_days, m.tenure_days, m.avg_gap_days::float8, m.p_alive::float8, m.expected_orders::float8,
            m.expected_aov::float8, m.historical_ltv::float8, m.predicted_ltv::float8, m.total_ltv::float8,
            m.ltv_percentile::float8, m.r_score, m.f_score, m.m_score, m.segment, m.computed_at
       FROM customer_metrics m JOIN customers c ON c.id = m.customer_id
      WHERE ($1::text IS NULL OR m.segment = $1)
        AND ($2::text IS NULL OR c.id ILIKE '%' || $2 || '%' OR c.email ILIKE '%' || $2 || '%' OR c.name ILIKE '%' || $2 || '%')
      ORDER BY ${order}, c.id
      LIMIT $3 OFFSET $4`,
    [segment ?? null, search ?? null, Math.min(Math.max(1, limit), 100_000), Math.max(0, offset)],
  );
}

/** @param {import('./db/index.js').Db} db */
export async function latestRun(db) {
  const [row] = await db.query('SELECT id, as_of, model, summary, created_at FROM analysis_runs ORDER BY id DESC LIMIT 1');
  return row ?? null;
}

/**
 * @param {import('./db/index.js').Db} db
 * @param {{ sinceDays?: number, limit?: number }} [opts]
 */
export async function recentChanges(db, { sinceDays = 30, limit = 200 } = {}) {
  return db.query(
    `SELECT s.customer_id, c.email, c.name, s.from_segment, s.to_segment, s.total_ltv::float8, s.changed_at
       FROM segment_changes s JOIN customers c ON c.id = s.customer_id
      WHERE s.changed_at >= now() - make_interval(days => $1::int)
      ORDER BY s.total_ltv DESC, s.changed_at DESC LIMIT $2`,
    [sinceDays, limit],
  );
}

/**
 * @param {import('./db/index.js').Db} db
 * @param {string} id
 */
export async function customerDetail(db, id) {
  const [customer] = await db.query(
    `SELECT c.*, m.orders, m.revenue::float8, m.aov::float8, m.recency_days, m.tenure_days, m.avg_gap_days::float8,
            m.p_alive::float8, m.expected_orders::float8, m.expected_aov::float8, m.historical_ltv::float8,
            m.predicted_ltv::float8, m.total_ltv::float8, m.ltv_percentile::float8, m.r_score, m.f_score, m.m_score, m.segment
       FROM customers c LEFT JOIN customer_metrics m ON m.customer_id = c.id
      WHERE c.id = $1 OR lower(c.email) = lower($1) LIMIT 1`,
    [id],
  );
  if (!customer) return null;
  const orders = await db.query(
    `SELECT id, ordered_at, amount::float8, refunded_amount::float8, status, channel, original_amount::float8, original_currency
       FROM orders WHERE customer_id = $1 ORDER BY ordered_at DESC LIMIT 500`,
    [customer.id],
  );
  const history = await db.query(
    'SELECT from_segment, to_segment, total_ltv::float8, changed_at FROM segment_changes WHERE customer_id = $1 ORDER BY changed_at DESC LIMIT 50',
    [customer.id],
  );
  return { customer, orders, segmentHistory: history };
}
