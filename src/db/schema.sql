-- Customer Lifetime Value schema (PostgreSQL 14+ / PGlite)

CREATE TABLE IF NOT EXISTS customers (
  id          TEXT PRIMARY KEY,
  email       TEXT,
  name        TEXT,
  country     TEXT,
  source      TEXT,
  first_seen  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS customers_email_idx ON customers (lower(email));

CREATE TABLE IF NOT EXISTS orders (
  id               TEXT PRIMARY KEY,
  customer_id      TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  ordered_at       TIMESTAMPTZ NOT NULL,
  -- amounts in the base currency (converted on import)
  amount           NUMERIC(14,2) NOT NULL,
  refunded_amount  NUMERIC(14,2) NOT NULL DEFAULT 0,
  original_amount  NUMERIC(14,2),
  original_currency TEXT,
  status           TEXT NOT NULL DEFAULT 'paid',   -- paid | refunded | cancelled
  channel          TEXT,
  source           TEXT,
  imported_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_customer_idx ON orders (customer_id, ordered_at);
CREATE INDEX IF NOT EXISTS orders_date_idx ON orders (ordered_at);

-- One row per customer, rewritten by every `ltv analyze` run.
CREATE TABLE IF NOT EXISTS customer_metrics (
  customer_id      TEXT PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
  orders           INTEGER NOT NULL,
  revenue          NUMERIC(14,2) NOT NULL,
  aov              NUMERIC(14,2) NOT NULL,
  first_order_at   TIMESTAMPTZ NOT NULL,
  last_order_at    TIMESTAMPTZ NOT NULL,
  recency_days     INTEGER NOT NULL,
  tenure_days      INTEGER NOT NULL,
  avg_gap_days     NUMERIC(10,1),
  p_alive          NUMERIC(6,4) NOT NULL,
  expected_orders  NUMERIC(10,3) NOT NULL,
  expected_aov     NUMERIC(14,2) NOT NULL,
  historical_ltv   NUMERIC(14,2) NOT NULL,
  predicted_ltv    NUMERIC(14,2) NOT NULL,
  total_ltv        NUMERIC(14,2) NOT NULL,
  ltv_percentile   NUMERIC(6,4) NOT NULL,
  r_score          SMALLINT NOT NULL,
  f_score          SMALLINT NOT NULL,
  m_score          SMALLINT NOT NULL,
  segment          TEXT NOT NULL,
  model            TEXT NOT NULL,
  computed_at      TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS customer_metrics_segment_idx ON customer_metrics (segment, total_ltv DESC);

-- Segment moves (e.g. vip -> vip_slipping) = sales triggers.
CREATE TABLE IF NOT EXISTS segment_changes (
  id            BIGSERIAL PRIMARY KEY,
  customer_id   TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
  from_segment  TEXT,
  to_segment    TEXT NOT NULL,
  total_ltv     NUMERIC(14,2) NOT NULL,
  changed_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS segment_changes_at_idx ON segment_changes (changed_at DESC);

-- Model fit + run summary for each analysis run.
CREATE TABLE IF NOT EXISTS analysis_runs (
  id           BIGSERIAL PRIMARY KEY,
  as_of        TIMESTAMPTZ NOT NULL,
  model        TEXT NOT NULL,
  params       JSONB NOT NULL,
  summary      JSONB NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
