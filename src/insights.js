// @ts-check
/**
 * Executive insights: a short, numbers-grounded briefing with the next sales actions.
 * AI path: multi-model fallback router (Gemini -> ... -> Ollama). Output is JSON, validated,
 * and rejected (next model tried) if it quotes numbers that are not in the facts.
 * Non-AI path: deterministic rules produce the same structure, so a report always has insights.
 */
import { SEGMENT_BY_KEY } from './segments.js';

/** @typedef {ReturnType<typeof import('./analyze.js').summarize>} Summary */
/**
 * @typedef {object} Insights
 * @property {string} headline
 * @property {string[]} findings
 * @property {{ segment: string, action: string, why: string, impact: string }[]} actions
 * @property {string} source   "ai:<model>" | "rules"
 */

/** @param {number} n @param {string} cur */
export function money(n, cur = 'USD') {
  try {
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: cur, maximumFractionDigits: Math.abs(n) >= 1000 ? 0 : 2 }).format(n);
  } catch {
    return `${n.toFixed(2)} ${cur}`;
  }
}
/** @param {number} x */
export const pct = (x) => `${Math.round(x * 100)}%`;

/**
 * Deterministic insights (always available).
 * @param {Summary} s
 * @returns {Insights}
 */
export function ruleInsights(s) {
  const cur = s.currency;
  const seg = Object.fromEntries(s.segments.map((x) => [x.key, x]));
  const t = s.totals;
  const findings = [];
  findings.push(`The top 20% of customers bring in ${pct(t.top20RevenueShare)} of revenue; VIPs (incl. slipping) alone bring ${pct(t.vipRevenueShare)}.`);
  findings.push(`${pct(t.repeatRate)} of customers ordered more than once; average customer value is ${money(t.avgTotalLtv, cur)} (${money(t.avgHistoricalLtv, cur)} so far + ${money(t.avgPredictedLtv, cur)} expected in the next ${s.horizonMonths} months${s.grossMargin < 1 ? ', at gross margin' : ''}).`);
  if (seg.vip_slipping.customers) {
    findings.push(`${seg.vip_slipping.customers} VIP customers have gone quiet (avg ${seg.vip_slipping.avgRecencyDays} days since last order); they used to be worth ${money(seg.vip_slipping.annualValue, cur)} a year.`);
  }
  if (seg.at_risk.customers) {
    findings.push(`${seg.at_risk.customers} customers are past their usual ${s.thresholds.riskDays}-day buying gap (at risk), worth ${money(seg.at_risk.annualValue, cur)} a year.`);
  }
  if (seg.inactive.customers) {
    findings.push(`${pct(seg.inactive.share)} of the customer list is inactive (no order in ${s.thresholds.inactiveDays}+ days); suppressing them from paid audiences cuts wasted ad spend.`);
  }
  if (t.ltvToCac !== null) {
    const verdict = t.ltvToCac >= 3 ? 'healthy (>= 3:1)' : t.ltvToCac >= 1 ? 'thin (target 3:1)' : 'unprofitable (< 1:1)';
    findings.push(`LTV:CAC is ${t.ltvToCac}:1 at a CAC of ${money(t.cac ?? 0, cur)}: ${verdict}.`);
  }

  /** @type {Insights['actions']} */
  const actions = [];
  const add = (/** @type {string} */ key, /** @type {string} */ impact) => {
    const x = seg[key];
    if (!x?.customers) return;
    actions.push({ segment: SEGMENT_BY_KEY[key].label, action: SEGMENT_BY_KEY[key].play, why: `${x.customers} customers, ${money(x.revenue, cur)} lifetime revenue, avg ${x.avgRecencyDays} days since last order.`, impact });
  };
  add('vip_slipping', `Winning back 1 in 4 recovers about ${money(seg.vip_slipping.annualValue * 0.25, cur)} a year.`);
  add('at_risk', `Re-activating 15% recovers about ${money(seg.at_risk.annualValue * 0.15, cur)} a year.`);
  add('vip', `A 10% lift in VIP spend adds about ${money(seg.vip.annualValue * 0.1, cur)} a year.`);
  add('new', `Turning 10% more new buyers into repeat buyers lifts their expected value toward the loyal average (${money(seg.loyal.avgLtv, cur)}).`);
  add('inactive', 'Lower email/ads cost and better deliverability; keep one yearly win-back touch.');

  const headline = seg.vip_slipping.customers
    ? `${seg.vip_slipping.customers} VIPs worth ${money(seg.vip_slipping.annualValue, cur)}/yr are slipping away - call them this week.`
    : `Top 20% of customers drive ${pct(t.top20RevenueShare)} of revenue - protect them first.`;
  return { headline, findings, actions: actions.slice(0, 5), source: 'rules' };
}

/** Facts handed to the model (no personal data). @param {Summary} s */
export function factsFor(s) {
  return {
    currency: s.currency,
    horizonMonths: s.horizonMonths,
    grossMargin: s.grossMargin,
    thresholds: { riskDays: s.thresholds.riskDays, inactiveDays: s.thresholds.inactiveDays, medianGapDays: s.thresholds.medianGapDays },
    totals: { ...s.totals, repeatRatePct: Math.round(s.totals.repeatRate * 100), top20RevenueSharePct: Math.round(s.totals.top20RevenueShare * 100), vipRevenueSharePct: Math.round(s.totals.vipRevenueShare * 100) },
    segments: s.segments.map((x) => ({
      segment: x.key, label: x.label, customers: x.customers, sharePct: Math.round(x.share * 100), revenue: x.revenue,
      revenueSharePct: Math.round(x.revenueShare * 100), avgLtv: x.avgLtv, avgOrders: x.avgOrders,
      avgRecencyDays: x.avgRecencyDays, predicted: x.predicted, annualValue: x.annualValue, defaultPlay: x.play,
    })),
  };
}

/**
 * Throw if the text quotes a number (>= 10) that is not in the facts (+/- 1.5% or rounding).
 * @param {string} text @param {unknown} facts
 */
export function assertGrounded(text, facts) {
  const known = [];
  JSON.stringify(facts, (_k, v) => { if (typeof v === 'number') known.push(v); return v; });
  for (const raw of text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []) {
    const n = Number(raw.replace(/,/g, ''));
    if (!Number.isFinite(n) || n < 10) continue;
    if ([12, 24, 30, 48, 60, 90].includes(n)) continue; // common time words ("48 hours", "30 days")
    const ok = known.some((k) => Math.abs(k - n) <= Math.max(1, Math.abs(k) * 0.015) || Math.abs(k * 100 - n) <= 1);
    if (!ok) throw new Error(`ungrounded number ${raw}`);
  }
}

/** @param {string} text */
function parseInsights(text, /** @type {unknown} */ facts) {
  const json = JSON.parse(text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, ''));
  if (typeof json.headline !== 'string' || !Array.isArray(json.findings) || !Array.isArray(json.actions)) throw new Error('bad shape');
  const out = {
    headline: json.headline.slice(0, 300),
    findings: json.findings.filter((f) => typeof f === 'string').slice(0, 6).map((f) => f.slice(0, 400)),
    actions: json.actions.filter((a) => a && typeof a.action === 'string').slice(0, 5).map((a) => ({
      segment: String(a.segment ?? ''), action: String(a.action).slice(0, 400), why: String(a.why ?? '').slice(0, 300), impact: String(a.impact ?? '').slice(0, 300),
    })),
  };
  if (!out.findings.length || !out.actions.length) throw new Error('empty insights');
  assertGrounded(JSON.stringify(out), facts);
  return out;
}

const SYSTEM = `You are a senior e-commerce retention strategist writing a briefing for a business owner.
You get customer-lifetime-value facts as JSON. Use ONLY numbers that appear in the facts (you may round them; do not compute new totals or invent estimates).
Return JSON only: {"headline": string, "findings": string[3-5], "actions": [{"segment": string, "action": string, "why": string, "impact": string}] (3-5, most valuable first)}.
Findings: plain language, one sentence each, the "so what" for revenue. Actions: concrete, sales/marketing automation steps for a segment (what to send, which channel, when). Impact: qualitative unless a number from the facts supports it.`;

/**
 * @param {Summary} summary
 * @param {{ ai?: import('./ai/index.js').LLMRouter | null, onWarn?: (msg: string) => void }} [opts]
 * @returns {Promise<Insights>}
 */
export async function buildInsights(summary, { ai = null, onWarn = () => {} } = {}) {
  const fallback = ruleInsights(summary);
  if (!ai || ai.enabledCount === 0) return fallback;
  const facts = factsFor(summary);
  try {
    const r = await ai.generate({
      system: SYSTEM,
      messages: [{ role: 'user', content: JSON.stringify(facts) }],
      json: true,
      temperature: 0.3,
      maxTokens: 2048,
      parse: (text) => parseInsights(text, facts),
    });
    return { .../** @type {Omit<Insights, 'source'>} */ (r.data), source: `ai:${r.target}` };
  } catch (err) {
    onWarn(`AI insights unavailable (${/** @type {Error} */ (err).message}); using rule-based insights.`);
    return fallback;
  }
}
