-- ============================================================
-- Travel OS — Phase 6: Vendor price cache (scraper engine)
-- Depends on: 008_phase5d_feedback_complaint.sql
--
-- Persists scraped vendor fare snapshots so the scraper can serve
-- cached results between runs and survive Redis restarts.
-- ============================================================

BEGIN;

CREATE TABLE IF NOT EXISTS vendor_price_cache (
  id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  cache_key       VARCHAR(128) NOT NULL,
  vendor          VARCHAR(80)  NOT NULL,
  from_location   VARCHAR(100) NOT NULL,
  to_location     VARCHAR(100) NOT NULL,
  travel_date     DATE         NOT NULL,
  booking_type    booking_type NOT NULL,
  min_price       NUMERIC(15,2),
  currency        CHAR(3)      NOT NULL DEFAULT 'INR',
  offers          JSONB,
  scraped_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  expires_at      TIMESTAMPTZ  NOT NULL,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),

  UNIQUE (cache_key)
);

CREATE INDEX IF NOT EXISTS idx_vendor_cache_lookup
  ON vendor_price_cache (vendor, from_location, to_location, travel_date, booking_type);

CREATE INDEX IF NOT EXISTS idx_vendor_cache_expires
  ON vendor_price_cache (expires_at);

DROP TRIGGER IF EXISTS trg_vendor_price_cache_updated_at ON vendor_price_cache;
CREATE TRIGGER trg_vendor_price_cache_updated_at
  BEFORE UPDATE ON vendor_price_cache
  FOR EACH ROW EXECUTE FUNCTION update_updated_at();

COMMIT;
