// @ts-check
/**
 * Customer segments: who they are, the rule that puts a customer there, and the sales play.
 * Order = display order = chart color order (identity colors, assigned once, never by rank).
 */

export const SEGMENTS = /** @type {const} */ ([
  {
    key: 'vip',
    label: 'VIP',
    color: '#257de0', colorDark: '#338ced',
    who: 'Top customers by lifetime value who are still buying on their usual cycle.',
    play: 'Protect and expand: personal thank-you, early access to launches, referral ask, upsell to premium bundles. Never send them generic discounts.',
    channel: 'Personal email / WhatsApp from the owner or account manager',
    priority: 2,
  },
  {
    key: 'vip_slipping',
    label: 'VIP slipping',
    color: '#f47230', colorDark: '#e76624',
    who: 'Top-value customers who have gone quiet longer than their normal buying gap.',
    play: 'Win back within 48 hours: personal call or message, ask what changed, offer an exclusive incentive. Highest-ROI list in the business.',
    channel: 'Phone call or 1:1 message, then a personal email',
    priority: 1,
  },
  {
    key: 'loyal',
    label: 'Loyal',
    color: '#00b894', colorDark: '#00a888',
    who: 'Repeat buyers still active, not yet in the top value band.',
    play: 'Move them up to VIP: bundles, subscription or auto-replenish offer, loyalty tier, cross-sell the category they have not bought yet.',
    channel: 'Email flows + SMS',
    priority: 3,
  },
  {
    key: 'new',
    label: 'New',
    color: '#f2a600', colorDark: '#d28e05',
    who: 'First order very recently.',
    play: 'Second-order sprint: onboarding / how-to sequence, review request, time-limited second-order offer. A second order roughly doubles retention odds.',
    channel: 'Welcome email flow',
    priority: 4,
  },
  {
    key: 'promising',
    label: 'Promising',
    color: '#ee7fac', colorDark: '#e24d8b',
    who: 'Active one- or two-time buyers.',
    play: 'Nurture: recommendations based on the first purchase, social proof, light incentive to build the habit.',
    channel: 'Email + retargeting ads',
    priority: 5,
  },
  {
    key: 'at_risk',
    label: 'At risk',
    color: '#008a17', colorDark: '#0aac23',
    who: 'Past their usual buying gap but not gone yet.',
    play: 'Re-engage: "running low?" replenishment reminder, what is new, a modest comeback offer with a deadline.',
    channel: 'Email + SMS + retargeting',
    priority: 6,
  },
  {
    key: 'inactive',
    label: 'Inactive',
    color: '#6a4ce2', colorDark: '#9887ef',
    who: 'No order for a long time and low value.',
    play: 'One low-cost win-back attempt, then suppress from paid ads and frequent email (saves spend, protects deliverability). Use as an exclusion / lookalike-negative audience.',
    channel: 'One automated email, then suppression list',
    priority: 7,
  },
]);

/** @typedef {typeof SEGMENTS[number]['key']} SegmentKey */

export const SEGMENT_BY_KEY = Object.fromEntries(SEGMENTS.map((s) => [s.key, s]));

/** @param {number[]} xs */
export function median(xs) {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Work out risk / inactive day thresholds. 'auto' uses the store's own buying cycle:
 * risk = 2 x the median gap between orders of repeat customers (30-180 days),
 * inactive = 2 x risk (at least 120 days).
 * @param {{ avgGapDays: number | null }[]} customers
 * @param {import('./config.js').Config['segments']} cfg
 */
export function resolveThresholds(customers, cfg) {
  const gaps = customers.map((c) => c.avgGapDays).filter((g) => g !== null && g > 0);
  const medianGap = gaps.length >= 5 ? median(/** @type {number[]} */ (gaps)) : NaN;
  const riskDays = cfg.riskDays === 'auto'
    ? (Number.isFinite(medianGap) ? Math.round(Math.min(180, Math.max(30, medianGap * 2))) : 90)
    : cfg.riskDays;
  const inactiveDays = cfg.inactiveDays === 'auto' ? Math.max(120, riskDays * 2) : Math.max(cfg.inactiveDays, riskDays + 1);
  return {
    riskDays, inactiveDays, newDays: cfg.newDays, loyalOrders: cfg.loyalOrders, vipShare: cfg.vipShare,
    medianGapDays: Number.isFinite(medianGap) ? Math.round(medianGap) : null,
    auto: { risk: cfg.riskDays === 'auto', inactive: cfg.inactiveDays === 'auto' },
  };
}

/**
 * @param {{ ltvPercentile: number, recencyDays: number, tenureDays: number, orders: number, revenue: number }} c
 * @param {ReturnType<typeof resolveThresholds>} t
 * @returns {SegmentKey}
 */
export function assignSegment(c, t) {
  const top = c.revenue > 0 && c.ltvPercentile >= 1 - t.vipShare;
  if (top) {
    if (c.recencyDays <= t.riskDays) return 'vip';
    if (c.recencyDays <= t.inactiveDays * 2) return 'vip_slipping';
    return 'inactive';
  }
  if (c.recencyDays > t.inactiveDays) return 'inactive';
  if (c.recencyDays > t.riskDays) return 'at_risk';
  if (c.tenureDays <= t.newDays) return 'new';
  if (c.orders >= t.loyalOrders) return 'loyal';
  return 'promising';
}

/**
 * Quintile score 1-5 by rank (ties share the lower score). higherIsBetter=false for recency.
 * @param {number[]} values
 * @param {boolean} higherIsBetter
 */
export function quintileScores(values, higherIsBetter = true) {
  const idx = values.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const out = new Array(values.length);
  const n = values.length;
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && idx[j + 1][0] === idx[i][0]) j++;
    const score = Math.min(5, Math.floor((i / n) * 5) + 1);
    for (let k = i; k <= j; k++) out[idx[k][1]] = higherIsBetter ? score : 6 - score;
    i = j + 1;
  }
  return out;
}
