import type { RequestHandler } from 'express';
import { requireAuth } from '@/middlewares/authenticate';
import { asyncHandler } from '@/utils/asyncHandler';
import { getOnboardingStatus } from './onboarding.service';

export const status: RequestHandler = asyncHandler(async (req, res) => {
  res.json({ data: await getOnboardingStatus(requireAuth(req).userId) });
});
