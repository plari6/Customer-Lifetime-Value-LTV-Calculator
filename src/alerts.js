// @ts-check
/**
 * Segment-move alerts: tell the sales team the moment a valuable customer slips
 * (or levels up), via Slack / Discord / Teams / any JSON webhook (n8n, Make, Zapier, CRM).
 */
import { SEGMENT_BY_KEY } from './segments.js';
import { money } from './insights.js';

/** Moves worth a human's attention. */
const IMPORTANT = new Set(['vip->vip_slipping', 'loyal->at_risk', 'vip->at_risk', 'vip->inactive', 'vip_slipping->inactive', 'loyal->vip', 'promising->vip', 'new->vip', 'vip_slipping->vip', 'at_risk->vip', 'at_risk->loyal', 'inactive->vip']);

/**
 * @param {{ from: string | null, to: string, totalLtv: number }[]} changes
 * @param {{ minValue?: number }} [opts]
 */
export function importantChanges(changes, { minValue = 0 } = {}) {
  return changes
    .filter((c) => c.from && IMPORTANT.has(`${c.from}->${c.to}`) && c.totalLtv >= minValue)
    .sort((a, b) => b.totalLtv - a.totalLtv);
}

/**
 * @param {any[]} changes from runAnalysis().changes
 * @param {string} currency
 */
export function formatAlert(changes, currency) {
  const down = changes.filter((c) => ['vip_slipping', 'at_risk', 'inactive'].includes(c.to));
  const up = changes.filter((c) => !['vip_slipping', 'at_risk', 'inactive'].includes(c.to));
  const line = (/** @type {any} */ c) => `• ${c.name || c.email || c.customerId} - ${SEGMENT_BY_KEY[c.from]?.label ?? c.from} → ${SEGMENT_BY_KEY[c.to]?.label ?? c.to} · LTV ${money(c.totalLtv, currency)}${c.recencyDays !== undefined ? ` · last order ${c.recencyDays}d ago` : ''}`;
  const parts = [];
  if (down.length) parts.push(`*${down.length} valuable customer(s) slipping*`, ...down.slice(0, 15).map(line), down.length > 15 ? `…and ${down.length - 15} more (ltv changes)` : '');
  if (up.length) parts.push(`*${up.length} customer(s) moved up*`, ...up.slice(0, 10).map(line));
  if (down.length) parts.push(`Play: ${SEGMENT_BY_KEY.vip_slipping.play}`);
  return parts.filter(Boolean).join('\n');
}

/**
 * @param {string} url
 * @param {string} text
 * @param {unknown} data
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [opts]
 */
export async function sendWebhook(url, text, data, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  const host = new URL(url).hostname;
  const body = host.endsWith('discord.com') || host.endsWith('discordapp.com')
    ? { content: text.slice(0, 1990) }
    : host.endsWith('hooks.slack.com') ? { text }
      : host.includes('office.com') || host.includes('logic.azure.com') ? { text: text.replace(/\n/g, '\n\n') }
        : { text, event: 'ltv.segment_changes', data };
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return { ok: true, status: res.status };
      lastErr = new Error(`webhook HTTP ${res.status}`);
      if (res.status < 500 && res.status !== 429) break;
    } catch (err) { lastErr = err; }
    await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
  }
  return { ok: false, error: /** @type {Error} */ (lastErr).message };
}

/**
 * @param {any[]} changes
 * @param {import('./config.js').Config} cfg
 * @param {{ fetchImpl?: typeof fetch, dryRun?: boolean }} [opts]
 */
export async function notifyChanges(changes, cfg, { fetchImpl, dryRun = false } = {}) {
  const list = importantChanges(changes, { minValue: cfg.alerts.minValue });
  if (!list.length) return { sent: false, reason: 'no important segment moves', count: 0 };
  const text = formatAlert(list, cfg.baseCurrency);
  if (dryRun || !cfg.alerts.webhookUrl) return { sent: false, reason: cfg.alerts.webhookUrl ? 'dry run' : 'ALERT_WEBHOOK_URL not set', count: list.length, text };
  const r = await sendWebhook(cfg.alerts.webhookUrl, text, list, { fetchImpl });
  return { sent: r.ok, reason: r.ok ? 'sent' : r.error, count: list.length, text };
}
