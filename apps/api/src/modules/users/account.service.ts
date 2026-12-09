import { Types, type QueryOptions } from 'mongoose';
import { eventBus } from '@/core/events';
import { ApiError } from '@/utils/ApiError';
import { revokeAllUserSessions } from '@/modules/auth/token.service';
import { SOFT_DELETE_RETENTION_DAYS } from '@/modules/auth/auth.constants';
import { UserModel } from './user.model';

/**
 * Soft delete: the document is kept (audit, disputes, restore window) but hidden from
 * every query, its unique identifiers are released, and all sessions die immediately.
 * A scheduled job should anonymise or purge records older than SOFT_DELETE_RETENTION_DAYS.
 */
const INCLUDE_DELETED = { includeDeleted: true } as QueryOptions;

export async function softDeleteAccount(userId: string, reason?: string): Promise<void> {
  const res = await UserModel.updateOne(
    { _id: userId },
    { $set: { isDeleted: true, deletedAt: new Date(), deletionReason: reason?.slice(0, 300) }, $inc: { tokenVersion: 1 } },
  );
  if (res.matchedCount === 0) throw ApiError.notFound('USER_NOT_FOUND', 'Account not found');
  await revokeAllUserSessions(new Types.ObjectId(userId), 'account_deleted');
  eventBus.emit('user.deleted', { userId });
}

/** Admin / support restore within the retention window, if identifiers are still free. */
export async function restoreAccount(userId: string): Promise<void> {
  const user = await UserModel.findOne({ _id: userId, isDeleted: true }, null, INCLUDE_DELETED);
  if (!user || !user.deletedAt) throw ApiError.notFound('USER_NOT_FOUND', 'No deleted account found');

  const cutoff = Date.now() - SOFT_DELETE_RETENTION_DAYS * 86_400_000;
  if (user.deletedAt.getTime() < cutoff) throw ApiError.badRequest('RESTORE_WINDOW_PASSED', 'Restore window has passed');

  const clash = await UserModel.exists({
    _id: { $ne: user._id },
    $or: [{ email: user.email }, { username: user.username }, ...(user.phone ? [{ phone: user.phone }] : [])],
  });
  if (clash) throw ApiError.conflict('IDENTIFIER_TAKEN', 'Email, username or phone is now used by another account');

  await UserModel.updateOne({ _id: user._id }, { $set: { isDeleted: false }, $unset: { deletedAt: 1, deletionReason: 1 } }).setOptions(INCLUDE_DELETED);
  eventBus.emit('user.restored', { userId });
}
