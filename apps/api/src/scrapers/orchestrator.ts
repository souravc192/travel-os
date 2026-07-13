// ============================================================
// Travel OS — Vendor Comparison Engine
// orchestrator.ts — the SINGLE interface the rest of the app talks to.
//
// This is the "VendorOrchestrator" box in the architecture diagram. It:
//   1. Registers every BaseVendorConnector (scrapers today, APIs later).
//   2. Serves from the Postgres cache on a HIT (with background refresh
//      when the entry is stale).
//   3. On a MISS, runs ALL connectors in PARALLEL, each behind a hard
//      timeout, merges their VendorResult[], writes the cache, and returns.
//   4. Picks `cheapest` and `recommended` (best policy-compliant score).
//
// To add a real API later: implement BaseVendorConnector, push it into
// CONNECTORS below. Nothing else in the codebase changes. That is the
// whole point of the abstraction.
// ============================================================

import { logger } from '../config/logger';
import {
  BaseVendorConnector,
  FlightSearchParams,
  VendorResult,
  SCRAPER_TIMEOUT_MS,
} from './base';
import { IxigoScraper } from './ixigo';
import { EaseMyTripScraper } from './easemytrip';
import { buildCacheKey, readCache, writeCache } from './cache';

// ─── Registered price sources ─────────────────────────────────
// Order is irrelevant — they all run in parallel. Add MMTApiConnector here later.
const CONNECTORS: BaseVendorConnector[] = [
  new IxigoScraper(),
  new EaseMyTripScraper(),
];

// ─── Result of an orchestrated search ─────────────────────────
export interface SearchOutcome {
  cached: boolean;
  options: VendorResult[];
  cheapest: VendorResult | null;
  recommended: VendorResult | null;
  vendors: string[];        // which sources contributed
  policyMax: number;
  fetchedAt: string;        // ISO
  error?: 'no_results';     // set only when both sources returned nothing
  message?: string;
}

// ─── Timeout wrapper ──────────────────────────────────────────
// Each connector is already defensive, but we still cap wall-clock so a
// hung page can't stall the whole request. On timeout → [] (that source
// simply doesn't contribute).
function withTimeout(
  connector: BaseVendorConnector,
  params: FlightSearchParams,
  ms: number
): Promise<VendorResult[]> {
  return new Promise<VendorResult[]>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      logger.warn(`[orchestrator] ${connector.vendor} timed out after ${ms}ms`);
      resolve([]);
    }, ms);

    connector
      .searchFlights(params)
      .then((r) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(r);
      })
      .catch((err) => {
        // Should never happen (connectors swallow their own errors) but guard anyway.
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        logger.warn(`[orchestrator] ${connector.vendor} threw: ${(err as Error).message}`);
        resolve([]);
      });
  });
}

// ─── Live scrape of every source, in parallel ────────────────
async function scrapeAll(params: FlightSearchParams): Promise<VendorResult[]> {
  // asyncio.gather() equivalent — Promise.all over per-source timeouts.
  // Each element already resolves to [] on failure, so this never rejects.
  const perSource = await Promise.all(
    CONNECTORS.map((c) => withTimeout(c, params, SCRAPER_TIMEOUT_MS))
  );
  return perSource.flat();
}

// ─── Scoring: cheapest + recommended ──────────────────────────
function pickCheapest(options: VendorResult[]): VendorResult | null {
  if (options.length === 0) return null;
  return options.reduce((min, o) => (o.totalPrice < min.totalPrice ? o : min));
}

/**
 * Recommended = best SCORE among policy-compliant options
 * (totalPrice <= policyMax). Lower score is better:
 *   score = totalPrice
 *         + stops * stopPenalty        (fewer connections preferred)
 *         − (refundable ? refundBonus : 0)
 * If nothing is policy-compliant, fall back to the cheapest overall so the
 * UI always has something to highlight.
 */
function pickRecommended(options: VendorResult[], policyMax: number): VendorResult | null {
  if (options.length === 0) return null;

  const STOP_PENALTY = Number(process.env.VENDOR_SCORE_STOP_PENALTY ?? 1500);
  const REFUND_BONUS = Number(process.env.VENDOR_SCORE_REFUND_BONUS ?? 500);

  const compliant = options.filter((o) => o.totalPrice <= policyMax);
  const pool = compliant.length > 0 ? compliant : options;

  const score = (o: VendorResult): number =>
    o.totalPrice + o.stops * STOP_PENALTY - (o.refundable ? REFUND_BONUS : 0);

  return pool.reduce((best, o) => (score(o) < score(best) ? o : best));
}

// ─── The one public method: search() ─────────────────────────
export class VendorOrchestrator {
  /**
   * @param params      normalised search params (codes already resolved)
   * @param policyMax   INR ceiling for policy compliance (recommended pick)
   */
  async search(params: FlightSearchParams, policyMax: number): Promise<SearchOutcome> {
    const cacheKey = buildCacheKey(params);

    // 1) Cache HIT → return immediately; refresh in background if stale.
    const hit = await readCache(cacheKey);
    if (hit) {
      logger.info(`[orchestrator] cache HIT ${cacheKey} (stale=${hit.isStale})`);
      if (hit.isStale) {
        // Fire-and-forget refresh — do NOT await; user gets the cached data now.
        this.refreshInBackground(cacheKey, params);
      }
      return this.assemble(hit.options, hit.vendors, policyMax, true, hit.fetchedAt);
    }

    // 2) Cache MISS → scrape everything in parallel, store, return.
    logger.info(`[orchestrator] cache MISS ${cacheKey} — scraping`);
    const options = await scrapeAll(params);

    if (options.length === 0) {
      // Both sources dry. Don't cache an empty result (so we retry next time).
      return {
        cached: false,
        options: [],
        cheapest: null,
        recommended: null,
        vendors: [],
        policyMax,
        fetchedAt: new Date().toISOString(),
        error: 'no_results',
        message: 'No flights found. Try different dates or nearby airports.',
      };
    }

    await writeCache(cacheKey, params, options);
    const vendors = Array.from(new Set(options.map((o) => o.vendor)));
    return this.assemble(options, vendors, policyMax, false, new Date().toISOString());
  }

  // Build the final outcome (sorted cheapest-first for the UI).
  private assemble(
    options: VendorResult[],
    vendors: string[],
    policyMax: number,
    cached: boolean,
    fetchedAt: string
  ): SearchOutcome {
    const sorted = [...options].sort((a, b) => a.totalPrice - b.totalPrice);
    return {
      cached,
      options: sorted,
      cheapest: pickCheapest(sorted),
      recommended: pickRecommended(sorted, policyMax),
      vendors,
      policyMax,
      fetchedAt,
    };
  }

  // Stale-while-revalidate: re-scrape and overwrite the cache without
  // blocking the caller. Errors are logged, never surfaced.
  private refreshInBackground(cacheKey: string, params: FlightSearchParams): void {
    void (async () => {
      try {
        const fresh = await scrapeAll(params);
        if (fresh.length > 0) {
          await writeCache(cacheKey, params, fresh);
          logger.info(`[orchestrator] background refresh done ${cacheKey} (${fresh.length} options)`);
        }
      } catch (err) {
        logger.warn(`[orchestrator] background refresh failed ${cacheKey}: ${(err as Error).message}`);
      }
    })();
  }
}

// Singleton — one orchestrator for the whole app.
export const vendorOrchestrator = new VendorOrchestrator();
