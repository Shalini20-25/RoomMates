import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import { env } from '@/config/env';
import { redis } from '@/config/redis';
import { eventBus } from '@/core/events';
import { ApiError } from '@/utils/ApiError';
import { randomToken, sha256 } from '@/utils/crypto';
import { AccountStatus, Role, UserModel, type IUser } from '@/modules/users/user.model';
import { SESSION } from './auth.constants';
import { parseDevice, type RequestContext } from './device';
import { SessionModel, type ISession } from './session.model';

const ISSUER = 'roommates-api';

export interface AccessPayload {
  sub: string; // user id
  sid: string; // session id
  role: Role;
  ver: number; // user.tokenVersion
}

export interface TokenPair {
  accessToken: string;
  accessExpiresIn: number; // seconds
  refreshToken: string; // opaque, "<sessionId>.<secret>"
  refreshExpiresAt: Date;
  sessionId: string;
}

const refreshTtlMs = (rememberMe: boolean) =>
  (rememberMe ? env.REFRESH_REMEMBER_DAYS : env.REFRESH_DAYS) * 24 * 60 * 60 * 1000;

export function signAccessToken(p: AccessPayload): string {
  return jwt.sign({ sid: p.sid, role: p.role, ver: p.ver }, env.JWT_ACCESS_SECRET, {
    subject: p.sub,
    issuer: ISSUER,
    algorithm: 'HS256',
    expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
  });
}

/** Verifies signature/expiry only. The authenticate middleware additionally checks revocation. */
export function verifyAccessToken(token: string): AccessPayload {
  try {
    const d = jwt.verify(token, env.JWT_ACCESS_SECRET, { algorithms: ['HS256'], issuer: ISSUER }) as jwt.JwtPayload;
    return { sub: String(d.sub), sid: String(d.sid), role: d.role as Role, ver: Number(d.ver) };
  } catch (e) {
    const expired = e instanceof jwt.TokenExpiredError;
    throw ApiError.unauthorized(expired ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID', expired ? 'Access token expired' : 'Invalid access token');
  }
}

function parseRefreshToken(raw: string): { sessionId: Types.ObjectId; secret: string } | null {
  const [id, secret] = raw.split('.');
  if (!id || !secret || !Types.ObjectId.isValid(id)) return null;
  return { sessionId: new Types.ObjectId(id), secret };
}

/**
 * Creates a session for this device. Any older active session for the same
 * (user, deviceId) is revoked, so each device has at most one live session.
 * Returns `isNewDevice` so the caller can send a security alert.
 */
export async function issueSession(
  user: Pick<IUser, '_id' | 'role' | 'tokenVersion'>,
  ctx: RequestContext,
  rememberMe: boolean,
): Promise<TokenPair & { isNewDevice: boolean; deviceLabel: string }> {
  const now = new Date();
  const knownDevice = await SessionModel.exists({ userId: user._id, deviceId: ctx.deviceId });

  await SessionModel.updateMany(
    { userId: user._id, deviceId: ctx.deviceId, revokedAt: null },
    { $set: { revokedAt: now, revokedReason: 'replaced_by_new_login' } },
  );
  await enforceSessionCap(user._id);

  const sessionId = new Types.ObjectId();
  const secret = randomToken();
  const device = parseDevice(ctx.userAgent);
  const expiresAt = new Date(now.getTime() + refreshTtlMs(rememberMe));

  await SessionModel.create({
    _id: sessionId,
    userId: user._id,
    deviceId: ctx.deviceId,
    device,
    ip: ctx.ip,
    userAgent: ctx.userAgent.slice(0, 512),
    refreshTokenHash: sha256(secret),
    rememberMe,
    expiresAt,
    lastUsedAt: now,
  });

  const accessToken = signAccessToken({ sub: user._id.toString(), sid: sessionId.toString(), role: user.role, ver: user.tokenVersion });

  if (!knownDevice) {
    eventBus.emit('session.new_device', { userId: user._id.toString(), sessionId: sessionId.toString(), deviceLabel: device.label, ip: ctx.ip });
  }

  return {
    accessToken,
    accessExpiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
    refreshToken: `${sessionId.toString()}.${secret}`,
    refreshExpiresAt: expiresAt,
    sessionId: sessionId.toString(),
    isNewDevice: !knownDevice,
    deviceLabel: device.label,
  };
}

/** Evict the least-recently-used sessions beyond the per-user cap. */
async function enforceSessionCap(userId: Types.ObjectId): Promise<void> {
  const active = await SessionModel.find({ userId, revokedAt: null }).sort({ lastUsedAt: -1 }).select('_id').lean();
  const overflow = active.slice(SESSION.MAX_ACTIVE_PER_USER - 1);
  if (overflow.length) await revokeSessions(overflow.map((s) => s._id), 'session_cap_exceeded');
}

/**
 * Rotates a refresh token. The swap is a single atomic findOneAndUpdate keyed on the
 * current hash, so two concurrent refreshes can't both succeed. If a token that was
 * already rotated shows up again, the session is treated as stolen and revoked.
 */
export async function rotateRefreshToken(rawToken: string, ctx: RequestContext): Promise<TokenPair> {
  const parsed = parseRefreshToken(rawToken);
  if (!parsed) throw ApiError.unauthorized('REFRESH_INVALID', 'Invalid refresh token');

  const now = new Date();
  const presentedHash = sha256(parsed.secret);
  const newSecret = randomToken();

  const session = await SessionModel.findOneAndUpdate(
    { _id: parsed.sessionId, refreshTokenHash: presentedHash, revokedAt: null, expiresAt: { $gt: now } },
    { $set: { refreshTokenHash: sha256(newSecret), prevRefreshTokenHash: presentedHash, lastUsedAt: now, ip: ctx.ip } },
    { returnDocument: 'after' },
  );

  if (!session) {
    const reused = await SessionModel.findOneAndUpdate(
      { _id: parsed.sessionId, prevRefreshTokenHash: presentedHash, revokedAt: null },
      { $set: { revokedAt: now, revokedReason: 'refresh_reuse_detected' } },
    );
    if (reused) {
      await flagRevoked([reused._id]);
      eventBus.emit('auth.refresh_reuse_detected', { userId: reused.userId.toString(), sessionId: reused._id.toString(), ip: ctx.ip, userAgent: ctx.userAgent, deviceId: ctx.deviceId });
      throw ApiError.unauthorized('REFRESH_REUSED', 'Session revoked for security. Please log in again.');
    }
    throw ApiError.unauthorized('REFRESH_INVALID', 'Invalid or expired refresh token');
  }

  const user = await UserModel.findById(session.userId).select('role tokenVersion status');
  if (!user || user.status !== AccountStatus.ACTIVE) {
    await revokeSessions([session._id], 'user_inactive');
    throw ApiError.unauthorized('ACCOUNT_INACTIVE', 'Account is not active');
  }

  return {
    accessToken: signAccessToken({ sub: user._id.toString(), sid: session._id.toString(), role: user.role, ver: user.tokenVersion }),
    accessExpiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
    refreshToken: `${session._id.toString()}.${newSecret}`,
    refreshExpiresAt: session.expiresAt,
    sessionId: session._id.toString(),
  };
}

/**
 * Marks sessions revoked in Redis for the access-token lifetime so logout takes effect
 * immediately, not after the 15-minute JWT expires.
 */
async function flagRevoked(ids: Types.ObjectId[]): Promise<void> {
  if (!ids.length) return;
  const pipe = redis.pipeline();
  for (const id of ids) pipe.set(`${SESSION.REVOKED_FLAG_PREFIX}${id.toString()}`, '1', 'EX', env.ACCESS_TOKEN_TTL_SECONDS + 30);
  await pipe.exec();
}

export async function isSessionRevoked(sessionId: string): Promise<boolean> {
  return (await redis.exists(`${SESSION.REVOKED_FLAG_PREFIX}${sessionId}`)) === 1;
}

export async function revokeSessions(ids: Types.ObjectId[], reason: string): Promise<void> {
  if (!ids.length) return;
  await SessionModel.updateMany({ _id: { $in: ids }, revokedAt: null }, { $set: { revokedAt: new Date(), revokedReason: reason } });
  await flagRevoked(ids);
}

export async function revokeAllUserSessions(userId: Types.ObjectId, reason: string, exceptSessionId?: string): Promise<void> {
  const filter: Record<string, unknown> = { userId, revokedAt: null };
  if (exceptSessionId) filter._id = { $ne: new Types.ObjectId(exceptSessionId) };
  const sessions = await SessionModel.find(filter).select('_id').lean<Pick<ISession, '_id'>[]>();
  await revokeSessions(sessions.map((s) => s._id), reason);
}
