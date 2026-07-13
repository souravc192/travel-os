// ============================================================
// Travel OS — Vendor Comparison Engine — public surface.
// Import from '../scrapers' everywhere else so internal file moves don't
// ripple out. The orchestrator is the only thing controllers should need.
// ============================================================
export * from './base';
export { vendorOrchestrator, VendorOrchestrator } from './orchestrator';
export type { SearchOutcome } from './orchestrator';
export { closeBrowser } from './browser';
