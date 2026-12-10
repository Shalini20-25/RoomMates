import { redis } from '@/config/redis';
import { env } from '@/config/env';
import { ApiError } from '@/utils/ApiError';
import { generateNumericCode, hmacSha256, safeEqual } from '@/utils/crypto';
import { OTP } from './auth.constants';

export type OtpPurpose = 'email_verify' | 'phone_verify' | 'password_reset' | 'org_email_verify' | 'oauth_link';

const norm = (identifier: string) => identifier.trim().toLowerCase();
const otpKey = (p: OtpPurpose, id: string) => `otp:${p}:${norm(id)}`;
const cooldownKey = (p: OtpPurpose, id: string) => `otp:cd:${p}:${norm(id)}`;
const capKey = (p: OtpPurpose, id: string) => `otp:cap:${p}:${norm(id)}`;
const digest = (p: OtpPurpose, id: string, code: string) => hmacSha256(`${p}:${norm(id)}:${code}`);

/**
 * Generates an OTP, stores only its HMAC in Redis, and returns the plaintext code
 * so the caller can deliver it (Resend / MSG91). Enforces resend cooldown and an hourly cap.
 */
export async function issueOtp(purpose: OtpPurpose, identifier: string): Promise<string> {
  const cooldown = cooldownKey(purpose, identifier);
  const acquired = await redis.set(cooldown, '1', 'EX', OTP.RESEND_COOLDOWN_SECONDS, 'NX');
  if (!acquired) {
    const retryAfter = Math.max(await redis.ttl(cooldown), 1);
    throw ApiError.tooMany('OTP_COOLDOWN', `Please wait ${retryAfter}s before requesting another code`, { retryAfter });
  }

  const cap = capKey(purpose, identifier);
  const sends = await redis.incr(cap);
  if (sends === 1) await redis.expire(cap, 60 * 60);
  if (sends > OTP.MAX_SENDS_PER_HOUR) {
    throw ApiError.tooMany('OTP_HOURLY_LIMIT', 'Too many codes requested. Try again in an hour.');
  }

  const code = generateNumericCode(OTP.LENGTH);
  const key = otpKey(purpose, identifier);
  await redis
    .multi()
    .del(key)
    .hset(key, { hash: digest(purpose, identifier, code), attempts: 0 })
    .expire(key, OTP.TTL_SECONDS)
    .exec();

  if (env.OTP_DEV_LOG) console.log(`[otp:dev] ${purpose} ${identifier} -> ${code}`);
  return code;
}

/** Verifies and consumes an OTP (single use). Locks out after MAX_ATTEMPTS wrong guesses. */
export async function verifyOtp(purpose: OtpPurpose, identifier: string, code: string): Promise<void> {
  const key = otpKey(purpose, identifier);
  const stored = await redis.hget(key, 'hash');
  if (!stored) throw ApiError.badRequest('OTP_EXPIRED', 'Code expired or not requested. Request a new one.');

  // Count the attempt before comparing so parallel guessing can't bypass the limit.
  const attempts = await redis.hincrby(key, 'attempts', 1);
  if (attempts > OTP.MAX_ATTEMPTS) {
    await redis.del(key);
    throw ApiError.tooMany('OTP_ATTEMPTS_EXCEEDED', 'Too many incorrect attempts. Request a new code.');
  }

  if (!safeEqual(stored, digest(purpose, identifier, code))) {
    throw ApiError.badRequest('OTP_INVALID', 'Incorrect code', { attemptsLeft: OTP.MAX_ATTEMPTS - attempts });
  }
  await redis.del(key);
}

/**
 * Lets a brand-new signup send its first code even if a superseded account just received one.
 * Only the resend cooldown is cleared; the hourly cap still limits how often an inbox can be hit.
 */
export async function clearResendCooldown(purpose: OtpPurpose, identifier: string): Promise<void> {
  await redis.del(cooldownKey(purpose, identifier));
}
