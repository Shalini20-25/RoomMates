import type { RequestHandler } from 'express';
import { requireAuth } from '@/middlewares/authenticate';
import { asyncHandler } from '@/utils/asyncHandler';
import { metaOf } from '@/modules/auth/auth.controller';
import * as service from './occupation-verification.service';

/* ---- the user's own verification ---- */

export const status: RequestHandler = asyncHandler(async (req, res) => {
  res.json({ data: await service.getStatus(requireAuth(req).userId) });
});

export const declare: RequestHandler = asyncHandler(async (req, res) => {
  const occupation = await service.declareOccupation(requireAuth(req).userId, req.body, metaOf(req));
  res.json({ data: { occupation } });
});

export const sendOrgEmailCode: RequestHandler = asyncHandler(async (req, res) => {
  const result = await service.sendOrgEmailCode(requireAuth(req).userId, (req.body as { orgEmail: string }).orgEmail);
  res.json({ data: result });
});

export const verifyOrgEmailCode: RequestHandler = asyncHandler(async (req, res) => {
  const occupation = await service.verifyOrgEmailCode(requireAuth(req).userId, (req.body as { code: string }).code, metaOf(req));
  res.json({ data: { occupation } });
});

export const submitDocument: RequestHandler = asyncHandler(async (req, res) => {
  const request = await service.submitDocument(requireAuth(req).userId, req.body, metaOf(req));
  res.status(201).json({ data: { request } });
});

export const cancelRequest: RequestHandler = asyncHandler(async (req, res) => {
  await service.cancelRequest(requireAuth(req).userId, String(req.params.id), metaOf(req));
  res.json({ data: { message: 'Request cancelled' } });
});

/* ---- admin review queue ---- */

export const adminList: RequestHandler = asyncHandler(async (req, res) => {
  res.json({ data: await service.listRequests(req.query as unknown as Parameters<typeof service.listRequests>[0]) });
});

export const adminGet: RequestHandler = asyncHandler(async (req, res) => {
  res.json({ data: { request: await service.getRequest(String(req.params.id)) } });
});

export const adminApprove: RequestHandler = asyncHandler(async (req, res) => {
  const request = await service.approveRequest(requireAuth(req).userId, String(req.params.id), (req.body as { note?: string }).note, metaOf(req));
  res.json({ data: { request } });
});

export const adminReject: RequestHandler = asyncHandler(async (req, res) => {
  const request = await service.rejectRequest(requireAuth(req).userId, String(req.params.id), (req.body as { reason: string }).reason, metaOf(req));
  res.json({ data: { request } });
});
