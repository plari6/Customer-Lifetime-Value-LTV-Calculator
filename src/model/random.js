// @ts-check
/** Seeded random numbers for reproducible demos and tests. */

/** mulberry32 PRNG. @param {number} seed */
export function rng(seed = 42) {
  let s = seed >>> 0;
  const next = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  /** Standard normal (Box-Muller). */
  const normal = () => {
    const u = Math.max(next(), 1e-12);
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * next());
  };
  /** Gamma(shape, scale) (Marsaglia-Tsang). @param {number} shape @param {number} [scale] @returns {number} */
  const gamma = (shape, scale = 1) => {
    if (shape < 1) return gamma(shape + 1, scale) * Math.pow(next(), 1 / shape);
    const d = shape - 1 / 3;
    const c = 1 / Math.sqrt(9 * d);
    for (;;) {
      let x, v;
      do { x = normal(); v = 1 + c * x; } while (v <= 0);
      v = v * v * v;
      const u = next();
      if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v * scale;
    }
  };
  /** @param {number} a @param {number} b */
  const beta = (a, b) => { const x = gamma(a); return x / (x + gamma(b)); };
  /** @param {number} rate */
  const exponential = (rate) => -Math.log(Math.max(next(), 1e-12)) / rate;
  /** @template T @param {T[]} arr @returns {T} */
  const pick = (arr) => arr[Math.floor(next() * arr.length)];
  return { next, normal, gamma, beta, exponential, pick };
}

/**
 * Simulate customers from the MBG/NBD + Gamma-Gamma process (used by tests to check the fit).
 * @param {number} count
 * @param {{ r: number, alpha: number, a: number, b: number }} mbg
 * @param {number} T weeks observed
 * @param {number} [seed]
 */
export function simulateMbg(count, { r, alpha, a, b }, T, seed = 7) {
  const R = rng(seed);
  const out = [];
  for (let i = 0; i < count; i++) {
    const lambda = R.gamma(r, 1 / alpha);
    const p = R.beta(a, b);
    let t = 0, x = 0, tx = 0;
    for (;;) {
      if (R.next() < p) break; // MBG: churn may happen right after any purchase, including the first
      t += R.exponential(lambda);
      if (t > T) break;
      x += 1; tx = t;
    }
    out.push({ x, tx, T, lambda, p });
  }
  return out;
}
