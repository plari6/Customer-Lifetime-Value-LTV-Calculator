// @ts-check
/**
 * Exports: full CSV for CRMs / spreadsheets, JSON, and ad-platform audience files
 * (Meta custom audience with value column for value-based lookalikes; Google Customer Match).
 */
import { SEGMENT_BY_KEY } from './segments.js';
import { toCsv } from './demo.js';

/** @param {string | null} name */
function splitName(name) {
  const parts = String(name ?? '').trim().split(/\s+/).filter(Boolean);
  return { first: parts[0] ?? '', last: parts.slice(1).join(' ') };
}

/**
 * @param {any[]} rows from listCustomers
 * @param {'csv' | 'json' | 'meta' | 'google'} format
 */
export function formatExport(rows, format) {
  if (format === 'json') return JSON.stringify(rows, null, 2) + '\n';
  if (format === 'meta') {
    // Meta Ads custom audience file. "value" enables value-based lookalikes.
    return toCsv(rows.filter((r) => r.email).map((r) => {
      const { first, last } = splitName(r.name);
      return { email: r.email, fn: first, ln: last, country: r.country ?? '', value: Number(r.total_ltv).toFixed(2) };
    }));
  }
  if (format === 'google') {
    // Google Ads Customer Match headers.
    return toCsv(rows.filter((r) => r.email).map((r) => {
      const { first, last } = splitName(r.name);
      return { Email: r.email, 'First Name': first, 'Last Name': last, Country: r.country ?? '' };
    }));
  }
  return toCsv(rows.map((r) => ({
    customer_id: r.id,
    email: r.email ?? '',
    name: r.name ?? '',
    country: r.country ?? '',
    segment: r.segment,
    segment_label: SEGMENT_BY_KEY[r.segment]?.label ?? r.segment,
    next_action: SEGMENT_BY_KEY[r.segment]?.play ?? '',
    orders: r.orders,
    revenue: Number(r.revenue).toFixed(2),
    aov: Number(r.aov).toFixed(2),
    first_order: new Date(r.first_order_at).toISOString().slice(0, 10),
    last_order: new Date(r.last_order_at).toISOString().slice(0, 10),
    days_since_last_order: r.recency_days,
    avg_days_between_orders: r.avg_gap_days ?? '',
    p_alive: Number(r.p_alive).toFixed(3),
    expected_orders_next_period: Number(r.expected_orders).toFixed(2),
    historical_ltv: Number(r.historical_ltv).toFixed(2),
    predicted_ltv: Number(r.predicted_ltv).toFixed(2),
    total_ltv: Number(r.total_ltv).toFixed(2),
    ltv_percentile: Math.round(Number(r.ltv_percentile) * 100),
    rfm: `${r.r_score}${r.f_score}${r.m_score}`,
  })));
}
