import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lgamma, hyp2f1, nelderMead } from '../src/model/math.js';
import { fitMbgNbd, mbgExpected, mbgProbAlive, fitGammaGamma, ggExpectedValue, fitIsUsable, mbgPopulationExpected } from '../src/model/clv.js';
import { simulateMbg, rng } from '../src/model/random.js';

const close = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} not within ${tol} of ${b}`);

test('lgamma matches known values', () => {
  close(lgamma(1), 0, 1e-10);
  close(lgamma(5), Math.log(24), 1e-10);
  close(lgamma(0.5), Math.log(Math.sqrt(Math.PI)), 1e-10);
  close(lgamma(100), 359.13420536957540, 1e-8); // ln(99!)
});

test('hyp2f1 matches closed forms', () => {
  for (const z of [0.1, 0.5, 0.9]) {
    close(hyp2f1(1, 1, 2, z), -Math.log(1 - z) / z, 1e-9); // 2F1(1,1;2;z) = -ln(1-z)/z
    close(hyp2f1(0.5, 1, 1, z), Math.pow(1 - z, -0.5), 1e-9); // 2F1(a,b;b;z) = (1-z)^-a
  }
});

test('nelderMead finds the Rosenbrock minimum', () => {
  const r = nelderMead(([x, y]) => (1 - x) ** 2 + 100 * (y - x * x) ** 2, [-1.2, 1], { maxIter: 5000, tol: 1e-14 });
  close(r.x[0], 1, 1e-3);
  close(r.x[1], 1, 1e-3);
});

test('MBG/NBD fit recovers simulated parameters', () => {
  const truth = { r: 0.6, alpha: 4, a: 2.5, b: 6 };
  const data = simulateMbg(4000, truth, 60, 9);
  const { params } = fitMbgNbd(data);
  close(params.r, truth.r, 0.1);
  close(params.alpha, truth.alpha, 1);
  close(params.a / (params.a + params.b), truth.a / (truth.a + truth.b), 0.06); // mean churn probability
});

test('MBG/NBD predictions behave sensibly', () => {
  const p = { r: 0.6, alpha: 4, a: 2.5, b: 6 };
  // recent frequent buyer > lapsed frequent buyer > one-time old buyer
  const recent = { x: 8, tx: 58, T: 60 }, lapsed = { x: 8, tx: 10, T: 60 }, once = { x: 0, tx: 0, T: 60 };
  assert.ok(mbgProbAlive(recent, p) > 0.75);
  assert.ok(mbgProbAlive(lapsed, p) < 0.05);
  assert.ok(mbgProbAlive(once, p) < 1, 'MBG lets one-time buyers churn');
  assert.ok(mbgExpected(52, recent, p) > mbgExpected(52, once, p));
  assert.ok(mbgExpected(52, once, p) > mbgExpected(52, lapsed, p));
  assert.ok(mbgExpected(104, recent, p) > mbgExpected(52, recent, p));
  assert.equal(mbgExpected(0, recent, p), 0);
  assert.ok(mbgPopulationExpected(52, p) > 0);
});

test('MBG/NBD expected purchases agree with Monte Carlo (a < 1 too)', () => {
  const P = { r: 0.8, alpha: 6, a: 0.9, b: 3.5 };
  const R = rng(11);
  const T = 60, H = 52;
  let actual = 0, predicted = 0;
  for (let i = 0; i < 30000; i++) {
    const lam = R.gamma(P.r, 1 / P.alpha), churn = R.beta(P.a, P.b);
    let t = 0, x = 0, tx = 0, fut = 0;
    for (;;) {
      if (R.next() < churn) break;
      t += R.exponential(lam);
      if (t > T + H) break;
      if (t <= T) { x++; tx = t; } else fut++;
    }
    actual += fut;
    predicted += mbgExpected(H, { x, tx, T }, P);
  }
  close(predicted / actual, 1, 0.05);
});

test('Gamma-Gamma fit and shrinkage', () => {
  const R = rng(5);
  const data = [];
  for (let i = 0; i < 1500; i++) {
    const nu = R.gamma(4, 1 / 200); // q=4, v=200 -> mean spend ~ p*v/(q-1)
    const n = 1 + Math.floor(R.next() * 6);
    let sum = 0;
    for (let k = 0; k < n; k++) sum += R.gamma(3, 1 / nu); // p=3
    data.push({ n, m: sum / n });
  }
  const { params } = fitGammaGamma(data);
  close(params.p, 3, 1);
  close((params.p * params.v) / (params.q - 1), (3 * 200) / 3, 30);
  // one order of 1000 is shrunk toward the population mean; ten orders of 1000 much less so
  const one = ggExpectedValue({ n: 1, m: 1000 }, params);
  const ten = ggExpectedValue({ n: 10, m: 1000 }, params);
  assert.ok(one < ten && ten < 1000 && one > 200);
  assert.ok(fitIsUsable({ r: 0.5, alpha: 3, a: 2, b: 4 }, params));
  assert.ok(!fitIsUsable({ r: 0.5, alpha: 3, a: 1, b: 4 }, params));
});
