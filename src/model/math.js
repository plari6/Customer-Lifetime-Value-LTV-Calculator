// @ts-check
/** Small numeric toolkit: log-gamma, Gauss hypergeometric 2F1, Nelder-Mead minimizer. */

const LANCZOS = [
  676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059,
  12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
];

/** ln Γ(z) for z > 0 (Lanczos, g = 7). @param {number} z */
export function lgamma(z) {
  if (z < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * z))) - lgamma(1 - z);
  z -= 1;
  let x = 0.99999999999980993;
  for (let i = 0; i < LANCZOS.length; i++) x += LANCZOS[i] / (z + i + 1);
  const t = z + LANCZOS.length - 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
}

/**
 * Gauss hypergeometric 2F1(a, b; c; z) for 0 <= z < 1 by power series.
 * @param {number} a @param {number} b @param {number} c @param {number} z
 */
export function hyp2f1(a, b, c, z) {
  if (z === 0) return 1;
  let term = 1;
  let sum = 1;
  for (let n = 0; n < 5000; n++) {
    term *= ((a + n) * (b + n)) / ((c + n) * (n + 1)) * z;
    sum += term;
    if (Math.abs(term) < 1e-12 * Math.abs(sum)) break;
  }
  return sum;
}

/** log(exp(a) + exp(b)) @param {number} a @param {number} b */
export function logAddExp(a, b) {
  const m = Math.max(a, b);
  if (m === -Infinity) return -Infinity;
  return m + Math.log(Math.exp(a - m) + Math.exp(b - m));
}

/**
 * Nelder-Mead simplex minimizer.
 * @param {(x: number[]) => number} f
 * @param {number[]} x0
 * @param {{ maxIter?: number, tol?: number, step?: number }} [opts]
 */
export function nelderMead(f, x0, { maxIter = 2000, tol = 1e-9, step = 0.5 } = {}) {
  const n = x0.length;
  const safe = (/** @type {number[]} */ x) => { const v = f(x); return Number.isFinite(v) ? v : 1e300; };
  /** @type {{ x: number[], v: number }[]} */
  let simplex = [{ x: [...x0], v: safe(x0) }];
  for (let i = 0; i < n; i++) {
    const x = [...x0];
    x[i] += step;
    simplex.push({ x, v: safe(x) });
  }
  let iter = 0;
  for (; iter < maxIter; iter++) {
    simplex.sort((p, q) => p.v - q.v);
    const best = simplex[0], worst = simplex[n], second = simplex[n - 1];
    if (Math.abs(worst.v - best.v) <= tol * (Math.abs(best.v) + tol)) break;
    const centroid = new Array(n).fill(0);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) centroid[j] += simplex[i].x[j] / n;
    const along = (/** @type {number} */ c) => centroid.map((v, j) => v + c * (worst.x[j] - v));
    const xr = along(-1); const vr = safe(xr);
    if (vr < best.v) {
      const xe = along(-2); const ve = safe(xe);
      simplex[n] = ve < vr ? { x: xe, v: ve } : { x: xr, v: vr };
    } else if (vr < second.v) {
      simplex[n] = { x: xr, v: vr };
    } else {
      const xc = vr < worst.v ? along(-0.5) : along(0.5);
      const vc = safe(xc);
      if (vc < Math.min(vr, worst.v)) simplex[n] = { x: xc, v: vc };
      else {
        simplex = simplex.map((p, i) => {
          if (i === 0) return p;
          const x = p.x.map((v, j) => best.x[j] + 0.5 * (v - best.x[j]));
          return { x, v: safe(x) };
        });
      }
    }
  }
  simplex.sort((p, q) => p.v - q.v);
  return { x: simplex[0].x, value: simplex[0].v, iterations: iter };
}
