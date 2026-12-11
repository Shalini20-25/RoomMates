import { Router } from 'express';
import { authenticate } from '@/middlewares/authenticate';
import * as c from './onboarding.controller';

/**
 * Mounted at /api/v1/onboarding. Authentication only (no `requireVerified`): the status is exactly what
 * tells a not-yet-verified user that email verification is their next step.
 */
export const onboardingRouter = Router();
onboardingRouter.use(authenticate);
onboardingRouter.get('/status', c.status);
