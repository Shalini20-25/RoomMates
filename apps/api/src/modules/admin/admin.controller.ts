import type { RequestHandler } from 'express';
import { requireAuth } from '@/middlewares/authenticate';
import { asyncHandler } from '@/utils/asyncHandler';
import { metaOf } from '@/modules/auth/auth.controller';
import { listAuditLogs } from '@/modules/audit/audit.service';
import * as admin from './admin.service';

const id = (req: { params: Record<string, unknown> }) => String(req.params.id);

export const listUsers: RequestHandler = asyncHandler(async (req, res) => {
  res.json({ data: await admin.listUsers(req.query as unknown as Parameters<typeof admin.listUsers>[0]) });
});

export const getUser: RequestHandler = asyncHandler(async (req, res) => {
  res.json({ data: await admin.getUserDetail(id(req)) });
});

export const suspend: RequestHandler = asyncHandler(async (req, res) => {
  await admin.suspendUser(requireAuth(req).userId, id(req), (req.body as { reason: string }).reason, metaOf(req));
  res.json({ data: { message: 'User suspended and signed out everywhere' } });
});

export const unsuspend: RequestHandler = asyncHandler(async (req, res) => {
  await admin.unsuspendUser(requireAuth(req).userId, id(req), (req.body as { note?: string }).note, metaOf(req));
  res.json({ data: { message: 'User unsuspended' } });
});

export const restore: RequestHandler = asyncHandler(async (req, res) => {
  await admin.restoreUser(requireAuth(req).userId, id(req), metaOf(req));
  res.json({ data: { message: 'Account restored' } });
});

export const forceLogout: RequestHandler = asyncHandler(async (req, res) => {
  res.json({ data: await admin.forceLogout(requireAuth(req).userId, id(req), metaOf(req)) });
});

export const auditLogs: RequestHandler = asyncHandler(async (req, res) => {
  res.json({ data: await listAuditLogs(req.query as unknown as Parameters<typeof listAuditLogs>[0]) });
});
