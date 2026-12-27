-- ============================================================
-- 003_admin.sql — complimentary access granted from the admin portal
-- Additive only.
-- ============================================================

ALTER TABLE users ADD COLUMN IF NOT EXISTS comp_until TIMESTAMPTZ;

ALTER TABLE users ADD COLUMN IF NOT EXISTS comp_note TEXT;

CREATE TABLE IF NOT EXISTS site_events (
  id       BIGSERIAL PRIMARY KEY,
  ts       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  kind     TEXT NOT NULL,
  name     TEXT NOT NULL,
  referrer TEXT,
  source   TEXT,
  country  TEXT,
  device   TEXT,
  browser  TEXT,
  visitor  TEXT
);

CREATE INDEX IF NOT EXISTS idx_site_events_ts ON site_events(ts);

CREATE INDEX IF NOT EXISTS idx_site_events_kind_name ON site_events(kind, name, ts);
