import type { RequestHandler } from 'express';
import { requireAuth } from '@/middlewares/authenticate';
import { asyncHandler } from '@/utils/asyncHandler';
import { metaOf } from '@/modules/auth/auth.controller';
import * as profile from './profile.service';

export const create: RequestHandler = asyncHandler(async (req, res) => {
  const data = await profile.createProfile(requireAuth(req).userId, req.body, metaOf(req));
  res.status(201).json({ data: { profile: data } });
});

export const me: RequestHandler = asyncHandler(async (req, res) => {
  res.json({ data: { profile: await profile.getMyProfile(requireAuth(req).userId) } });
});

export const update: RequestHandler = asyncHandler(async (req, res) => {
  res.json({ data: { profile: await profile.updateProfile(requireAuth(req).userId, req.body, metaOf(req)) } });
});

export const remove: RequestHandler = asyncHandler(async (req, res) => {
  await profile.deleteProfile(requireAuth(req).userId, metaOf(req));
  res.json({ data: { message: 'Profile deleted. Your account is unchanged.' } });
});

export const completion: RequestHandler = asyncHandler(async (req, res) => {
  res.json({ data: { completion: await profile.getCompletion(requireAuth(req).userId) } });
});
