// @ts-check
/**
 * LTV dashboard: one self-contained HTML file (Chart.js inlined) or the same page served by Express.
 * Light/dark aware; segment colors are fixed identities from the validated categorical palette.
 */
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { SEGMENTS } from '../segments.js';
import { money, pct } from '../insights.js';

const require = createRequire(import.meta.url);
// chart.js does not export its UMD file; locate it next to the main entry (dist/chart.cjs).
export const CHART_JS_PATH = path.join(path.dirname(require.resolve('chart.js')), 'chart.umd.min.js');

/** @param {unknown} s */
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c);

/**
 * Bins for the LTV histogram. LTV is heavily right-skewed, so bins grow roughly
 * logarithmically on "nice" edges (…, 50, 100, 250, 500, 1k, 2.5k, …) from about the
 * 5th to the 99th percentile; the last bin is open-ended.
 * @param {number[]} values
 */
export function ltvHistogram(values) {
  if (!values.length) return [];
  const sorted = [...values].sort((a, b) => a - b);
  const lo = Math.max(1, sorted[Math.floor(sorted.length * 0.05)]);
  const hi = Math.max(lo * 2, sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))]);
  const edges = [0];
  for (let mag = Math.pow(10, Math.floor(Math.log10(lo))); edges.length < 14; mag *= 10) {
    for (const m of [1, 2.5, 5]) {
      const e = m * mag;
      if (e > lo && e < hi) edges.push(e);
    }
    if (mag > hi) break;
  }
  const out = edges.map((from, i) => ({ from, to: edges[i + 1] ?? Infinity, count: 0, last: i === edges.length - 1 }));
  for (const v of sorted) {
    let i = out.length - 1;
    while (i > 0 && v < out[i].from) i--;
    out[i].count++;
  }
  return out;
}

/** Cumulative revenue share by customer share (Pareto curve). @param {number[]} revenues */
export function paretoCurve(revenues, points = 20) {
  const sorted = [...revenues].sort((a, b) => b - a);
  const total = sorted.reduce((s, v) => s + v, 0) || 1;
  const out = [{ x: 0, y: 0 }];
  let run = 0, idx = 0;
  for (let k = 1; k <= points; k++) {
    const upto = Math.round((k / points) * sorted.length);
    while (idx < upto) run += sorted[idx++];
    out.push({ x: Math.round((k / points) * 100), y: Math.round((run / total) * 1000) / 10 });
  }
  return out;
}

/**
 * @param {object} d
 * @param {ReturnType<typeof import('../analyze.js').summarize>} d.summary
 * @param {import('../insights.js').Insights} d.insights
 * @param {{ cohort: string, customers: number, cumulative: number[] }[]} d.cohorts
 * @param {{ month: string, new_revenue: number, repeat_revenue: number, new_customers: number }[]} d.monthly
 * @param {any[]} d.top          top customers by LTV
 * @param {any[]} d.slipping     VIP slipping call list
 * @param {any[]} d.changes      recent segment moves
 * @param {number[]} d.ltvValues total LTV per customer
 * @param {number[]} d.revenues  revenue per customer
 * @param {{ inline?: string, src?: string }} d.chartJs
 * @param {string} [d.title]
 */
export function renderDashboard(d) {
  const { summary: s, insights } = d;
  const cur = s.currency;
  const t = s.totals;
  const cohorts = d.cohorts.filter((c) => c.cumulative.length >= 3).slice(-6);
  const data = {
    currency: cur,
    segments: s.segments.map((x) => ({ key: x.key, label: x.label, customers: x.customers, revenue: x.revenue, revenueShare: x.revenueShare })),
    segmentColors: Object.fromEntries(SEGMENTS.map((x) => [x.key, { light: x.color, dark: x.colorDark }])),
    monthly: d.monthly,
    cohorts,
    histogram: ltvHistogram(d.ltvValues),
    pareto: paretoCurve(d.revenues),
  };
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  const chartScript = d.chartJs.inline ? `<script>${d.chartJs.inline}</script>` : `<script src="${esc(d.chartJs.src)}"></script>`;
  const title = d.title ?? 'Customer Lifetime Value Report';

  const kpis = [
    ['Customers', t.customers.toLocaleString('en-US'), `${t.orders.toLocaleString('en-US')} orders · ${pct(t.repeatRate)} repeat`],
    ['Revenue to date', money(t.revenue, cur), `AOV ${money(t.aov, cur)}`],
    ['Avg customer LTV', money(t.avgTotalLtv, cur), `${money(t.avgHistoricalLtv, cur)} so far + ${money(t.avgPredictedLtv, cur)} expected${s.grossMargin < 1 ? ` · ${pct(s.grossMargin)} margin` : ''}`],
    [`Expected revenue, next ${s.horizonMonths} mo`, money(t.predictedRevenueNext, cur), 'from existing customers only'],
    ['Top 20% share of revenue', pct(t.top20RevenueShare), `VIPs: ${pct(t.vipRevenueShare)} of revenue`],
    ['Value at risk / year', money(t.valueAtRisk, cur), 'VIP slipping + at risk'],
  ];
  if (t.ltvToCac !== null) kpis.push(['LTV : CAC', `${t.ltvToCac} : 1`, `CAC ${money(t.cac ?? 0, cur)} · target ≥ 3:1`]);

  const custRow = (/** @type {any} */ c) => `<tr>
      <td><div class="who">${esc(c.name || c.id)}</div><div class="muted small">${esc(c.email ?? c.id)}</div></td>
      <td><span class="chip" data-seg="${esc(c.segment)}">${esc(SEGMENTS.find((x) => x.key === c.segment)?.label ?? c.segment)}</span></td>
      <td class="num">${c.orders}</td><td class="num">${money(c.revenue, cur)}</td>
      <td class="num">${c.recency_days} d</td><td class="num">${pct(c.p_alive)}</td>
      <td class="num">${money(c.predicted_ltv, cur)}</td><td class="num strong">${money(c.total_ltv, cur)}</td></tr>`;
  const custHead = '<tr><th>Customer</th><th>Segment</th><th class="num">Orders</th><th class="num">Revenue</th><th class="num">Last order</th><th class="num">P(active)</th><th class="num">Expected</th><th class="num">Total LTV</th></tr>';

  const modelNote = s.model.name === 'mbg-nbd+gamma-gamma'
    ? `Probabilistic model (MBG/NBD + Gamma-Gamma) fitted on ${t.customers.toLocaleString('en-US')} customers.${s.model.freqValueCorr !== null && Math.abs(s.model.freqValueCorr) > 0.3 ? ` Note: order frequency and order value are correlated (r = ${s.model.freqValueCorr.toFixed(2)}), so spend predictions for frequent buyers may be conservative.` : ''}`
    : `Heuristic model: ${esc(s.model.reason ?? '')}.`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
.viz-root{color-scheme:light;--surface-0:#f6f6f4;--surface-1:#ffffff;--border:#e4e4e0;--text-primary:#191919;--text-secondary:#666666;--grid:#ececec;--series-1:#257de0;--series-2:#f47230;--accent:#257de0;--good:#0aac23;--critical:#dc3c3d}
@media (prefers-color-scheme: dark){:root:where(:not([data-theme="light"])) .viz-root{color-scheme:dark;--surface-0:#111111;--surface-1:#191919;--border:#2c2c2c;--text-primary:#efefef;--text-secondary:#9c9c9c;--grid:#2a2a2a;--series-1:#338ced;--series-2:#e76624;--accent:#338ced}}
:root[data-theme="dark"] .viz-root{color-scheme:dark;--surface-0:#111111;--surface-1:#191919;--border:#2c2c2c;--text-primary:#efefef;--text-secondary:#9c9c9c;--grid:#2a2a2a;--series-1:#338ced;--series-2:#e76624;--accent:#338ced}
*{box-sizing:border-box}
body{margin:0}
.viz-root{background:var(--surface-0);color:var(--text-primary);font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;min-height:100vh;padding:28px 20px 60px}
.wrap{max-width:1200px;margin:0 auto}
header{display:flex;justify-content:space-between;align-items:flex-end;gap:16px;flex-wrap:wrap;margin-bottom:20px}
h1{font-size:24px;margin:0 0 4px;letter-spacing:-.01em}
h2{font-size:15px;margin:0 0 2px}
.muted{color:var(--text-secondary)}.small{font-size:12px}.strong{font-weight:600}
.grid{display:grid;gap:14px}
.kpis{grid-template-columns:repeat(auto-fit,minmax(150px,1fr));margin-bottom:14px}
.card{background:var(--surface-1);border:1px solid var(--border);border-radius:10px;padding:16px}
.kpi .label{font-size:12px;color:var(--text-secondary)}
.kpi .value{font-size:22px;font-weight:650;margin:2px 0;font-variant-numeric:tabular-nums}
.two{grid-template-columns:repeat(auto-fit,minmax(460px,1fr));margin-bottom:14px}
.chart{position:relative;height:280px;margin-top:10px}
.insights{margin-bottom:14px;border-left:3px solid var(--accent)}
.insights .headline{font-size:17px;font-weight:600;margin:4px 0 10px}
.insights ul{margin:0 0 10px;padding-left:18px}
.actions{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(260px,1fr))}
.action{border:1px solid var(--border);border-radius:8px;padding:10px 12px}
.action .seg{font-weight:600}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
th,td{text-align:left;padding:8px 8px;border-bottom:1px solid var(--border);vertical-align:top}
th{font-size:12px;font-weight:600;color:var(--text-secondary)}
.num{text-align:right;white-space:nowrap}
.who{font-weight:550}
.chip{display:inline-flex;align-items:center;gap:6px;white-space:nowrap;font-size:12px}
.chip::before{content:"";width:9px;height:9px;border-radius:3px;background:var(--seg-color,#888)}
.table-wrap{overflow-x:auto}
.toggle{border:1px solid var(--border);background:var(--surface-1);color:var(--text-primary);border-radius:6px;padding:4px 10px;cursor:pointer;font:inherit;font-size:12px}
.section{margin-bottom:14px}
footer{margin-top:24px;font-size:12px;color:var(--text-secondary)}
</style>
</head>
<body>
<div class="viz-root"><div class="wrap">
<header>
  <div>
    <h1>${esc(title)}</h1>
    <div class="muted">As of ${esc(s.asOf.slice(0, 10))} · ${esc(cur)} · LTV horizon ${s.horizonMonths} months${s.grossMargin < 1 ? ` · values at ${pct(s.grossMargin)} gross margin` : ''}</div>
  </div>
  <button class="toggle" id="theme" type="button">Toggle theme</button>
</header>

<section class="grid kpis">
${kpis.map(([l, v, sub]) => `<div class="card kpi"><div class="label">${esc(l)}</div><div class="value">${esc(v)}</div><div class="muted small">${esc(sub)}</div></div>`).join('\n')}
</section>

<section class="card insights">
  <div class="muted small">Insights · ${insights.source === 'rules' ? 'rule-based' : esc(insights.source.replace(/^ai:/, 'AI · '))}</div>
  <div class="headline">${esc(insights.headline)}</div>
  <ul>${insights.findings.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>
  <div class="actions">${insights.actions.map((a) => `<div class="action"><div class="seg">${esc(a.segment)}</div><div>${esc(a.action)}</div><div class="muted small">${esc(a.why)}</div>${a.impact ? `<div class="small strong">${esc(a.impact)}</div>` : ''}</div>`).join('')}</div>
</section>

<section class="grid two">
  <div class="card"><h2>Share of revenue by segment</h2><div class="muted small">Lifetime revenue to date</div><div class="chart"><canvas id="segChart" aria-label="Share of revenue by segment"></canvas></div></div>
  <div class="card"><h2>Monthly revenue: new vs repeat customers</h2><div class="muted small">Repeat revenue is what LTV work grows</div><div class="chart"><canvas id="monthChart" aria-label="Monthly revenue new versus repeat"></canvas></div></div>
  <div class="card"><h2>Cohort LTV curves</h2><div class="muted small">Cumulative revenue per customer by months since first order</div><div class="chart"><canvas id="cohortChart" aria-label="Cohort cumulative revenue per customer"></canvas></div></div>
  <div class="card"><h2>Customer LTV distribution</h2><div class="muted small">Total LTV (to date + expected)</div><div class="chart"><canvas id="histChart" aria-label="Customer LTV distribution"></canvas></div></div>
  <div class="card"><h2>Revenue concentration</h2><div class="muted small">Share of revenue from the top X% of customers</div><div class="chart"><canvas id="paretoChart" aria-label="Revenue concentration curve"></canvas></div></div>
  <div class="card"><h2>Segments and next actions</h2><div class="table-wrap"><table>
    <tr><th>Segment</th><th class="num">Customers</th><th class="num">Revenue</th><th class="num">Avg LTV</th><th class="num">Last order</th></tr>
    ${s.segments.map((x) => `<tr title="${esc(x.play)}"><td><span class="chip" data-seg="${x.key}">${esc(x.label)}</span><div class="muted small">${esc(x.who)}</div></td><td class="num">${x.customers.toLocaleString('en-US')}<div class="muted small">${pct(x.share)}</div></td><td class="num">${money(x.revenue, cur)}<div class="muted small">${pct(x.revenueShare)}</div></td><td class="num">${money(x.avgLtv, cur)}</td><td class="num">${x.avgRecencyDays} d</td></tr>`).join('')}
  </table></div><div class="muted small" style="margin-top:8px">At risk after ${s.thresholds.riskDays} days without an order, inactive after ${s.thresholds.inactiveDays}${s.thresholds.medianGapDays ? ` (typical gap between orders: ${s.thresholds.medianGapDays} days)` : ''}. VIP = top ${pct(s.thresholds.vipShare)} by LTV.</div></div>
</section>

${d.slipping.length ? `<section class="card section"><h2>Call list: VIPs slipping away</h2><div class="muted small">Contact within 48 hours. Highest lifetime value first.</div><div class="table-wrap"><table>${custHead}${d.slipping.map(custRow).join('')}</table></div></section>` : ''}

<section class="card section"><h2>Top customers by lifetime value</h2><div class="table-wrap"><table>${custHead}${d.top.map(custRow).join('')}</table></div></section>

${d.changes.length ? `<section class="card section"><h2>Recent segment moves</h2><div class="table-wrap"><table><tr><th>Customer</th><th>From</th><th>To</th><th class="num">Total LTV</th><th class="num">When</th></tr>${d.changes.map((c) => `<tr><td><div class="who">${esc(c.name || c.customer_id)}</div><div class="muted small">${esc(c.email ?? '')}</div></td><td><span class="chip" data-seg="${esc(c.from_segment)}">${esc(SEGMENTS.find((x) => x.key === c.from_segment)?.label ?? '-')}</span></td><td><span class="chip" data-seg="${esc(c.to_segment)}">${esc(SEGMENTS.find((x) => x.key === c.to_segment)?.label ?? c.to_segment)}</span></td><td class="num">${money(c.total_ltv, cur)}</td><td class="num">${esc(new Date(c.changed_at).toISOString().slice(0, 10))}</td></tr>`).join('')}</table></div></section>` : ''}

<footer>${modelNote} Generated by ltv-calculator.</footer>
</div></div>

<script type="application/json" id="ltv-data">${json}</script>
${chartScript}
<script>
(() => {
  const D = JSON.parse(document.getElementById('ltv-data').textContent);
  const root = document.documentElement;
  const fmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: D.currency, maximumFractionDigits: 0 });
  const fmtShort = new Intl.NumberFormat('en-US', { style: 'currency', currency: D.currency, notation: 'compact', maximumFractionDigits: 1 });
  const short = (v) => fmtShort.format(v);
  const isDark = () => root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  const css = (v) => getComputedStyle(document.querySelector('.viz-root')).getPropertyValue(v).trim();
  const segColor = (k) => (D.segmentColors[k] || { light: '#888', dark: '#888' })[isDark() ? 'dark' : 'light'];
  document.querySelectorAll('[data-seg]').forEach((el) => el.style.setProperty('--seg-color', segColor(el.dataset.seg)));
  let charts = [];
  function draw() {
    charts.forEach((c) => c.destroy());
    document.querySelectorAll('[data-seg]').forEach((el) => el.style.setProperty('--seg-color', segColor(el.dataset.seg)));
    const text = css('--text-secondary'), grid = css('--grid'), surface = css('--surface-1');
    Chart.defaults.color = text;
    Chart.defaults.font.family = 'system-ui,-apple-system,Segoe UI,Roboto,sans-serif';
    Chart.defaults.borderColor = grid;
    const tooltip = { backgroundColor: css('--surface-1'), titleColor: css('--text-primary'), bodyColor: css('--text-primary'), borderColor: css('--border'), borderWidth: 1, padding: 10 };
    const axis = { grid: { color: grid, drawTicks: false }, border: { display: false }, ticks: { padding: 6 } };
    const money = (v) => fmt.format(v);
    charts = [
      new Chart(document.getElementById('segChart'), {
        type: 'bar',
        data: { labels: D.segments.map((s) => s.label), datasets: [{ data: D.segments.map((s) => Math.round(s.revenueShare * 1000) / 10), backgroundColor: D.segments.map((s) => segColor(s.key)), borderRadius: 4, borderSkipped: 'start', barPercentage: 0.7 }] },
        options: { indexAxis: 'y', maintainAspectRatio: false, plugins: { legend: { display: false }, tooltip: { ...tooltip, callbacks: { label: (c) => { const s = D.segments[c.dataIndex]; return [c.parsed.x + '% of revenue', money(s.revenue), s.customers.toLocaleString() + ' customers']; } } } }, scales: { x: { ...axis, ticks: { callback: (v) => v + '%' } }, y: { ...axis, grid: { display: false } } } },
      }),
      new Chart(document.getElementById('monthChart'), {
        type: 'bar',
        data: { labels: D.monthly.map((m) => m.month), datasets: [
          { label: 'Repeat customers', data: D.monthly.map((m) => m.repeat_revenue), backgroundColor: css('--series-1'), borderColor: surface, borderWidth: { top: 2 }, borderRadius: 0, stack: 's' },
          { label: 'First orders', data: D.monthly.map((m) => m.new_revenue), backgroundColor: css('--series-2'), borderColor: surface, borderWidth: { bottom: 2 }, borderRadius: { topLeft: 4, topRight: 4 }, borderSkipped: false, stack: 's' },
        ] },
        options: { maintainAspectRatio: false, interaction: { mode: 'index', intersect: false }, plugins: { legend: { position: 'top', align: 'start', labels: { boxWidth: 10, boxHeight: 10 } }, tooltip: { ...tooltip, callbacks: { label: (c) => c.dataset.label + ': ' + money(c.parsed.y), footer: (items) => 'Total: ' + money(items.reduce((s, i) => s + i.parsed.y, 0)) } } }, scales: { x: { ...axis, stacked: true, grid: { display: false } }, y: { ...axis, stacked: true, ticks: { callback: (v) => money(v) } } } },
      }),
      new Chart(document.getElementById('cohortChart'), {
        type: 'line',
        data: { labels: Array.from({ length: Math.max(0, ...D.cohorts.map((c) => c.cumulative.length)) }, (_, i) => 'M' + i), datasets: D.cohorts.map((c, i) => {
          const pal = isDark() ? ['#338ced','#e76624','#00a888','#d28e05','#e24d8b','#0aac23'] : ['#257de0','#f47230','#00b894','#f2a600','#ee7fac','#008a17'];
          return { label: c.cohort + ' (' + c.customers + ')', data: c.cumulative, borderColor: pal[i], backgroundColor: pal[i], borderWidth: 2, pointRadius: 0, pointHoverRadius: 5, pointHoverBorderColor: surface, pointHoverBorderWidth: 2, tension: 0.25 };
        }) },
        options: { maintainAspectRatio: false, interaction: { mode: 'index', intersect: false }, plugins: { legend: { position: 'top', align: 'start', labels: { boxWidth: 10, boxHeight: 2 } }, tooltip: { ...tooltip, callbacks: { title: (i) => 'Month ' + i[0].dataIndex + ' after first order', label: (c) => c.dataset.label + ': ' + money(c.parsed.y) } } }, scales: { x: { ...axis, grid: { display: false } }, y: { ...axis, ticks: { callback: (v) => money(v) } } } },
      }),
      new Chart(document.getElementById('histChart'), {
        type: 'bar',
        data: { labels: D.histogram.map((b) => b.last ? short(b.from) + '+' : short(b.from) + '–' + short(b.to)), datasets: [{ data: D.histogram.map((b) => b.count), backgroundColor: css('--series-1'), borderRadius: 4, borderSkipped: 'start', categoryPercentage: 0.9, barPercentage: 0.95 }] },
        options: { maintainAspectRatio: false, plugins: { legend: { display: false }, tooltip: { ...tooltip, callbacks: { title: (i) => { const b = D.histogram[i[0].dataIndex]; return b.last ? money(b.from) + ' and above' : money(b.from) + ' – ' + money(b.to); }, label: (c) => c.parsed.y.toLocaleString() + ' customers' } } }, scales: { x: { ...axis, grid: { display: false } }, y: { ...axis, title: { display: true, text: 'Customers' } } } },
      }),
      new Chart(document.getElementById('paretoChart'), {
        type: 'line',
        data: { datasets: [{ data: D.pareto, borderColor: css('--series-1'), backgroundColor: css('--series-1'), borderWidth: 2, pointRadius: (c) => (c.raw && c.raw.x === 20 ? 5 : 0), pointHoverRadius: 5, pointBorderColor: surface, pointBorderWidth: 2, tension: 0.2 }] },
        options: { maintainAspectRatio: false, parsing: false, interaction: { mode: 'nearest', axis: 'x', intersect: false }, plugins: { legend: { display: false }, tooltip: { ...tooltip, callbacks: { title: (i) => 'Top ' + i[0].parsed.x + '% of customers', label: (c) => c.parsed.y + '% of revenue' } } }, scales: { x: { ...axis, type: 'linear', min: 0, max: 100, ticks: { callback: (v) => v + '%' }, title: { display: true, text: 'Customers (highest revenue first)' } }, y: { ...axis, min: 0, max: 100, ticks: { callback: (v) => v + '%' } } } },
      }),
    ];
  }
  draw();
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', draw);
  document.getElementById('theme').addEventListener('click', () => { root.dataset.theme = isDark() ? 'light' : 'dark'; draw(); });
})();
</script>
</body>
</html>`;
}

/**
 * Gather everything the dashboard needs from the DB (after an analysis run).
 * @param {import('../db/index.js').Db} db
 * @param {{ summary: any, insights: import('../insights.js').Insights, chartJs: { inline?: string, src?: string }, title?: string, asOf?: Date }} opts
 */
export async function buildDashboard(db, { summary, insights, chartJs, title, asOf = new Date(summary.asOf) }) {
  const { cohortCurves, monthlyRevenue, listCustomers, recentChanges } = await import('../analyze.js');
  const [cohorts, monthly, top, slipping, changes, values] = await Promise.all([
    cohortCurves(db, { asOf }),
    monthlyRevenue(db, { asOf }),
    listCustomers(db, { limit: 25 }),
    listCustomers(db, { segment: 'vip_slipping', limit: 25 }),
    recentChanges(db, { sinceDays: 30, limit: 25 }),
    db.query('SELECT total_ltv::float8 AS v, revenue::float8 AS r FROM customer_metrics'),
  ]);
  return renderDashboard({
    summary, insights, cohorts, monthly, top, slipping, changes,
    ltvValues: values.map((x) => x.v), revenues: values.map((x) => x.r), chartJs, title,
  });
}

export async function inlineChartJs() {
  return { inline: (await readFile(CHART_JS_PATH, 'utf8')).replace(/<\/script/gi, '<\\/script') };
}
