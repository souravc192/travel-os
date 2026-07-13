// ============================================================
// Travel OS — Vendor Comparison Engine
// easemytrip.ts — EaseMyTrip flight scraper (Playwright, async).
//
// STRATEGY: EaseMyTrip's direct results deep-link does NOT run a real search
// (it renders an "Oops! No flights found" empty state), so we drive the
// homepage search form the way a user would, then read the results page:
//
//   1. Load https://www.easemytrip.com/
//   2. Set trip type = One Way, fill From / To via the autocomplete inputs
//      (#FromSector_show / #Editbox13_show), pick the matching suggestion.
//   3. Pick the departure date in the calendar (#ddate / #dvcalendar).
//   4. Click Search (#divSearchFlight) → navigates to the FlightList results.
//   5. On the results page: intercept the flight results API if one appears,
//      otherwise extract from the DOM. Never throw → return [].
//
// Selectors below (real ids captured from the live homepage) are the only
// things to revisit when EaseMyTrip redesigns. The calendar interaction and
// the results extraction are the most redesign-sensitive spots.
// ============================================================

import type { BrowserContext, Page, Response as PWResponse } from 'playwright';
import { logger } from '../config/logger';
import { newContext } from './browser';
import {
  BaseVendorConnector,
  FlightSearchParams,
  VendorResult,
  CITY_CODES,
  randomDelay,
  parsePrice,
  parseStops,
  normaliseTime,
  SCRAPER_TIMEOUT_MS,
} from './base';

const EMT_HOME = process.env.EASEMYTRIP_HOME_URL || 'https://www.easemytrip.com/';
// A flight results API call, if EaseMyTrip exposes one during results load.
const EMT_API_RE = /(flightlist|searchbind|airsearch|results?|getflights?)/i;

// Reverse of CITY_CODES so we can type a friendly name into the autocomplete.
const CODE_TO_CITY: Record<string, string> = Object.fromEntries(
  Object.entries(CITY_CODES).map(([city, code]) => [code, city])
);

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

export class EaseMyTripScraper extends BaseVendorConnector {
  readonly vendor = 'easemytrip';
  readonly displayName = 'EaseMyTrip';

  async searchFlights(params: FlightSearchParams): Promise<VendorResult[]> {
    let context: BrowserContext | null = null;
    const scrapedAt = new Date().toISOString();
    try {
      context = await newContext();
      const page = await context.newPage();

      // Capture a results API response if one fires (preferred over DOM).
      let apiBody = '';
      page.on('response', async (r: PWResponse) => {
        try {
          if (apiBody) return;
          const ct = r.headers()['content-type'] || '';
          if (!/json/i.test(ct)) return;
          if (!EMT_API_RE.test(r.url())) return;
          const t = await r.text();
          if (/airline|fare|flight|segment|deptime/i.test(t)) apiBody = t;
        } catch { /* ignore */ }
      });

      logger.info(`[easemytrip] opening ${EMT_HOME}`);
      await page.goto(EMT_HOME, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await randomDelay(1_500, 3_000);

      await this.fillSearchForm(page, params);

      // Submitting usually navigates to the FlightList results page.
      await Promise.race([
        page.waitForURL(/FlightList|flightlist|results/i, { timeout: 20_000 }).catch(() => null),
        page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => null),
      ]);
      await randomDelay(2_000, 3_000);
      await this.waitForResults(page);

      // ── Preferred: parse the results API JSON ──
      if (apiBody) {
        const apiFlights = this.parseApi(apiBody, params, scrapedAt);
        logger.info(`[easemytrip] API parsed ${apiFlights.length} flights`);
        if (apiFlights.length > 0) return apiFlights;
      }

      // ── Fallback: DOM extraction ──
      const raw = await this.extractFlights(page);
      const flights = raw
        .map((r) => this.normaliseDom(r, params, scrapedAt))
        .filter((r): r is VendorResult => r !== null);
      logger.info(`[easemytrip] DOM parsed ${flights.length} flights`);
      return flights;
    } catch (err) {
      logger.warn(`[easemytrip] scrape failed: ${(err as Error).message}`);
      return [];
    } finally {
      if (context) await context.close().catch(() => undefined);
    }
  }

  // ── Fill the homepage search widget ─────────────────────────
  private async fillSearchForm(page: Page, p: FlightSearchParams): Promise<void> {
    // 1) One-way trip (radio value "One"). Best-effort; it's the default anyway.
    await page.locator('#Trip[value="One"], input[name="Trip"][value="One"]').first()
      .check({ timeout: 3_000 }).catch(() => undefined);

    // 2) From / To autocomplete. Type the IATA code (matches "BOM-Mumbai…"),
    //    then accept the first suggestion.
    await this.fillCity(page, '#FromSector_show', p.origin);
    await this.fillCity(page, '#Editbox13_show', p.destination);

    // 3) Departure date.
    await this.pickDate(page, p.departureDate);

    // 4) Submit — the search trigger is a div, so click it directly.
    await randomDelay(500, 1_200);
    await page.locator('#divSearchFlight, [id*="SearchFlight"], .search_colm').first()
      .click({ timeout: 5_000 }).catch(async () => {
        // Fallback: some builds expose a real button/anchor.
        await page.locator('a:has-text("Search"), button:has-text("Search")').first()
          .click({ timeout: 3_000 }).catch(() => undefined);
      });
  }

  // Type into an autocomplete field and select the first suggestion.
  private async fillCity(page: Page, selector: string, code: string): Promise<void> {
    const field = page.locator(selector).first();
    if (!(await field.count())) return;
    const query = CODE_TO_CITY[code] || code; // e.g. "Mumbai" or raw code
    try {
      await field.click({ timeout: 4_000 });
      await field.fill('');
      await field.type(query, { delay: 120 });
      await randomDelay(800, 1_500);
      // Suggestions render in a dropdown; pick the item mentioning our code/city.
      const suggestion = page
        .locator(`li:has-text("${code}"), .autosearch li, [class*="autoFlll"] li, .ac_results li`)
        .first();
      if (await suggestion.count()) {
        await suggestion.click({ timeout: 3_000 }).catch(() => undefined);
      } else {
        // No visible list — commit with keyboard.
        await field.press('ArrowDown').catch(() => undefined);
        await field.press('Enter').catch(() => undefined);
      }
    } catch {
      logger.debug(`[easemytrip] could not fill ${selector}`);
    }
  }

  // Open the calendar and click the target day in the correct month.
  private async pickDate(page: Page, isoDate: string): Promise<void> {
    const [y, m, d] = isoDate.split('-').map((n) => Number.parseInt(n, 10));
    const targetLabel = `${MONTHS[m - 1]} ${y}`;   // e.g. "August 2026"
    const day = String(d);

    // Open the calendar.
    await page.locator('#ddate, #dvfarecal, .input_cld').first()
      .click({ timeout: 4_000 }).catch(() => undefined);
    await randomDelay(500, 1_000);

    // Advance months until the visible header shows the target month/year.
    for (let i = 0; i < 15; i++) {
      const headerHit = await page
        .locator(`:text("${targetLabel}"), :text("${MONTHS[m - 1]} ${y}")`)
        .first().count().catch(() => 0);
      if (headerHit) break;
      const next = page.locator('[class*="next"], .ui-datepicker-next, a[title*="Next"]').first();
      if (!(await next.count())) break;
      await next.click({ timeout: 2_000 }).catch(() => undefined);
      await randomDelay(250, 500);
    }

    // Click the day cell (avoid disabled/greyed cells).
    await page
      .locator(`td:not(.disabled) a:text-is("${day}"), a.ui-state-default:text-is("${day}"), [class*="calendar"] :text-is("${day}")`)
      .first()
      .click({ timeout: 3_000 })
      .catch(() => logger.debug('[easemytrip] calendar day click failed'));
  }

  // ── Results API parser (shape unknown → walk for flight records) ──
  private parseApi(body: string, p: FlightSearchParams, scrapedAt: string): VendorResult[] {
    let json: unknown;
    try { json = JSON.parse(body); } catch { return []; }

    const flights: VendorResult[] = [];
    const seen = new Set<string>();
    const visit = (node: unknown, depth: number): void => {
      if (!node || depth > 8) return;
      if (Array.isArray(node)) { node.forEach((n) => visit(n, depth + 1)); return; }
      if (typeof node === 'object') {
        const o = node as Record<string, unknown>;
        const keys = Object.keys(o).map((k) => k.toLowerCase());
        const hasPrice = keys.some((k) => /(fare|price|amount|total)/.test(k));
        const hasAir = keys.some((k) => /(airline|carrier|flightno|flightnum)/.test(k));
        if (hasPrice && hasAir) {
          const mapped = this.mapApiFlight(o, p, scrapedAt);
          if (mapped) {
            const key = `${mapped.airline}|${mapped.departureTime}|${mapped.totalPrice}`;
            if (!seen.has(key)) { seen.add(key); flights.push(mapped); }
          }
        }
        Object.values(o).forEach((v) => visit(v, depth + 1));
      }
    };
    visit(json, 0);
    return flights;
  }

  private mapApiFlight(o: Record<string, unknown>, p: FlightSearchParams, scrapedAt: string): VendorResult | null {
    const num = (v: unknown): number => (typeof v === 'number' ? v : typeof v === 'string' ? parsePrice(v) : NaN);
    const firstKey = (patterns: RegExp[]): unknown => {
      for (const [k, v] of Object.entries(o)) if (patterns.some((re) => re.test(k))) return v;
      return undefined;
    };
    const total = num(firstKey([/total.*fare/i, /total.*price/i, /^total/i])) || num(firstKey([/^fare$/i, /^price$/i, /amount/i]));
    if (!Number.isFinite(total) || total <= 0) return null;
    const base = num(firstKey([/base/i])) || total;
    const taxes = num(firstKey([/tax/i])) || Math.max(0, total - base);
    const airline = String(firstKey([/airlinename/i, /^airline$/i, /carrier/i]) ?? '').trim() || 'Unknown';
    const flightNumber = String(firstKey([/flightnumber/i, /flightno/i]) ?? '').trim() || 'N/A';
    const stopsRaw = firstKey([/stops/i, /nonstop/i]);
    const stops = typeof stopsRaw === 'number' ? stopsRaw : parseStops(String(stopsRaw ?? ''));
    const refundRaw = firstKey([/refundable/i]);
    return {
      vendor: this.vendor,
      flightNumber,
      airline,
      origin: p.origin,
      destination: p.destination,
      departureTime: normaliseTime(String(firstKey([/dep.*time/i, /^dep/i]) ?? '')),
      arrivalTime: normaliseTime(String(firstKey([/arr.*time/i, /^arr/i]) ?? '')),
      duration: String(firstKey([/duration/i]) ?? '').trim(),
      stops: Number.isFinite(stops) ? stops : 0,
      price: base,
      taxes,
      totalPrice: total,
      currency: 'INR',
      refundable: typeof refundRaw === 'boolean' ? refundRaw : /^(true|yes)$/i.test(String(refundRaw ?? '')),
      cabinClass: p.cabinClass,
      sourceType: 'scrape',
      scrapedAt,
    };
  }

  // ── DOM fallback ────────────────────────────────────────────
  private async waitForResults(page: Page): Promise<void> {
    try {
      await page.waitForFunction(
        () => /₹\s?\d|Rs\.?\s?\d/.test(document.body.innerText),
        undefined,
        { timeout: 15_000 }
      );
    } catch {
      logger.debug('[easemytrip] price-wait timed out; extracting best-effort');
    }
  }

  private async extractFlights(page: Page): Promise<RawFlight[]> {
    return page.evaluate(() => {
      const cardSelectors = ['[class*="flightList"] > *', '[class*="fltResult"]', '[id*="divFlight"] [class*="row"]', '[class*="flight-detail"]'];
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
        if (!/₹\s?\d|Rs\.?\s?\d/.test(text)) continue;
        const logo = card.querySelector('img[alt]') as HTMLImageElement | null;
        const airline = (logo?.alt || '').trim() || pick(card, ['[class*="airline"]', '[class*="Airline"]', '[class*="AirName"]']);
        const times = text.match(/\b\d{1,2}:\d{2}\b/g) || [];
        const priceMatch = text.match(/(?:₹|Rs\.?)\s?[\d,]+/);
        out.push({
          airline,
          flightNumber: pick(card, ['[class*="flightNo"]', '[class*="flight-number"]', '[class*="fltCode"]']),
          departureTime: times[0] || '',
          arrivalTime: times[1] || '',
          duration: (text.match(/\d+\s*h\s*\d*\s*m?/i) || [''])[0],
          stopsText: (text.match(/non[-\s]?stop|\d+\s*stop/i) || [''])[0],
          priceText: pick(card, ['[class*="price"]', '[class*="Price"]', '[class*="fare"]']) || (priceMatch ? priceMatch[0] : ''),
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
