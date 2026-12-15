import type { RequestHandler } from 'express';
import { requireAuth } from '@/middlewares/authenticate';
import { asyncHandler } from '@/utils/asyncHandler';
import { discoverResponseSchema, eligibilityResponseSchema, matchDetailResponseSchema, respond } from './matching.contract';
import * as matching from './matching.service';
import type { DiscoverQuery } from './matching.validation';

/**
 * Every handler ends in `respond(<strict schema>, ...)`: the response is validated against the public contract as
 * the very last step, so no service change can send a field the contract does not list.
 */
export const eligibility: RequestHandler = asyncHandler(async (req, res) => {
  res.json({ data: respond(eligibilityResponseSchema, await matching.getEligibility(requireAuth(req).userId)) });
});

export const discover: RequestHandler = asyncHandler(async (req, res) => {
  res.json({ data: respond(discoverResponseSchema, await matching.discover(requireAuth(req).userId, req.query as unknown as DiscoverQuery)) });
});

export const detail: RequestHandler = asyncHandler(async (req, res) => {
  res.json({ data: respond(matchDetailResponseSchema, await matching.getMatchDetail(requireAuth(req).userId, String(req.params.userId))) });
});
