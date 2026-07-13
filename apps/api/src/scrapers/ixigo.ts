// ============================================================
// Travel OS — Vendor Comparison Engine
// ixigo.ts — Ixigo flight scraper (Playwright, async).
//
// STRATEGY: intercept Ixigo's internal flight API instead of scraping the DOM.
// Ixigo's results page (a React SPA) loads flights asynchronously from a
// Server-Sent-Events endpoint:
//
//   GET https://www.ixigo.com/flights/v2/search/stream
//       ?origin=BOM&destination=DEL&leave=YYYYMMDD&return=
//       &adults=1&children=0&infants=0&class=e
//       &airlineFareType=REGULAR&version=2.0&searchSrc=Search
//
// This endpoint requires client-generated auth headers (a raw request gets
// 401). So rather than replay it ourselves, we let the PAGE issue it — with
// its own auth headers intact — and use page.route() to fix a known SPA bug:
// on a deep-link the page sends `children=undefined&infants=undefined`, which
// the server rejects. We rewrite those to `0` in-flight, then read the SSE
// response body. Verified: the rewrite preserves auth (HTTP 200).
//
// If the API interception yields nothing (endpoint change, geo-block, etc.)
// we fall back to best-effort DOM extraction so the connector still degrades
// gracefully. Either way searchFlights() NEVER throws — it returns [].
//
// WHEN IXIGO CHANGES: the API field mapping lives in `mapApiFlight()` and the
// SSE parsing in `parseStream()`; the DOM fallback lives in `extractFlights()`.
// Those three methods are the only things to revisit.
// ============================================================

import type { BrowserContext, Page, Route, Response as PWResponse } from 'playwright';
import { logger } from '../config/logger';
import { newContext } from './browser';
import {
  BaseVendorConnector,
  FlightSearchParams,
  VendorResult,
  CabinClass,
  randomDelay,
  parsePrice,
  parseStops,
  normaliseTime,
  SCRAPER_TIMEOUT_MS,
} from './base';

// Ixigo cabin-class query param.
const IXIGO_CLASS: Record<CabinClass, string> = {
  economy: 'e',
  premium_economy: 'p',
  business: 'b',
  first: 'f',
};

const IXIGO_RESULT_URL = process.env.IXIGO_BASE_URL || 'https://www.ixigo.com/search/result/flight';
// Matches both the streaming and non-streaming variants of the search API.
const IXIGO_API_RE = /\/flights\/v2\/search/i;

export class IxigoScraper extends BaseVendorConnector {
  readonly vendor = 'ixigo';
  readonly displayName = 'Ixigo';

  // The results-page deep link that boots the SPA (which then calls the API).
  private buildResultUrl(p: FlightSearchParams): string {
    const date = p.departureDate.replace(/-/g, ''); // YYYYMMDD
    const qs = new URLSearchParams({
      from: p.origin,
      to: p.destination,
      date,
      adults: String(p.adults),
      class: IXIGO_CLASS[p.cabinClass] ?? 'e',
      source: 'Search',
    });
    return `${IXIGO_RESULT_URL}?${qs.toString()}`;
  }

  async searchFlights(params: FlightSearchParams): Promise<VendorResult[]> {
    let context: BrowserContext | null = null;
    const scrapedAt = new Date().toISOString();
    try {
      context = await newContext();
      const page = await context.newPage();

      // ── 1) Fix the SPA's deep-link param bug in-flight, keeping auth ──
      await page.route(IXIGO_API_RE, async (route: Route) => {
        const original = route.request().url();
        const fixed = original
          .replace(/children=undefined/gi, 'children=0')
          .replace(/infants=undefined/gi, 'infants=0')
          .replace(/return=undefined/gi, 'return=');
        // Only pass `url` when it actually changed (cheaper for Playwright).
        await route.continue(fixed !== original ? { url: fixed } : undefined);
      });

      // ── 2) Capture the FIRST search-API response body ──
      // waitForResponse resolves as soon as headers arrive; .text() then drains
      // the SSE stream. We race it against the per-scraper timeout budget.
      const responsePromise = page
        .waitForResponse((r: PWResponse) => IXIGO_API_RE.test(r.url()), {
          timeout: Math.max(5_000, SCRAPER_TIMEOUT_MS - 5_000),
        })
        .catch(() => null);

      const url = this.buildResultUrl(params);
      logger.info(`[ixigo] navigating ${url}`);
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25_000 });

      const apiResponse = await responsePromise;

      // ── 3) Parse the API response (preferred path) ──
      if (apiResponse) {
        const status = apiResponse.status();
        const body = await apiResponse.text().catch(() => '');
        const apiFlights = this.parseStream(body, params, scrapedAt);
        logger.info(`[ixigo] API status=${status}, parsed ${apiFlights.length} flights`);
        if (apiFlights.length > 0) return apiFlights;
        // 200 but no flights parsed → likely an error frame or geo-block; log a
        // short snippet to aid debugging, then fall through to the DOM attempt.
        if (body) logger.debug(`[ixigo] API body head: ${body.slice(0, 160)}`);
      } else {
        logger.warn('[ixigo] no search API response captured; trying DOM');
      }

      // ── 4) DOM fallback ──
      await randomDelay(1_000, 2_000);
      await this.waitForResults(page);
      const raw = await this.extractFlights(page);
      const domFlights = raw
        .map((r) => this.normaliseDom(r, params, scrapedAt))
        .filter((r): r is VendorResult => r !== null);
      logger.info(`[ixigo] DOM fallback parsed ${domFlights.length} flights`);
      return domFlights;
    } catch (err) {
      // RULE: any exception → log, return [] (never crash the orchestrator).
      logger.warn(`[ixigo] scrape failed: ${(err as Error).message}`);
      return [];
    } finally {
      if (context) await context.close().catch(() => undefined);
    }
  }

  // ── SSE / JSON stream parser ────────────────────────────────
  // The endpoint is Server-Sent Events: one or more `data:{...}` frames. Each
  // frame is a JSON object; flight itineraries live somewhere inside. We parse
  // every frame and walk it for flight-like records, so we don't depend on the
  // exact envelope shape (which Ixigo tweaks over time).
  private parseStream(body: string, p: FlightSearchParams, scrapedAt: string): VendorResult[] {
    if (!body) return [];

    // Collect candidate JSON payloads: SSE `data:` frames first, else the whole
    // body if it's plain JSON.
    const payloads: unknown[] = [];
    const dataFrames = body.match(/data:\s*(\{.*|\[.*)/g);
    if (dataFrames) {
      for (const frame of dataFrames) {
        const json = frame.replace(/^data:\s*/, '');
        try { payloads.push(JSON.parse(json)); } catch { /* partial frame — skip */ }
      }
    } else {
      try { payloads.push(JSON.parse(body)); } catch { /* not JSON */ }
    }

    // Walk every payload for objects that look like a flight/fare and map them.
    const flights: VendorResult[] = [];
    const seen = new Set<string>();
    for (const payload of payloads) {
      for (const node of this.findFlightNodes(payload)) {
        const mapped = this.mapApiFlight(node, p, scrapedAt);
        if (!mapped) continue;
        const key = `${mapped.airline}|${mapped.departureTime}|${mapped.totalPrice}|${mapped.flightNumber}`;
        if (seen.has(key)) continue;
        seen.add(key);
        flights.push(mapped);
      }
    }
    return flights;
  }

  // Recursively find objects that carry both a price and airline/time signal.
  private findFlightNodes(root: unknown): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    const visit = (node: unknown, depth: number): void => {
      if (!node || depth > 8) return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item, depth + 1);
        return;
      }
      if (typeof node === 'object') {
        const obj = node as Record<string, unknown>;
        if (this.looksLikeFlight(obj)) out.push(obj);
        for (const v of Object.values(obj)) visit(v, depth + 1);
      }
    };
    visit(root, 0);
    return out;
  }

  private looksLikeFlight(o: Record<string, unknown>): boolean {
    const keys = Object.keys(o).map((k) => k.toLowerCase());
    const hasPrice = keys.some((k) => /(fare|price|amount|total)/.test(k));
    const hasAir = keys.some((k) => /(airline|carrier|flightnum|flightno|flightcode)/.test(k));
    const hasTime = keys.some((k) => /(dep|arr|departure|arrival)/.test(k));
    return hasPrice && (hasAir || hasTime);
  }

  // Map one API flight object → VendorResult. Field names vary, so we probe a
  // list of likely keys for each field. THIS is the method to tune against a
  // real 200 data sample from an India-based run.
  private mapApiFlight(o: Record<string, unknown>, p: FlightSearchParams, scrapedAt: string): VendorResult | null {
    const num = (v: unknown): number => {
      if (typeof v === 'number') return v;
      if (typeof v === 'string') return parsePrice(v);
      return NaN;
    };
    const firstKey = (patterns: RegExp[]): unknown => {
      for (const [k, v] of Object.entries(o)) {
        if (patterns.some((re) => re.test(k))) return v;
      }
      return undefined;
    };

    const total =
      num(firstKey([/^total/i, /totalfare/i, /totalprice/i, /totalamount/i])) ||
      num(firstKey([/^fare$/i, /^price$/i, /^amount$/i]));
    if (!Number.isFinite(total) || total <= 0) return null;

    const base = num(firstKey([/^base/i, /basefare/i])) || total;
    const taxes = num(firstKey([/tax/i])) || Math.max(0, total - base);
    const airline = String(firstKey([/airlinename/i, /^airline$/i, /carriername/i, /carrier/i]) ?? '').trim() || 'Unknown';
    const flightNumber = String(firstKey([/flightnumber/i, /flightno/i, /flightcode/i]) ?? '').trim() || 'N/A';
    const dep = normaliseTime(String(firstKey([/departuretime/i, /^dep/i, /deptime/i]) ?? ''));
    const arr = normaliseTime(String(firstKey([/arrivaltime/i, /^arr/i, /arrtime/i]) ?? ''));
    const duration = String(firstKey([/duration/i, /^time$/i]) ?? '').trim();
    const stopsRaw = firstKey([/stops/i, /stopcount/i, /nonstop/i]);
    const stops = typeof stopsRaw === 'number' ? stopsRaw : parseStops(String(stopsRaw ?? ''));
    const refundRaw = firstKey([/refundable/i]);
    const refundable = typeof refundRaw === 'boolean' ? refundRaw : /^(true|yes|refundable)$/i.test(String(refundRaw ?? ''));

    return {
      vendor: this.vendor,
      flightNumber,
      airline,
      origin: p.origin,
      destination: p.destination,
      departureTime: dep,
      arrivalTime: arr,
      duration,
      stops: Number.isFinite(stops) ? stops : 0,
      price: base,
      taxes,
      totalPrice: total,
      currency: 'INR',
      refundable,
      cabinClass: p.cabinClass,
      sourceType: 'scrape',
      scrapedAt,
    };
  }

  // ── DOM fallback (unchanged best-effort extraction) ─────────
  private async waitForResults(page: Page): Promise<void> {
    const selectors = ['[class*="FlightCard"]', '[data-testid*="flight"]', '[class*="flight-listing"]', '[class*="ResultCard"]'];
    try {
      await page.waitForFunction(
        (sels) => {
          for (const s of sels) if (document.querySelectorAll(s).length >= 3) return true;
          return /₹\s?\d/.test(document.body.innerText);
        },
        selectors,
        { timeout: 12_000 }
      );
    } catch {
      logger.debug('[ixigo] result-wait timed out; extracting best-effort');
    }
  }

  private async extractFlights(page: Page): Promise<RawFlight[]> {
    return page.evaluate(() => {
      const cardSelectors = ['[class*="FlightCard"]', '[data-testid*="flight"]', '[class*="flight-listing"] > *', '[class*="ResultCard"]'];
      let cards: Element[] = [];
      for (const sel of cardSelectors) {
        const found = Array.from(document.querySelectorAll(sel));
        if (found.length > cards.length) cards = found;
      }
      const pick = (el: Element, res: string[]): string => {
        for (const r of res) {
          const txt = el.querySelector(r)?.textContent?.trim();
          if (txt) return txt;
        }
        return '';
      };
      const out: RawFlight[] = [];
      for (const card of cards) {
        const text = (card as HTMLElement).innerText || '';
        if (!/₹\s?\d/.test(text)) continue;
        const logo = card.querySelector('img[alt]') as HTMLImageElement | null;
        const airline = (logo?.alt || '').trim() || pick(card, ['[class*="airline"]', '[class*="Airline"]', '[class*="carrier"]']);
        const times = text.match(/\b\d{1,2}:\d{2}\b/g) || [];
        const price = pick(card, ['[class*="price"]', '[class*="Price"]', '[class*="fare"]']) || (text.match(/₹\s?[\d,]+/) || [''])[0];
        out.push({
          airline,
          flightNumber: pick(card, ['[class*="flightNumber"]', '[class*="flight-number"]', '[class*="code"]']),
          departureTime: times[0] || '',
          arrivalTime: times[1] || '',
          duration: (text.match(/\d+\s*h\s*\d*\s*m?/i) || [''])[0],
          stopsText: (text.match(/non[-\s]?stop|\d+\s*stop/i) || [''])[0],
          priceText: price,
          refundableText: (text.match(/non[-\s]?refundable|refundable/i) || [''])[0],
        });
      }
      return out;
    });
  }

  private normaliseDom(r: RawFlight, p: FlightSearchParams, scrapedAt: string): VendorResult | null {
    const total = parsePrice(r.priceText);
    if (!total) return null;
    const refundable = /(?<!non[-\s]?)refundable/i.test(r.refundableText || '');
    return {
      vendor: this.vendor,
      flightNumber: (r.flightNumber || '').trim() || 'N/A',
      airline: (r.airline || '').trim() || 'Unknown',
      origin: p.origin,
      destination: p.destination,
      departureTime: normaliseTime(r.departureTime),
      arrivalTime: normaliseTime(r.arrivalTime),
      duration: (r.duration || '').replace(/\s+/g, ' ').trim(),
      stops: parseStops(r.stopsText),
      price: total,
      taxes: 0,
      totalPrice: total,
      currency: 'INR',
      refundable,
      cabinClass: p.cabinClass,
      sourceType: 'scrape',
      scrapedAt,
    };
  }
}

interface RawFlight {
  airline: string;
  flightNumber: string;
  departureTime: string;
  arrivalTime: string;
  duration: string;
  stopsText: string;
  priceText: string;
  refundableText: string;
}
