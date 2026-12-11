import { Router } from 'express';
import { authenticate } from '@/middlewares/authenticate';
import { rateLimiter } from '@/middlewares/rateLimiter';
import { requireVerified } from '@/middlewares/requireVerified';
import { validate } from '@/middlewares/validate';
import * as c from './profile.controller';
import { createProfileSchema, updateProfileSchema } from './profile.validation';

const HOUR = 60 * 60;
/** Limits are per authenticated user (not per IP), so one user behind a shared NAT can't starve another. */
const perUser = (name: string, max: number) =>
  rateLimiter({ name: `${name}:user`, max, windowSeconds: HOUR, key: (req) => req.auth?.userId });

/**
 * Mounted at /api/v1/profile. Every route acts on the caller's own profile, identified by the session:
 * there is deliberately no `:id` anywhere, so there is no way to address someone else's profile.
 */
export const profileRouter = Router();
profileRouter.use(authenticate, requireVerified);

profileRouter.get('/me', c.me);
profileRouter.get('/completion', c.completion);
profileRouter.post('/', perUser('profile-create', 10), validate({ body: createProfileSchema }), c.create);
profileRouter.patch('/', perUser('profile-update', 60), validate({ body: updateProfileSchema }), c.update);
profileRouter.delete('/', perUser('profile-delete', 10), c.remove);
