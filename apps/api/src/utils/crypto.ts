import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { env } from '@/config/env';

export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

export const hmacSha256 = (value: string): string =>
  createHmac('sha256', env.OTP_HMAC_SECRET).update(value).digest('hex');

export const randomToken = (bytes = 48): string => randomBytes(bytes).toString('base64url');

/** Uniformly random numeric code, zero-padded (randomInt avoids modulo bias). */
export const generateNumericCode = (digits = 6): string =>
  randomInt(0, 10 ** digits).toString().padStart(digits, '0');

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}
