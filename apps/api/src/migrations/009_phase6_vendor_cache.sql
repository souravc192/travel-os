-- ============================================================
-- Travel OS — Phase 6: Vendor Comparison Engine (flight price scraping)
-- Depends on: 008_phase5d_feedback_complaint.sql
--
-- vendor_price_cache backs the scraper cache layer (scrapers/cache.ts):
--   • One row per unique search (origin + destination + date + cabin_class),
--     keyed by cache_key = SHA256 of those four fields.
--   • `options` holds the merged, normalised VendorResult[] as JSONB.
--   • 60-minute TTL enforced via expires_at; rows older than 45 min are
--     served AND trigger a background refresh (staleness handled in app code,
--     but fetched_at is stored here so the app can decide).
--
-- This table is the single durable store the spec calls the "Supabase
-- vendor_price_cache table". Swapping the price source (scraper → paid API)
-- does not touch this schema — only VendorResult producers change.
-- ============================================================

BEGIN;

CREATE TABLE IF NOT EXISTS vendor_price_cache (
  id             UUID PRIMARY KEY DEFAULT uuid_generate_v4(),

  -- SHA256(origin + destination + date + cabin_class), lowercased hex.
  cache_key      VARCHAR(64) NOT NULL UNIQUE,

  -- Denormalised query fields (handy for debugging / analytics / manual purge).
  origin         VARCHAR(8)  NOT NULL,          -- IATA code, e.g. BOM
  destination    VARCHAR(8)  NOT NULL,          -- IATA code, e.g. DEL
  departure_date DATE        NOT NULL,
  cabin_class    VARCHAR(24) NOT NULL,          -- economy | premium_economy | business | first

  -- Merged, normalised VendorResult[] exactly as returned to the API.
  options        JSONB       NOT NULL DEFAULT '[]'::jsonb,
  option_count   INT         NOT NULL DEFAULT 0,

  -- Which sources actually contributed (e.g. {"ixigo","easemytrip"}).
  vendors        TEXT[]      NOT NULL DEFAULT '{}',

  fetched_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at     TIMESTAMPTZ NOT NULL,          -- fetched_at + TTL; caller checks NOW() < expires_at
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Fast lookups on the two hot access paths.
CREATE UNIQUE INDEX IF NOT EXISTS idx_vendor_cache_key    ON vendor_price_cache (cache_key);
CREATE INDEX        IF NOT EXISTS idx_vendor_cache_expiry ON vendor_price_cache (expires_at);

COMMIT;
