// ============================================================
// Travel OS — Vendor Comparison Engine
// browser.ts — shared Playwright browser lifecycle + stealth.
//
// One Chromium instance is shared across scrapers (cheap); each scrape
// gets its OWN isolated browser context (its own cookies/UA/viewport) so
// parallel scrapes never leak state into one another.
//
// Stealth: playwright-extra + puppeteer-extra-plugin-stealth is the Node
// equivalent of Python's playwright-stealth (which does not exist for JS).
// Loaded lazily & defensively so a missing/incompatible plugin degrades to
// plain Playwright instead of crashing the API.
// ============================================================

import type { Browser, BrowserContext } from 'playwright';
import { logger } from '../config/logger';
import { DEFAULT_USER_AGENT, SCRAPER_HEADLESS } from './base';

let browserPromise: Promise<Browser> | null = null;

// ─── Lazily build a stealth-enabled chromium launcher ─────────
// Returns something with a .launch() method shaped like playwright.chromium.
async function getChromium(): Promise<{ launch: (opts?: object) => Promise<Browser> }> {
  try {
    // playwright-extra wraps playwright and lets us register plugins.
    const { chromium } = await import('playwright-extra');
    try {
      const stealthModule = await import('puppeteer-extra-plugin-stealth');
      const stealth = (stealthModule.default || stealthModule) as () => unknown;
      // playwright-extra exposes .use() at runtime; types are loose here.
      (chromium as unknown as { use: (p: unknown) => void }).use(stealth());
      logger.info('scrapers: stealth plugin enabled');
    } catch (e) {
      logger.warn(`scrapers: stealth plugin unavailable, continuing without it — ${(e as Error).message}`);
    }
    return chromium as unknown as { launch: (opts?: object) => Promise<Browser> };
  } catch (e) {
    // Fall back to vanilla playwright if playwright-extra isn't installed.
    logger.warn(`scrapers: playwright-extra unavailable, using vanilla playwright — ${(e as Error).message}`);
    const { chromium } = await import('playwright');
    return chromium as unknown as { launch: (opts?: object) => Promise<Browser> };
  }
}

// ─── Shared browser (launched once, reused) ───────────────────
export async function getBrowser(): Promise<Browser> {
  if (!browserPromise) {
    browserPromise = (async () => {
      const chromium = await getChromium();
      logger.info(`scrapers: launching chromium (headless=${SCRAPER_HEADLESS})`);
      return chromium.launch({
        headless: SCRAPER_HEADLESS,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-blink-features=AutomationControlled',
          '--disable-dev-shm-usage',
        ],
      });
    })().catch((err) => {
      // Reset so the next call can retry a fresh launch.
      browserPromise = null;
      throw err;
    });
  }
  return browserPromise;
}

// ─── Fresh isolated context per scrape ────────────────────────
export async function newContext(): Promise<BrowserContext> {
  const browser = await getBrowser();
  const context = await browser.newContext({
    userAgent: DEFAULT_USER_AGENT,
    viewport: { width: 1366, height: 768 },
    locale: 'en-IN',
    timezoneId: 'Asia/Kolkata',
    // India-facing sites price differently by geo; keep it consistent.
    extraHTTPHeaders: { 'Accept-Language': 'en-IN,en;q=0.9' },
  });
  // Belt-and-braces: hide the webdriver flag even if the stealth plugin is absent.
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });
  return context;
}

// ─── Graceful shutdown (called from index.ts SIGTERM) ─────────
export async function closeBrowser(): Promise<void> {
  if (!browserPromise) return;
  try {
    const browser = await browserPromise;
    await browser.close();
    logger.info('scrapers: chromium closed');
  } catch (err) {
    logger.warn(`scrapers: error closing chromium — ${(err as Error).message}`);
  } finally {
    browserPromise = null;
  }
}
