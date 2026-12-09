import { Types } from 'mongoose';
import { ApiError } from '@/utils/ApiError';
import { SessionModel } from './session.model';
import { revokeAllUserSessions, revokeSessions } from './token.service';

export interface SessionView {
  id: string;
  device: { label: string; type: string };
  ip: string;
  createdAt: Date;
  lastUsedAt: Date;
  rememberMe: boolean;
  current: boolean;
}

export async function listSessions(userId: string, currentSessionId: string): Promise<SessionView[]> {
  const rows = await SessionModel.find({ userId, revokedAt: null, expiresAt: { $gt: new Date() } })
    .sort({ lastUsedAt: -1 })
    .lean();
  return rows.map((s) => ({
    id: s._id.toString(),
    device: { label: s.device.label, type: s.device.type },
    ip: s.ip,
    createdAt: s.createdAt,
    lastUsedAt: s.lastUsedAt,
    rememberMe: s.rememberMe,
    current: s._id.toString() === currentSessionId,
  }));
}

export async function revokeSessionById(userId: string, sessionId: string): Promise<void> {
  if (!Types.ObjectId.isValid(sessionId)) throw ApiError.notFound('SESSION_NOT_FOUND', 'Session not found');
  // Scoped by userId so one user can never revoke another user's session.
  const owned = await SessionModel.exists({ _id: sessionId, userId, revokedAt: null });
  if (!owned) throw ApiError.notFound('SESSION_NOT_FOUND', 'Session not found');
  await revokeSessions([new Types.ObjectId(sessionId)], 'revoked_by_user');
}

export async function logoutAll(userId: string, keepSessionId?: string): Promise<void> {
  await revokeAllUserSessions(new Types.ObjectId(userId), 'logout_all', keepSessionId);
}
