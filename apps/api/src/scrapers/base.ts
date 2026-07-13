// ============================================================
// Travel OS — Vendor Comparison Engine
// base.ts — the abstraction layer that NEVER changes.
//
// Every price source (scraper today, real API tomorrow) implements
// the same BaseVendorConnector.searchFlights(params) contract and
// returns the same VendorResult[] shape. The orchestrator, cache,
// controller and frontend only ever see VendorResult — so swapping a
// scraper for a paid API later is a drop-in with zero downstream change.
// ============================================================

// ─── Normalised result — the ONE shape everything speaks ──────
// A scraper and a future MMT/Amadeus API connector both return this.
export interface VendorResult {
  vendor: string;          // "ixigo" | "easemytrip" | (future) "mmt"
  flightNumber: string;
  airline: string;
  origin: string;          // IATA code, e.g. "BOM"
  destination: string;     // IATA code, e.g. "DEL"
  departureTime: string;   // "HH:MM" (24h) as shown by the source
  arrivalTime: string;     // "HH:MM"
  duration: string;        // "2h 15m"
  stops: number;           // 0 = non-stop
  price: number;           // base fare, INR
  taxes: number;           // taxes & fees, INR (0 if source lumps it into total)
  totalPrice: number;      // price + taxes, INR — the comparable figure
  currency: string;        // always "INR" for this phase
  refundable: boolean;
  cabinClass: string;      // "economy" | "premium_economy" | "business" | "first"
  sourceType: 'scrape' | 'api'; // provenance — "scrape" for the Playwright connectors
  scrapedAt: string;       // ISO-8601 timestamp of when this row was captured
}

// ─── Search parameters — the ONE input shape ─────────────────
export interface FlightSearchParams {
  origin: string;          // IATA code, e.g. "BOM"
  destination: string;     // IATA code, e.g. "DEL"
  departureDate: string;   // ISO date "YYYY-MM-DD"
  cabinClass: CabinClass;
  adults: number;
}

export type CabinClass = 'economy' | 'premium_economy' | 'business' | 'first';

// ─── City → IATA code map ─────────────────────────────────────
// Callers may pass either a city name ("Mumbai") or an IATA code ("BOM").
// resolveCityCode() normalises both to the code the scrapers need.
export const CITY_CODES: Record<string, string> = {
  Mumbai: 'BOM',
  Delhi: 'DEL',
  Bangalore: 'BLR',
  Hyderabad: 'HYD',
  Chennai: 'MAA',
  Kolkata: 'CCU',
  Pune: 'PNQ',
  Ahmedabad: 'AMD',
  Jaipur: 'JAI',
  Goa: 'GOI',
  Kochi: 'COK',
  Lucknow: 'LKO',
};

// Reverse lookup so we can accept a code directly and validate it.
const KNOWN_CODES = new Set(Object.values(CITY_CODES));

/**
 * Accepts a city name ("Mumbai") or an IATA code ("BOM"/"bom") and returns
 * the uppercase IATA code. Throws if it can't resolve — callers surface a
 * clean 400 rather than launching a browser for a garbage query.
 */
export function resolveCityCode(input: string): string {
  if (!input) throw new Error('City/airport is required');
  const trimmed = input.trim();

  // Exact city-name match (case-insensitive on the key).
  const nameHit = Object.keys(CITY_CODES).find(
    (city) => city.toLowerCase() === trimmed.toLowerCase()
  );
  if (nameHit) return CITY_CODES[nameHit];

  // Already a 3-letter code we recognise.
  const upper = trimmed.toUpperCase();
  if (KNOWN_CODES.has(upper)) return upper;

  // Unknown 3-letter code — accept it (scrapers can still try) but keep it uppercase.
  if (/^[A-Z]{3}$/.test(upper)) return upper;

  throw new Error(`Unsupported city or airport code: "${input}"`);
}

// ─── Cabin-class normalisation ────────────────────────────────
export function normaliseCabinClass(input: string | undefined): CabinClass {
  switch ((input || '').toLowerCase().replace(/[\s-]/g, '_')) {
    case 'business':
      return 'business';
    case 'first':
      return 'first';
    case 'premium_economy':
    case 'premiumeconomy':
      return 'premium_economy';
    case 'economy':
    case '':
    default:
      return 'economy';
  }
}

// ─── Abstract connector — the contract every source implements ─
// Scrapers extend this; a future API connector extends this too. Nothing
// downstream cares which subclass produced the VendorResult[].
export abstract class BaseVendorConnector {
  /** Machine name of the source, e.g. "ixigo". Used in logs + VendorResult.vendor. */
  abstract readonly vendor: string;

  /** Human label for UIs / logs, e.g. "Ixigo". */
  abstract readonly displayName: string;

  /**
   * Fetch and normalise flights for the given search.
   * MUST NOT throw — implementations catch everything internally and
   * return [] on failure so one dead source never breaks the others.
   * The orchestrator additionally wraps each call in a hard timeout.
   */
  abstract searchFlights(params: FlightSearchParams): Promise<VendorResult[]>;
}

// ─── Config helpers (everything env-driven, no hardcoded magic) ─
/** Read an integer env var with a fallback. */
export function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

/** Per-scraper hard timeout (ms). This is a CAP — a scraper resolves as soon
 *  as it finishes, so a higher value only gives slow flows (e.g. EaseMyTrip's
 *  multi-step homepage form) more room; it never slows a fast source down.
 *  Default 60s to accommodate the EaseMyTrip form-fill flow. */
export const SCRAPER_TIMEOUT_MS = envInt('SCRAPER_TIMEOUT_MS', 60_000);

/** Cache freshness window (minutes). Default 60. */
export const CACHE_TTL_MINUTES = envInt('VENDOR_CACHE_TTL_MINUTES', 60);

/** Age (minutes) past which a cache HIT still returns but triggers a background refresh. */
export const CACHE_STALE_AFTER_MINUTES = envInt('VENDOR_CACHE_STALE_MINUTES', 45);

/** Realistic desktop Chrome-on-Windows UA. Overridable via env. */
export const DEFAULT_USER_AGENT =
  process.env.SCRAPER_USER_AGENT ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

/** Run browsers headless unless SCRAPER_HEADLESS=false (handy for local debugging). */
export const SCRAPER_HEADLESS = process.env.SCRAPER_HEADLESS !== 'false';

// ─── Small shared utilities used by the scrapers ──────────────
/** Sleep for a random interval in [minMs, maxMs] — mimics human pacing. */
export function randomDelay(minMs = 1_000, maxMs = 3_000): Promise<void> {
  const span = Math.max(0, maxMs - minMs);
  const ms = minMs + Math.floor(Math.random() * (span + 1));
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Pull the first integer out of a "1 stop" / "Non stop" style string. */
export function parseStops(text: string): number {
  const t = (text || '').toLowerCase();
  if (t.includes('non') && t.includes('stop')) return 0;
  const m = t.match(/(\d+)\s*stop/);
  return m ? Number.parseInt(m[1], 10) : 0;
}

/** Strip ₹, commas, "Rs." etc. from a price string → number (NaN-safe → 0). */
export function parsePrice(text: string): number {
  if (!text) return 0;
  const digits = text.replace(/[^\d.]/g, '');
  const n = Number.parseFloat(digits);
  return Number.isFinite(n) ? n : 0;
}

/** Normalise a scraped time token to "HH:MM" (best effort). */
export function normaliseTime(text: string): string {
  if (!text) return '';
  const m = text.match(/(\d{1,2}):(\d{2})/);
  return m ? `${m[1].padStart(2, '0')}:${m[2]}` : text.trim();
}
