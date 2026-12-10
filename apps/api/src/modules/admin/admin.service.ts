import { Types, type QueryOptions } from 'mongoose';
import type { EventMeta } from '@/core/events';
import { ApiError } from '@/utils/ApiError';
import { AuditAction } from '@/modules/audit/audit.constants';
import { AuditLogModel } from '@/modules/audit/audit-log.model';
import { recordAudit } from '@/modules/audit/audit.service';
import { SessionModel } from '@/modules/auth/session.model';
import { revokeAllUserSessions } from '@/modules/auth/token.service';
import { restoreAccount } from '@/modules/users/account.service';
import { OccupationRequestStatus, OccupationVerificationModel } from '@/modules/occupation/occupation-verification.model';
import { AccountStatus, Role, UserModel, identityLevel, type IUser } from '@/modules/users/user.model';

const INCLUDE_DELETED = { includeDeleted: true } as QueryOptions;
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function toAdminUser(u: IUser) {
  return {
    id: u._id.toString(),
    fullName: u.fullName,
    username: u.username,
    email: u.email,
    phone: u.phone,
    role: u.role,
    status: u.status,
    verification: {
      identityLevel: identityLevel(u),
      emailVerified: !!u.emailVerifiedAt,
      phoneVerified: !!u.phoneVerifiedAt,
      occupationLevel: u.occupation.verificationLevel,
    },
    oauthProviders: u.oauthAccounts.map((a) => a.provider),
    suspension: u.suspendedAt ? { at: u.suspendedAt, by: u.suspendedBy?.toString(), reason: u.suspensionReason } : undefined,
    isDeleted: u.isDeleted,
    deletedAt: u.deletedAt,
    createdAt: u.createdAt,
    lastLoginAt: u.lastLoginAt,
  };
}

/** Admins are protected from each other: a compromised or rogue admin can't lock out the rest. */
async function loadTarget(adminId: string, targetId: string, opts: { allowSelf?: boolean; includeDeleted?: boolean } = {}) {
  const user = await UserModel.findOne({ _id: targetId }, null, opts.includeDeleted ? INCLUDE_DELETED : undefined);
  if (!user) throw ApiError.notFound('USER_NOT_FOUND', 'User not found');
  if (!opts.allowSelf && user._id.toString() === adminId) throw ApiError.forbidden('CANNOT_TARGET_SELF', 'You cannot do this to your own account');
  if (user.role === Role.ADMIN) throw ApiError.forbidden('CANNOT_MODIFY_ADMIN', 'Admin accounts cannot be modified through this action');
  return user;
}

/* --------------------------------------------------------------------- read */

export async function listUsers(q: { q?: string; status?: AccountStatus; role?: Role; deleted: 'exclude' | 'only' | 'include'; page: number; limit: number }) {
  const filter: Record<string, unknown> = {};
  if (q.status) filter.status = q.status;
  if (q.role) filter.role = q.role;
  if (q.deleted === 'only') filter.isDeleted = true;
  if (q.q) {
    const rx = new RegExp(`^${escapeRegex(q.q)}`, 'i'); // anchored: can use the email/username indexes, no ReDoS surface
    filter.$or = [{ email: rx }, { username: rx }, { fullName: rx }];
  }
  const opts = q.deleted === 'exclude' ? undefined : INCLUDE_DELETED;

  const [items, total] = await Promise.all([
    UserModel.find(filter, null, opts).sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean<IUser[]>(),
    UserModel.countDocuments(filter).setOptions(opts ?? {}),
  ]);
  return { items: items.map(toAdminUser), page: q.page, limit: q.limit, total };
}

export async function getUserDetail(userId: string) {
  const user = await UserModel.findOne({ _id: userId }, null, INCLUDE_DELETED).lean<IUser>();
  if (!user) throw ApiError.notFound('USER_NOT_FOUND', 'User not found');
  const uid = new Types.ObjectId(userId);

  const [liveSessions, pendingRequests, recentAudit] = await Promise.all([
    SessionModel.countDocuments({ userId: uid, revokedAt: null, expiresAt: { $gt: new Date() } }),
    OccupationVerificationModel.countDocuments({ userId: uid, status: OccupationRequestStatus.PENDING }),
    AuditLogModel.find({ $or: [{ actorId: uid }, { targetUserId: uid }] }).sort({ createdAt: -1 }).limit(10).lean(),
  ]);

  return {
    user: toAdminUser(user),
    liveSessions,
    pendingVerificationRequests: pendingRequests,
    recentAudit: recentAudit.map((a) => ({ id: a._id.toString(), action: a.action, outcome: a.outcome, createdAt: a.createdAt })),
  };
}

/* ------------------------------------------------------------------ actions */

export async function suspendUser(adminId: string, userId: string, reason: string, meta: EventMeta) {
  const user = await loadTarget(adminId, userId);
  if (user.status === AccountStatus.SUSPENDED) throw ApiError.conflict('ALREADY_SUSPENDED', 'This account is already suspended');

  await UserModel.updateOne(
    { _id: user._id },
    { $set: { status: AccountStatus.SUSPENDED, suspendedAt: new Date(), suspendedBy: new Types.ObjectId(adminId), suspensionReason: reason }, $inc: { tokenVersion: 1 } },
  );
  // Suspension must bite immediately: kill every session (the Redis flag also kills live access tokens).
  await revokeAllUserSessions(user._id, 'account_suspended');
  await recordAudit({ action: AuditAction.ACCOUNT_SUSPENDED, actorType: 'admin', actorId: adminId, targetUserId: user._id, meta, metadata: { reason } });
}

export async function unsuspendUser(adminId: string, userId: string, note: string | undefined, meta: EventMeta) {
  const user = await loadTarget(adminId, userId);
  if (user.status !== AccountStatus.SUSPENDED) throw ApiError.conflict('NOT_SUSPENDED', 'This account is not suspended');

  await UserModel.updateOne(
    { _id: user._id },
    { $set: { status: AccountStatus.ACTIVE }, $unset: { suspendedAt: 1, suspendedBy: 1, suspensionReason: 1 } },
  );
  await recordAudit({ action: AuditAction.ACCOUNT_UNSUSPENDED, actorType: 'admin', actorId: adminId, targetUserId: user._id, meta, metadata: { note } });
}

export async function restoreUser(adminId: string, userId: string, meta: EventMeta) {
  await restoreAccount(userId); // enforces the retention window and identifier clashes
  await recordAudit({ action: AuditAction.ACCOUNT_RESTORED, actorType: 'admin', actorId: adminId, targetUserId: userId, meta });
  await recordAudit({ action: AuditAction.ADMIN_USER_RESTORE, actorType: 'admin', actorId: adminId, targetUserId: userId, meta });
}

export async function forceLogout(adminId: string, userId: string, meta: EventMeta): Promise<{ sessionsRevoked: number }> {
  const user = await loadTarget(adminId, userId);
  const before = await SessionModel.countDocuments({ userId: user._id, revokedAt: null });
  await revokeAllUserSessions(user._id, 'admin_force_logout');
  await recordAudit({ action: AuditAction.ADMIN_FORCE_LOGOUT, actorType: 'admin', actorId: adminId, targetUserId: user._id, meta, metadata: { sessionsRevoked: before } });
  return { sessionsRevoked: before };
}

/** Used by the `admin:promote` script; there is deliberately no HTTP route that can create an admin. */
export async function promoteToAdmin(email: string): Promise<void> {
  const user = await UserModel.findOne({ email: email.trim().toLowerCase() });
  if (!user) throw ApiError.notFound('USER_NOT_FOUND', 'No user with that email');
  if (!user.emailVerifiedAt) throw ApiError.badRequest('EMAIL_NOT_VERIFIED', 'Only verified users can be promoted');
  const previousRole = user.role;
  await UserModel.updateOne({ _id: user._id }, { $set: { role: Role.ADMIN }, $inc: { tokenVersion: 1 } });
  await revokeAllUserSessions(user._id, 'role_changed'); // force a fresh login so the new role is in the token
  await recordAudit({ action: AuditAction.ADMIN_PROMOTE, actorType: 'system', targetUserId: user._id, metadata: { previousRole } });
}
