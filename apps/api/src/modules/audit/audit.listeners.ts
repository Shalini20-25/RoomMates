import { eventBus, type EventMeta } from '@/core/events';
import { AuditAction } from './audit.constants';
import { recordAudit } from './audit.service';

let registered = false;

const metaOf = (e: EventMeta): EventMeta => ({ ip: e.ip, userAgent: e.userAgent, deviceId: e.deviceId });

/**
 * Turns auth-module domain events into audit entries. The auth code only emits events; it never
 * imports audit, so this stays decoupled. Idempotent, and registered by createApp().
 */
export function registerAuditListeners(): void {
  if (registered) return;
  registered = true;

  eventBus.on('user.registered', (e) =>
    recordAudit({ action: AuditAction.USER_REGISTERED, actorId: e.userId, targetUserId: e.userId, meta: metaOf(e) }));

  eventBus.on('user.email_verified', (e) =>
    recordAudit({ action: AuditAction.EMAIL_VERIFIED, actorId: e.userId, targetUserId: e.userId, meta: metaOf(e) }));

  eventBus.on('user.phone_verified', (e) =>
    recordAudit({ action: AuditAction.PHONE_VERIFIED, actorId: e.userId, targetUserId: e.userId, meta: metaOf(e) }));

  eventBus.on('user.deleted', (e) =>
    recordAudit({ action: AuditAction.ACCOUNT_DELETED, actorId: e.userId, targetUserId: e.userId, meta: metaOf(e) }));

  eventBus.on('auth.login', (e) =>
    recordAudit({ action: AuditAction.LOGIN, actorId: e.userId, targetUserId: e.userId, sessionId: e.sessionId, meta: metaOf(e), metadata: { method: e.method } }));

  eventBus.on('auth.login_failed', (e) =>
    recordAudit({
      action: AuditAction.LOGIN_FAILED,
      actorType: 'anonymous',
      targetUserId: e.userId,
      outcome: 'failure',
      meta: metaOf(e),
      metadata: { reason: e.reason, identifierDigest: e.identifierDigest },
    }));

  eventBus.on('auth.logout', (e) =>
    recordAudit({ action: AuditAction.LOGOUT, actorId: e.userId, targetUserId: e.userId, sessionId: e.sessionId, meta: metaOf(e) }));

  eventBus.on('auth.logout_all', (e) =>
    recordAudit({ action: AuditAction.LOGOUT_ALL, actorId: e.userId, targetUserId: e.userId, sessionId: e.sessionId, meta: metaOf(e), metadata: { keepCurrent: e.keepCurrent } }));

  eventBus.on('auth.password_reset_requested', (e) =>
    recordAudit({ action: AuditAction.PASSWORD_RESET_REQUESTED, actorType: 'anonymous', targetUserId: e.userId, meta: metaOf(e) }));

  eventBus.on('auth.password_reset', (e) =>
    recordAudit({ action: AuditAction.PASSWORD_RESET, actorId: e.userId, targetUserId: e.userId, meta: metaOf(e), metadata: { sessionsRevoked: 'all' } }));

  eventBus.on('auth.password_changed', (e) =>
    recordAudit({ action: AuditAction.PASSWORD_CHANGED, actorId: e.userId, targetUserId: e.userId, sessionId: e.sessionId, meta: metaOf(e), metadata: { otherSessionsRevoked: true } }));

  eventBus.on('auth.refresh_reuse_detected', (e) =>
    recordAudit({
      action: AuditAction.REFRESH_REUSE_DETECTED,
      actorType: 'anonymous',
      targetUserId: e.userId,
      outcome: 'failure',
      sessionId: e.sessionId,
      meta: metaOf(e),
      metadata: { note: 'Rotated refresh token replayed; session revoked' },
    }));
}
