// ============================================================
// Travel OS — Vendor Comparison Engine
// cache.ts — durable price cache backed by Postgres (vendor_price_cache).
//
// Contract (per spec):
//   • Cache key   = SHA256(origin + destination + date + cabin_class)
//   • TTL         = 60 min (env VENDOR_CACHE_TTL_MINUTES)
//   • Cache HIT   → return immediately; if the row is older than
//                   VENDOR_CACHE_STALE_MINUTES (default 45) it is still
//                   returned, but the caller is told to refresh in the
//                   background (isStale=true).
//   • Cache MISS / expired → caller scrapes, then writes back here.
//
// The store is deliberately dumb: it knows nothing about scrapers or APIs,
// only VendorResult[]. That keeps the "swap the source later" guarantee.
// ============================================================

import crypto from 'crypto';
import db from '../config/db';
import { logger } from '../config/logger';
import {
  VendorResult,
  FlightSearchParams,
  CACHE_TTL_MINUTES,
  CACHE_STALE_AFTER_MINUTES,
} from './base';

// ─── Cache key ────────────────────────────────────────────────
/** SHA256(origin|destination|date|cabinClass) → 64-char lowercase hex. */
export function buildCacheKey(params: FlightSearchParams): string {
  const raw = [
    params.origin.toUpperCase(),
    params.destination.toUpperCase(),
    params.departureDate,
    params.cabinClass.toLowerCase(),
  ].join('|');
  return crypto.createHash('sha256').update(raw).digest('hex');
}

// ─── Read model returned to the orchestrator ─────────────────
export interface CacheEntry {
  options: VendorResult[];
  vendors: string[];
  fetchedAt: string;   // ISO
  expiresAt: string;   // ISO
  isStale: boolean;    // true → serve now, refresh in background
}

interface CacheRow {
  options: VendorResult[];
  vendors: string[] | null;
  fetched_at: Date;
  expires_at: Date;
}

// ─── READ ─────────────────────────────────────────────────────
/**
 * Returns the cached entry if one exists AND has not expired.
 * Expired rows are ignored (treated as a MISS) so the caller re-scrapes.
 * A non-expired row older than the stale threshold is returned with
 * isStale=true so the caller can kick off a background refresh.
 */
export async function readCache(cacheKey: string): Promise<CacheEntry | null> {
  try {
    const { rows } = await db.query<CacheRow>(
      `SELECT options, vendors, fetched_at, expires_at
         FROM vendor_price_cache
        WHERE cache_key = $1
          AND expires_at > NOW()
        LIMIT 1`,
      [cacheKey]
    );
    const row = rows[0];
    if (!row) return null;

    const fetchedMs = new Date(row.fetched_at).getTime();
    const ageMinutes = (Date.now() - fetchedMs) / 60_000;

    return {
      // pg returns JSONB already parsed into JS objects.
      options: Array.isArray(row.options) ? row.options : [],
      vendors: row.vendors ?? [],
      fetchedAt: new Date(row.fetched_at).toISOString(),
      expiresAt: new Date(row.expires_at).toISOString(),
      isStale: ageMinutes >= CACHE_STALE_AFTER_MINUTES,
    };
  } catch (err) {
    // A cache failure must never break the search — degrade to a MISS.
    logger.warn(`vendor cache read failed for ${cacheKey}: ${(err as Error).message}`);
    return null;
  }
}

// ─── WRITE ────────────────────────────────────────────────────
/**
 * Upsert a fresh result set. expires_at = NOW() + TTL. Safe to call from a
 * background refresh — the UNIQUE(cache_key) constraint makes it idempotent.
 */
export async function writeCache(
  cacheKey: string,
  params: FlightSearchParams,
  options: VendorResult[]
): Promise<void> {
  try {
    const vendors = Array.from(new Set(options.map((o) => o.vendor)));
    const ttlInterval = `${CACHE_TTL_MINUTES} minutes`;

    await db.query(
      `INSERT INTO vendor_price_cache
         (cache_key, origin, destination, departure_date, cabin_class,
          options, option_count, vendors, fetched_at, expires_at, updated_at)
       VALUES
         ($1, $2, $3, $4, $5,
          $6::jsonb, $7, $8, NOW(), NOW() + $9::interval, NOW())
       ON CONFLICT (cache_key) DO UPDATE SET
          options      = EXCLUDED.options,
          option_count = EXCLUDED.option_count,
          vendors      = EXCLUDED.vendors,
          fetched_at   = NOW(),
          expires_at   = NOW() + $9::interval,
          updated_at   = NOW()`,
      [
        cacheKey,
        params.origin.toUpperCase(),
        params.destination.toUpperCase(),
        params.departureDate,
        params.cabinClass.toLowerCase(),
        JSON.stringify(options),
        options.length,
        vendors,
        ttlInterval,
      ]
    );
    logger.debug(`vendor cache write ${cacheKey} — ${options.length} options`);
  } catch (err) {
    // Never fail the request because the write failed; just log it.
    logger.warn(`vendor cache write failed for ${cacheKey}: ${(err as Error).message}`);
  }
}
