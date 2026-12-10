import { Types } from 'mongoose';
import type { EventMeta } from '@/core/events';
import type { ActorType, AuditAction, AuditOutcome } from './audit.constants';
import { AuditLogModel, type IAuditLog } from './audit-log.model';

const SENSITIVE_KEY = /password|token|secret|otp|authorization|cookie|hash|ticket|verifier|signature/i;
const EXACT_SENSITIVE_KEY = /^(code|state)$/i;
const MAX_DEPTH = 4;
const MAX_STRING = 300;

/** Recursively redacts secret-looking keys and truncates long strings, so a careless caller can't leak into the log. */
export function sanitizeMetadata(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Types.ObjectId) return value.toString();
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => sanitizeMetadata(v, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_KEY.test(k) || EXACT_SENSITIVE_KEY.test(k) ? '[redacted]' : sanitizeMetadata(v, depth + 1);
    }
    return out;
  }
  return String(value);
}

export interface AuditInput {
  action: AuditAction;
  actorType?: ActorType;
  actorId?: string | Types.ObjectId;
  targetUserId?: string | Types.ObjectId;
  outcome?: AuditOutcome;
  sessionId?: string;
  meta?: EventMeta;
  metadata?: Record<string, unknown>;
}

const toId = (v?: string | Types.ObjectId): Types.ObjectId | undefined =>
  v && Types.ObjectId.isValid(v) ? new Types.ObjectId(v) : undefined;

const inflight = new Set<Promise<void>>();

/**
 * Appends an audit entry. Never throws: a logging problem must not break login or an admin action,
 * but it is reported loudly. Writes are tracked so shutdown (and tests) can `await flushAudit()`.
 */
export function recordAudit(input: AuditInput): Promise<void> {
  const task = AuditLogModel.create({
    action: input.action,
    actorType: input.actorType ?? (input.actorId ? 'user' : 'anonymous'),
    actorId: toId(input.actorId),
    targetUserId: toId(input.targetUserId),
    outcome: input.outcome ?? 'success',
    ip: input.meta?.ip,
    userAgent: input.meta?.userAgent?.slice(0, 300),
    deviceId: input.meta?.deviceId,
    sessionId: input.sessionId,
    metadata: input.metadata ? (sanitizeMetadata(input.metadata) as Record<string, unknown>) : undefined,
  })
    .then(() => undefined)
    .catch((err: Error) => console.error('[audit] FAILED TO WRITE', input.action, err.message))
    .finally(() => inflight.delete(task));
  inflight.add(task);
  return task;
}

export async function flushAudit(): Promise<void> {
  while (inflight.size) await Promise.all([...inflight]);
}

export interface AuditQuery {
  userId?: string; // matches actor OR target
  action?: string;
  outcome?: AuditOutcome;
  from?: Date;
  to?: Date;
  page: number;
  limit: number;
}

export async function listAuditLogs(q: AuditQuery) {
  const filter: Record<string, unknown> = {};
  const uid = toId(q.userId);
  if (uid) filter.$or = [{ actorId: uid }, { targetUserId: uid }];
  if (q.action) filter.action = q.action;
  if (q.outcome) filter.outcome = q.outcome;
  if (q.from || q.to) filter.createdAt = { ...(q.from && { $gte: q.from }), ...(q.to && { $lte: q.to }) };

  const [items, total] = await Promise.all([
    AuditLogModel.find(filter).sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean<IAuditLog[]>(),
    AuditLogModel.countDocuments(filter),
  ]);

  return {
    items: items.map((a) => ({
      id: a._id.toString(),
      action: a.action,
      actorType: a.actorType,
      actorId: a.actorId?.toString(),
      targetUserId: a.targetUserId?.toString(),
      outcome: a.outcome,
      ip: a.ip,
      deviceId: a.deviceId,
      sessionId: a.sessionId,
      metadata: a.metadata,
      createdAt: a.createdAt,
    })),
    page: q.page,
    limit: q.limit,
    total,
  };
}
