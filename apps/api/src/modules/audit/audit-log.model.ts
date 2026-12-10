import { Schema, model, Types, type Query } from 'mongoose';
import type { ActorType, AuditOutcome } from './audit.constants';

export interface IAuditLog {
  _id: Types.ObjectId;
  action: string;
  actorType: ActorType;
  actorId?: Types.ObjectId;
  targetUserId?: Types.ObjectId;
  outcome: AuditOutcome;
  ip?: string;
  userAgent?: string;
  deviceId?: string;
  sessionId?: string;
  /** Sanitised context. Never contains passwords, tokens, OTPs or other secrets. */
  metadata?: Record<string, unknown>;
  createdAt: Date;
}

const auditLogSchema = new Schema<IAuditLog>(
  {
    action: { type: String, required: true },
    actorType: { type: String, enum: ['user', 'admin', 'system', 'anonymous'], required: true },
    actorId: { type: Schema.Types.ObjectId },
    targetUserId: { type: Schema.Types.ObjectId },
    outcome: { type: String, enum: ['success', 'failure'], default: 'success' },
    ip: String,
    userAgent: { type: String, maxlength: 300 },
    deviceId: String,
    sessionId: String,
    metadata: { type: Schema.Types.Mixed },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);

auditLogSchema.index({ targetUserId: 1, createdAt: -1 });
auditLogSchema.index({ actorId: 1, createdAt: -1 });
auditLogSchema.index({ action: 1, createdAt: -1 });
auditLogSchema.index({ createdAt: -1 });

/**
 * Append-only at the application layer: no update or delete through Mongoose.
 * In production also give the app's database user insert/find privileges only (no update/remove)
 * on this collection, so the guarantee holds even if application code is compromised.
 */
const IMMUTABLE_OPS = /^(updateOne|updateMany|replaceOne|deleteOne|deleteMany|findOneAndUpdate|findOneAndReplace|findOneAndDelete)$/;
auditLogSchema.pre<Query<unknown, IAuditLog>>(IMMUTABLE_OPS, function () {
  throw new Error('Audit logs are append-only');
});
auditLogSchema.pre('save', function () {
  if (!this.isNew) throw new Error('Audit logs are append-only');
});

export const AuditLogModel = model<IAuditLog>('AuditLog', auditLogSchema);
