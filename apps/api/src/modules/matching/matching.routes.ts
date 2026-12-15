import { Router } from 'express';
import { authenticate } from '@/middlewares/authenticate';
import { rateLimiter } from '@/middlewares/rateLimiter';
import { requireVerified } from '@/middlewares/requireVerified';
import { validate } from '@/middlewares/validate';
import * as c from './matching.controller';
import { MATCH_RATE_LIMITS } from './matching.constants';
import { discoverQuerySchema, userIdParamSchema } from './matching.validation';

const HOUR = 60 * 60;
/** Per authenticated user, so a shared network can't starve anyone and one account can't scrape at will. */
const perUser = (name: string, max: number) => rateLimiter({ name: `${name}:user`, max, windowSeconds: HOUR, key: (req) => req.auth?.userId });

/**
 * Mounted at /api/v1/matches. The literal paths are declared before `/:userId` so they are never read as ids.
 * This phase is read-only: there is deliberately no like / pass / match route yet.
 */
export const matchingRouter = Router();

/** Personal data about other people must never sit in a shared cache or a browser's disk cache. Set before auth, so errors carry it too. */
matchingRouter.use((_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});
matchingRouter.use(authenticate, requireVerified);

matchingRouter.get('/eligibility', c.eligibility);
matchingRouter.get('/discover', perUser('match-discover', MATCH_RATE_LIMITS.discoverPerHour), validate({ query: discoverQuerySchema }), c.discover);
matchingRouter.get('/:userId', perUser('match-detail', MATCH_RATE_LIMITS.detailPerHour), validate({ params: userIdParamSchema }), c.detail);
