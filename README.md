# Customer Lifetime Value (LTV) Calculator

Turn a store's order history into **who your VIPs are, which ones are slipping away, what every customer is worth over the next 12 months, and which customers to stop paying to reach**. You get a CLI, a REST API and a Chart.js dashboard, backed by PostgreSQL.

![Dashboard](docs/dashboard.png)

**Stack:** JavaScript (Node.js 20+ ESM), Express 5, PostgreSQL (`pg`, or embedded PGlite when no server is available), Chart.js 4. It is a single-developer CLI and API built on the stack named on the project card, so it uses plain JS with `@ts-check` JSDoc and no build step.

## What it does

1. **Imports purchase history** from Shopify, Stripe and WooCommerce exports or any CSV. The format is detected automatically, columns are mapped by alias, and EU numbers (`1.234,56`), ambiguous dates, refunds, cancellations, multi-currency (FX) and Shopify's one-row-per-line-item format are all handled. Re-importing the same file updates rows instead of duplicating them. Orders can also be pushed live to `POST /api/orders` from a webhook (Shopify, Stripe, n8n, Make, Zapier).
2. **Predicts LTV per customer** with two probabilistic models:
   - **Modified BG/NBD** predicts expected orders in the next N months and **P(still active)**. Unlike plain BG/NBD, it lets one-time buyers churn too.
   - **Gamma-Gamma** predicts expected order value, pulling customers with few orders toward the store average.
   - Results are discounted (`DISCOUNT_RATE`) and can be expressed as gross margin (`GROSS_MARGIN`): **total LTV = value to date + expected future value**.
   - Small stores fall back automatically to an explainable heuristic.
3. **Segments every customer**, using thresholds that adapt to the store's own buying cycle:

   | Segment | Rule | Play |
   |---|---|---|
   | **VIP** | top 10% by LTV, still buying on cycle | protect and expand: early access, referrals, premium upsell |
   | **VIP slipping** | top 10% but quiet longer than their normal gap | win back within 48 hours, personally (call list) |
   | **Loyal** | 3+ orders, active | move them up to VIP: bundles, subscription, loyalty tier |
   | **New** | first order in the last 30 days | second-order sprint |
   | **Promising** | active 1-2 time buyers | nurture and cross-sell |
   | **At risk** | past the usual buying gap | replenishment reminder, comeback offer |
   | **Inactive** | long gone, low value | one win-back, then suppress from paid ads |

4. **Acts on it**:
   - Segment moves (VIP → slipping, loyal → at risk, upgrades) are stored and sent to **Slack, Discord, Teams or any webhook**.
   - Exports a **CRM CSV** with next action per customer, a **Meta custom audience with a value column** (for value-based lookalikes) and a **Google Customer Match** file.
   - AI-written **executive insights** go through the multi-model fallback router (Gemini → Groq → NVIDIA → OpenRouter → Ollama). Any answer that quotes a number not in the data is rejected, and rule-based insights are used when no AI is available.
5. **Reports**: a self-contained HTML dashboard (Chart.js inlined, works offline, light and dark) with KPIs, revenue by segment, new vs repeat revenue, cohort LTV curves, the LTV distribution, revenue concentration, the VIP call list and recent segment moves.

## Quick start

```bash
npm install
node bin/ltv.js demo            # synthetic 1,500-customer store -> ltv-demo-report.html (no keys, no database server)
```

With real data:

```bash
cp .env.example .env            # set BASE_CURRENCY, FX_RATES, GROSS_MARGIN, CAC...
node bin/ltv.js import orders_export.csv --dry-run      # check detected format + column mapping
node bin/ltv.js import orders_export.csv --analyze
node bin/ltv.js report --title "Acme Store" --out acme-ltv.html
node bin/ltv.js customers --segment vip_slipping         # call list
node bin/ltv.js export --segment vip --format meta --out vip-audience.csv
node bin/ltv.js serve                                    # http://localhost:3000
```

`npm link` installs the `ltv` command globally.

## Commands

| Command | Purpose |
|---|---|
| `ltv demo [--customers 1500] [--no-ai]` | generate a demo store, import, analyze, write the dashboard |
| `ltv import <file> [--preset auto\|shopify\|stripe\|woocommerce\|generic] [--map field="Column"] [--date-format dmy\|mdy] [--dry-run] [--analyze]` | import orders |
| `ltv analyze [--as-of 2026-06-30] [--heuristic] [--no-ai] [--no-alerts] [--dry-run-alerts] [--json]` | fit, score, segment, record moves, alert |
| `ltv segments` | segment summary plus the play for each |
| `ltv customers [--segment vip] [--sort total_ltv\|predicted_ltv\|revenue\|recency\|p_alive] [--search text]` | ranked customer list |
| `ltv customer <id or email>` | one customer: metrics, orders, segment history |
| `ltv changes [--days 30]` | recent segment moves (sales triggers) |
| `ltv report [--out file] [--title name] [--no-ai]` | HTML dashboard |
| `ltv export [--segment key] [--format csv\|json\|meta\|google] [--out file]` | CRM and ad audience files |
| `ltv serve [--port 3000] [--analyze-every 24]` | API, live dashboard and scheduled re-analysis |
| `ltv doctor [--ping]` | config, database and AI model health |
| `ltv reset --yes` | delete all data |

Global options: `--db-dir <dir>` (embedded DB folder, e.g. one per client), `--database-url <url>`, `--simulate-outage gemini,groq` (demo of the AI fallback).

**Fields recognised on import:** `order_id`, `customer_id`, `email`, `name` / `first_name` + `last_name`, `order_date`, `amount`, `currency`, `status`, `refunded_amount`, `country`, `channel`. Only a date, an amount and one customer identifier (id, email or name) are required.

## REST API

Set `LTV_API_KEY` to require the key on every route except `/health`. Send it as `Authorization: Bearer <key>` or `x-api-key`; browsers can use HTTP Basic with the key as the password. Without a key the server binds to localhost, is read-only, and write endpoints return 403.

| Method | Path | |
|---|---|---|
| GET | `/` | live dashboard |
| GET | `/health` | status, last analysis, AI model states |
| GET | `/api/summary` | totals, segments, model, insights |
| GET | `/api/segments` | segment table |
| GET | `/api/customers?segment=&q=&sort=&limit=&offset=` | ranked customers |
| GET | `/api/customers/:idOrEmail` | detail, orders, segment history |
| GET | `/api/changes?days=30` | segment moves |
| GET | `/api/cohorts`, `/api/revenue/monthly` | chart data |
| GET | `/api/export?segment=&format=csv\|json\|meta\|google` | download |
| POST | `/api/orders?source=shopify&analyze=1` | one order, an array, or `{ "orders": [...] }` |
| POST | `/api/analyze?ai=0&dryRun=1` | re-run the analysis and send alerts |

## Deploy

```bash
cp .env.example .env   # set LTV_API_KEY
docker compose up -d   # PostgreSQL 17 + API on :3000, re-analysis every 24 h
docker compose run --rm ltv import /imports/orders.csv --analyze   # put the CSV in ./imports
```

Any PostgreSQL 14+ works, including Supabase, Neon, RDS and Render: set `DATABASE_URL`, and SSL is enabled automatically for hosted providers. The single container (`Dockerfile`) can also run on its own using embedded PGlite on the `/data` volume.

## How the numbers work

- **Inputs per customer:** paid orders (fully refunded and cancelled orders don't count), net revenue (after partial refunds), repeat purchase days `x`, weeks from first to last order `tx`, and weeks since first order `T`.
- **Predicted LTV:**
  - expected orders per month (MBG/NBD), discounted month by month,
  - × expected order value (Gamma-Gamma),
  - × gross margin.
- **Total LTV** = revenue to date × margin + predicted LTV. **VIP** means the top `VIP_SHARE` of customers by total LTV.
- **Value at risk** is the yearly value that VIP-slipping and at-risk customers used to bring in.
- **Model checks:** the model needs at least 50 customers including 20 repeat buyers; otherwise the heuristic is used and the report says so. The report also warns when order frequency and order value are strongly correlated, because Gamma-Gamma assumes they are independent.
- **Validation:** the tests check that the fit recovers simulated parameters and that predicted future orders match a Monte Carlo simulation to within 5%.

## Tests

```bash
npm test   # 36 tests: parsing, importers, model maths, analysis on PGlite, insights/AI fallback, alerts, exports, API, CLI
```

No network or API keys needed.

## License

MIT
