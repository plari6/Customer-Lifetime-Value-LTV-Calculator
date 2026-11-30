// @ts-check
/**
 * Probabilistic CLV models.
 *
 * - Modified BG/NBD (Batislam et al. 2007): how many orders each customer will place next,
 *   and the probability they are still "alive". Unlike plain BG/NBD it lets one-time buyers
 *   churn too, so an old single-order customer gets a low P(alive).
 * - Gamma-Gamma (Fader, Hardie & Lee 2005): expected order value, shrinking a customer's
 *   own average toward the population average when they have few orders.
 *
 * Time unit inside the models: weeks.
 * Customer inputs: x = repeat purchase days, tx = weeks between first and last purchase,
 * T = weeks between first purchase and the analysis date, n = paid orders, m = mean order value.
 */
import { hyp2f1, lgamma, logAddExp, nelderMead } from './math.js';

/** @typedef {{ x: number, tx: number, T: number }} RfInput */
/** @typedef {{ r: number, alpha: number, a: number, b: number }} MbgParams */
/** @typedef {{ p: number, q: number, v: number }} GgParams */

/** @param {RfInput} c @param {MbgParams} prm */
function mbgLogLik({ x, tx, T }, { r, alpha, a, b }) {
  const A1 = lgamma(r + x) - lgamma(r) + r * Math.log(alpha);
  const A2 = lgamma(a + b) + lgamma(b + x + 1) - lgamma(b) - lgamma(a + b + x + 1);
  const A3 = -(r + x) * Math.log(alpha + T);
  const A4 = Math.log(a) - Math.log(b + x) + (r + x) * (Math.log(alpha + T) - Math.log(alpha + tx));
  return A1 + A2 + A3 + logAddExp(A4, 0);
}

/**
 * Fit MBG/NBD by maximum likelihood. Identical (x, tx, T) rows are grouped for speed.
 * @param {RfInput[]} data
 * @param {{ penalizer?: number }} [opts]
 */
export function fitMbgNbd(data, { penalizer = 0.001 } = {}) {
  /** @type {Map<string, { c: RfInput, w: number }>} */
  const groups = new Map();
  for (const c of data) {
    const k = `${c.x}|${c.tx.toFixed(2)}|${c.T.toFixed(2)}`;
    const g = groups.get(k);
    if (g) g.w += 1; else groups.set(k, { c: { x: c.x, tx: Number(c.tx.toFixed(2)), T: Number(c.T.toFixed(2)) }, w: 1 });
  }
  const rows = [...groups.values()];
  const total = data.length;
  const meanT = data.reduce((s, c) => s + c.T, 0) / Math.max(1, total);
  const nll = (/** @type {number[]} */ logp) => {
    const [r, alpha, a, b] = logp.map(Math.exp);
    let ll = 0;
    for (const { c, w } of rows) ll += w * mbgLogLik(c, { r, alpha, a, b });
    return -ll / total + penalizer * logp.reduce((s, v) => s + v * v, 0);
  };
  // two starts, keep the better optimum
  const starts = [[0, Math.log(Math.max(1, meanT)), 0, 0], [Math.log(0.5), Math.log(Math.max(1, meanT / 2)), Math.log(2), Math.log(5)]];
  let best = null;
  for (const s of starts) {
    let res = nelderMead(nll, s, { maxIter: 3000 });
    res = nelderMead(nll, res.x, { maxIter: 3000, step: 0.1 }); // restart to escape a collapsed simplex
    if (!best || res.value < best.value) best = res;
  }
  const [r, alpha, a, b] = /** @type {{x: number[]}} */ (best).x.map(Math.exp);
  return { params: { r, alpha, a, b }, nll: /** @type {{value: number}} */ (best).value };
}

/** P(customer still active). @param {RfInput} c @param {MbgParams} prm */
export function mbgProbAlive({ x, tx, T }, { r, alpha, a, b }) {
  return 1 / (1 + (a / (b + x)) * Math.pow((alpha + T) / (alpha + tx), r + x));
}

/**
 * Expected number of orders in the next t weeks.
 * @param {number} t @param {RfInput} c @param {MbgParams} prm
 */
export function mbgExpected(t, { x, tx, T }, { r, alpha, a, b }) {
  if (t <= 0) return 0;
  const z = t / (alpha + T + t);
  const hyp = hyp2f1(r + x, b + x + 1, a + b + x, z);
  const num = ((a + b + x) / (a - 1)) * (1 - hyp * Math.pow((alpha + T) / (alpha + T + t), r + x));
  const den = 1 + (a / (b + x)) * Math.pow((alpha + T) / (alpha + tx), r + x);
  return Math.max(0, num / den);
}

/** Expected orders in the next t weeks for a brand-new customer (population curve). @param {number} t @param {MbgParams} prm */
export function mbgPopulationExpected(t, { r, alpha, a, b }) {
  const z = t / (alpha + t);
  return ((b + 1) / (a - 1)) * (1 - Math.pow(alpha / (alpha + t), r) * hyp2f1(r, b + 1, a + b, z));
}

/**
 * Fit Gamma-Gamma spend model on customers with n >= 1 and m > 0.
 * @param {{ n: number, m: number }[]} data
 * @param {{ penalizer?: number }} [opts]
 */
export function fitGammaGamma(data, { penalizer = 0.001 } = {}) {
  const rows = data.filter((d) => d.n > 0 && d.m > 0);
  const meanM = rows.reduce((s, d) => s + d.m, 0) / Math.max(1, rows.length);
  const nll = (/** @type {number[]} */ logp) => {
    const [p, q, v] = logp.map(Math.exp);
    let ll = 0;
    for (const { n: x, m } of rows) {
      ll += lgamma(p * x + q) - lgamma(p * x) - lgamma(q) + q * Math.log(v)
        + (p * x - 1) * Math.log(m) + p * x * Math.log(x) - (p * x + q) * Math.log(x * m + v);
    }
    return -ll / Math.max(1, rows.length) + penalizer * logp.reduce((s, val) => s + val * val, 0);
  };
  let res = nelderMead(nll, [Math.log(2), Math.log(3), Math.log(Math.max(1, meanM))], { maxIter: 3000 });
  res = nelderMead(nll, res.x, { maxIter: 3000, step: 0.1 });
  const [p, q, v] = res.x.map(Math.exp);
  return { params: { p, q, v }, nll: res.value };
}

/** Expected value of a future order. @param {{ n: number, m: number }} c @param {GgParams} prm */
export function ggExpectedValue({ n, m }, { p, q, v }) {
  if (n <= 0) return (p * v) / (q - 1);
  return (p * (v + n * m)) / (p * n + q - 1);
}

/** Pearson correlation between order count and order value (Gamma-Gamma assumes ~0). @param {{ n: number, m: number }[]} rows */
export function freqValueCorrelation(rows) {
  const k = rows.length;
  if (k < 3) return 0;
  const mx = rows.reduce((s, r) => s + r.n, 0) / k;
  const my = rows.reduce((s, r) => s + r.m, 0) / k;
  let sxy = 0, sxx = 0, syy = 0;
  for (const r of rows) { sxy += (r.n - mx) * (r.m - my); sxx += (r.n - mx) ** 2; syy += (r.m - my) ** 2; }
  return sxx && syy ? sxy / Math.sqrt(sxx * syy) : 0;
}

/** Is the fit usable for prediction? @param {MbgParams} mbg @param {GgParams} gg */
export function fitIsUsable(mbg, gg) {
  const finite = [...Object.values(mbg), ...Object.values(gg)].every((v) => Number.isFinite(v) && v > 0);
  // The expected-orders formula is valid for a < 1 too (checked by Monte Carlo); only a = 1 is singular.
  return finite && Math.abs(mbg.a - 1) > 1e-3 && gg.q > 1.0001 && mbg.r < 1e4 && mbg.alpha < 1e6;
}
