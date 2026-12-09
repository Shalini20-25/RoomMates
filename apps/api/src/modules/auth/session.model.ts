import { Schema, model, Types } from 'mongoose';

export type DeviceType = 'desktop' | 'mobile' | 'tablet' | 'other';

export interface ISession {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  /** Client-generated stable device id (cookie / local storage). One active session per device. */
  deviceId: string;
  device: {
    label: string; // "Chrome 126 on macOS"
    browser?: string;
    os?: string;
    type: DeviceType;
  };
  ip: string;
  userAgent: string;
  refreshTokenHash: string;
  /** Hash of the immediately previous refresh token; presenting it again = reuse = theft. */
  prevRefreshTokenHash?: string;
  rememberMe: boolean;
  expiresAt: Date;
  lastUsedAt: Date;
  revokedAt?: Date | null;
  revokedReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

const sessionSchema = new Schema<ISession>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    deviceId: { type: String, required: true },
    device: {
      label: { type: String, required: true },
      browser: String,
      os: String,
      type: { type: String, enum: ['desktop', 'mobile', 'tablet', 'other'], default: 'other' },
    },
    ip: { type: String, required: true },
    userAgent: { type: String, default: '', maxlength: 512 },
    refreshTokenHash: { type: String, required: true },
    prevRefreshTokenHash: String,
    rememberMe: { type: Boolean, default: false },
    expiresAt: { type: Date, required: true },
    lastUsedAt: { type: Date, default: Date.now },
    revokedAt: { type: Date, default: null },
    revokedReason: String,
  },
  { timestamps: true },
);

sessionSchema.index({ userId: 1, revokedAt: 1, lastUsedAt: -1 });
sessionSchema.index({ userId: 1, deviceId: 1 });
sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 }); // Mongo auto-purges expired sessions

export const SessionModel = model<ISession>('Session', sessionSchema);
