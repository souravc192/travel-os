// ============================================================
// Travel OS — Vendor Comparison Engine
// vendors.controller.ts — HTTP layer for flight price search.
//
// This is the ONLY place the web tier meets the scraping engine, and it
// touches nothing but the VendorOrchestrator. Swapping scrapers for a paid
// API later leaves this file untouched.
// ============================================================

import { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'crypto';
import db from '../config/db';
import { logger } from '../config/logger';
import {
  vendorOrchestrator,
  resolveCityCode,
  normaliseCabinClass,
  envInt,
  FlightSearchParams,
} from '../scrapers';

function bad(res: Response, code: string, message: string, status = 400): void {
  res.status(status).json({ success: false, error: { code, message } });
}

// Org-wide default flight policy ceiling (INR). Env-driven, no hardcoded magic.
// A future policy-engine hook can override this per trip / grade.
const DEFAULT_POLICY_MAX = envInt('FLIGHT_POLICY_MAX_INR', 8000);

/**
 * Resolve the policy ceiling for this search. If a trip_id is supplied we
 * look the request up (best-effort) so the number is at least tied to a real
 * trip; today it still returns the org default, but the seam is here for the
 * policy engine to plug into without changing the endpoint contract.
 */
async function resolvePolicyMax(tripId: string | undefined): Promise<number> {
  if (!tripId) return DEFAULT_POLICY_MAX;
  try {
    const { rows } = await db.query(
      `SELECT id FROM travel_requests WHERE request_code = $1 OR id::text = $1 LIMIT 1`,
      [tripId]
    );
    if (rows.length === 0) {
      logger.debug(`[vendors] trip ${tripId} not found; using default policy max`);
    }
    // TODO(policy-engine): derive per-grade / per-route ceiling from the trip.
    return DEFAULT_POLICY_MAX;
  } catch {
    return DEFAULT_POLICY_MAX;
  }
}

// ─── POST /api/v1/search/flights ──────────────────────────────
// Body: { origin, destination, departure_date, cabin_class, adults, trip_id? }
// Accepts snake_case (per spec) OR camelCase keys for convenience.
export async function searchFlights(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const b = req.body ?? {};
    const originRaw = b.origin;
    const destinationRaw = b.destination;
    const dateRaw = b.departure_date ?? b.departureDate;
    const cabinRaw = b.cabin_class ?? b.cabinClass;
    const adultsRaw = b.adults ?? 1;
    const tripId = b.trip_id ?? b.tripId;

    // ── Validate ──────────────────────────────────────────────
    if (!originRaw || !destinationRaw) {
      return bad(res, 'MISSING_FIELDS', 'origin and destination are required.');
    }
    if (!dateRaw || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateRaw))) {
      return bad(res, 'BAD_DATE', 'departure_date must be an ISO date (YYYY-MM-DD).');
    }

    let origin: string;
    let destination: string;
    try {
      origin = resolveCityCode(String(originRaw));
      destination = resolveCityCode(String(destinationRaw));
    } catch (e) {
      return bad(res, 'BAD_ROUTE', (e as Error).message);
    }
    if (origin === destination) {
      return bad(res, 'SAME_CITY', 'Origin and destination must differ.');
    }

    const adults = Math.min(9, Math.max(1, Number.parseInt(String(adultsRaw), 10) || 1));

    const params: FlightSearchParams = {
      origin,
      destination,
      departureDate: String(dateRaw),
      cabinClass: normaliseCabinClass(cabinRaw),
      adults,
    };

    const policyMax = await resolvePolicyMax(tripId ? String(tripId) : undefined);

    logger.info(
      `[vendors] search ${params.origin}->${params.destination} ${params.departureDate} ` +
        `${params.cabinClass} x${params.adults} (policyMax=${policyMax})`
    );

    // ── Delegate everything to the single orchestrator ─────────
    const outcome = await vendorOrchestrator.search(params, policyMax);

    // Both sources dry → clean, frontend-safe error (no raw scraper detail).
    if (outcome.error === 'no_results') {
      res.status(404).json({
        success: false,
        error: { code: 'NO_RESULTS', message: outcome.message },
        data: {
          search_id: randomUUID(),
          cached: false,
          options: [],
          policy_max: policyMax,
          fetched_at: outcome.fetchedAt,
        },
      });
      return;
    }

    // ── Response contract (snake_case per spec) ────────────────
    res.json({
      success: true,
      data: {
        search_id: randomUUID(),
        cached: outcome.cached,
        options: outcome.options,
        cheapest: outcome.cheapest,
        recommended: outcome.recommended,
        vendors: outcome.vendors,
        policy_max: outcome.policyMax,
        fetched_at: outcome.fetchedAt,
      },
    });
  } catch (err) {
    // Never leak raw scraper/browser errors to the client.
    logger.error(`[vendors] unexpected search error: ${(err as Error).message}`);
    next(err);
  }
}

// ─── GET /api/v1/search/test  (DEVELOPMENT ONLY) ──────────────
// Convenience harness for manual scraper testing — NO auth, NO trip_id.
// Calls vendorOrchestrator.search() directly and returns the raw outcome.
// Registered only when APP_ENV=development (see vendors.routes.ts); this
// handler also hard-guards so it can never run in another environment.
// Example: GET /api/v1/search/test?origin=BOM&destination=DEL&date=2024-08-15
export async function searchFlightsTest(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    if (process.env.APP_ENV !== 'development') {
      return bad(res, 'NOT_FOUND', 'Not found.', 404);
    }

    const q = req.query;
    const originRaw = String(q.origin ?? '');
    const destinationRaw = String(q.destination ?? '');
    const dateRaw = String(q.date ?? q.departure_date ?? '');

    if (!originRaw || !destinationRaw) {
      return bad(res, 'MISSING_FIELDS', 'origin and destination query params are required.');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateRaw)) {
      return bad(res, 'BAD_DATE', 'date must be an ISO date (YYYY-MM-DD).');
    }

    let origin: string;
    let destination: string;
    try {
      origin = resolveCityCode(originRaw);
      destination = resolveCityCode(destinationRaw);
    } catch (e) {
      return bad(res, 'BAD_ROUTE', (e as Error).message);
    }

    const params: FlightSearchParams = {
      origin,
      destination,
      departureDate: dateRaw,
      cabinClass: normaliseCabinClass(q.cabin_class as string | undefined),
      adults: Math.min(9, Math.max(1, Number.parseInt(String(q.adults ?? '1'), 10) || 1)),
    };

    logger.info(`[vendors:test] ${params.origin}->${params.destination} ${params.departureDate}`);
    const outcome = await vendorOrchestrator.search(params, DEFAULT_POLICY_MAX);

    // Raw, unwrapped outcome — this is a debugging endpoint.
    res.json({ params, ...outcome });
  } catch (err) {
    logger.error(`[vendors:test] error: ${(err as Error).message}`);
    next(err);
  }
}
