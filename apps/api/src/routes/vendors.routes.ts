import { Router } from 'express';
import { authenticate } from '../middleware/auth.middleware';
import { logger } from '../config/logger';
import * as ctrl from '../controllers/vendors.controller';

// Mounted at /api/v1/search (see index.ts).
const router = Router();

// ── DEVELOPMENT-ONLY test harness ─────────────────────────────
// GET /api/v1/search/test?origin=BOM&destination=DEL&date=2024-08-15
// No JWT, no trip_id — calls the orchestrator directly and returns raw
// results. Registered ONLY when APP_ENV=development (the handler also
// hard-guards). Must be declared BEFORE the authenticated routes so the
// `authenticate` middleware never intercepts it.
if (process.env.APP_ENV === 'development') {
  router.get('/test', ctrl.searchFlightsTest);
  logger.warn('[vendors] DEV test endpoint enabled: GET /api/v1/search/test (APP_ENV=development)');
}

// POST /api/v1/search/flights — real-time flight price comparison.
// Any authenticated user can search; results feed the booking flow.
router.post('/flights', authenticate, ctrl.searchFlights);

export default router;
