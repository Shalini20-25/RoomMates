import { Types } from 'mongoose';
import { env } from '@/config/env';
import { redis } from '@/config/redis';
import { eventBus, type EventMeta } from '@/core/events';
import { emailProvider } from '@/providers/email/email.provider';
import { smsProvider } from '@/providers/sms/sms.provider';
import { ApiError } from '@/utils/ApiError';
import { sha256 } from '@/utils/crypto';
import { hashPassword, verifyPassword } from '@/utils/hash';
import { AccountStatus, UserModel, toAuthUser, type UserDoc } from '@/modules/users/user.model';
import { LOGIN, OTP, PHONE_PENDING_KEY_PREFIX } from './auth.constants';
import type { ChangePasswordInput, LoginInput, ResetPasswordInput, SignupInput } from './auth.validation';
import type { RequestContext } from './device';
import { clearResendCooldown, issueOtp, verifyOtp } from './otp.service';
import { logoutAll } from './session.service';
import { issueSession, revokeAllUserSessions, revokeSessions, rotateRefreshToken, type TokenPair } from './token.service';

type AuthResult = { user: ReturnType<typeof toAuthUser>; tokens: TokenPair };

const OTP_TTL_MINUTES = OTP.TTL_SECONDS / 60;

/* ------------------------------------------------------------------ helpers */

/** In local dev (OTP_DEV_LOG=true) codes are printed by otp.service and nothing is sent. */
async function deliver(send: () => Promise<void>): Promise<void> {
  if (env.OTP_DEV_LOG && env.NODE_ENV !== 'production') return;
  await send();
}

/** Fire-and-forget delivery, so response time doesn't reveal whether an email exists. */
function deliverInBackground(send: () => Promise<void>): void {
  deliver(send).catch((err) => console.error('[auth] background delivery failed:', (err as Error).message));
}

function isDuplicateKey(err: unknown): err is { code: number; keyPattern?: Record<string, unknown> } {
  return typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000;
}

function duplicateToConflict(err: { keyPattern?: Record<string, unknown> }): ApiError {
  const field = Object.keys(err.keyPattern ?? {})[0];
  if (field === 'email') return ApiError.conflict('EMAIL_TAKEN', 'An account with this email already exists');
  if (field === 'username') return ApiError.conflict('USERNAME_TAKEN', 'This username is taken');
  if (field === 'phone') return ApiError.conflict('PHONE_TAKEN', 'This phone number is already registered');
  return ApiError.conflict('DUPLICATE', 'A record with these details already exists');
}

function assertActive(user: Pick<UserDoc, 'status'>): void {
  if (user.status !== AccountStatus.ACTIVE) throw ApiError.forbidden('ACCOUNT_SUSPENDED', 'Your account is suspended');
}

let dummyHashPromise: Promise<string> | undefined;
/** Verified against when the user doesn't exist, so "unknown user" costs the same time as "wrong password". */
const dummyHash = () => (dummyHashPromise ??= hashPassword('timing-equaliser-Password1'));

const failKey = (identifier: string) => `${LOGIN.FAIL_KEY_PREFIX}${identifier}`;

async function assertNotLocked(identifier: string): Promise<void> {
  const fails = Number((await redis.get(failKey(identifier))) ?? 0);
  if (fails >= LOGIN.MAX_FAILED_ATTEMPTS) {
    const retryAfter = Math.max(await redis.ttl(failKey(identifier)), 1);
    throw ApiError.tooMany('ACCOUNT_LOCKED', 'Too many failed attempts. Try again later or reset your password.', { retryAfter });
  }
}

async function registerFailedLogin(identifier: string): Promise<void> {
  const key = failKey(identifier);
  const n = await redis.incr(key);
  if (n === 1) await redis.expire(key, LOGIN.LOCK_SECONDS);
}

/* ------------------------------------------------------------------- signup */

export async function signup(input: SignupInput, meta: EventMeta = {}): Promise<{ email: string; otpExpiresInSeconds: number }> {
  const { fullName, username, email, phone, password, role } = input;

  // An unverified account never had platform access, so it must not block the real owner of the
  // email from signing up. Supersede it (soft delete) rather than reporting "email taken".
  await UserModel.updateMany(
    { email, emailVerifiedAt: { $exists: false } },
    { $set: { isDeleted: true, deletedAt: new Date(), deletionReason: 'superseded_unverified_signup' } },
  );

  const [emailTaken, usernameTaken, phoneTaken] = await Promise.all([
    UserModel.exists({ email }),
    UserModel.exists({ username }),
    UserModel.exists({ phone }),
  ]);
  if (emailTaken) throw ApiError.conflict('EMAIL_TAKEN', 'An account with this email already exists');
  if (usernameTaken) throw ApiError.conflict('USERNAME_TAKEN', 'This username is taken');
  if (phoneTaken) throw ApiError.conflict('PHONE_TAKEN', 'This phone number is already registered');

  let user: UserDoc;
  try {
    user = await UserModel.create({ fullName, username, email, phone, role, passwordHash: await hashPassword(password) });
  } catch (err) {
    if (isDuplicateKey(err)) throw duplicateToConflict(err); // lost a race between the check and the insert
    throw err;
  }

  eventBus.emit('user.registered', { userId: user._id.toString(), ...meta });

  await clearResendCooldown('email_verify', email); // a new account always gets its first code
  const code = await issueOtp('email_verify', email);
  await deliver(() => emailProvider.sendVerificationOtp(email, fullName, code, OTP_TTL_MINUTES));

  return { email, otpExpiresInSeconds: OTP.TTL_SECONDS };
}

/* ------------------------------------------------------------- verify email */

export async function verifyEmail(email: string, code: string, ctx: RequestContext): Promise<AuthResult> {
  await verifyOtp('email_verify', email, code);

  const user = await UserModel.findOne({ email });
  if (!user) throw ApiError.notFound('USER_NOT_FOUND', 'Account not found');
  assertActive(user);

  if (!user.emailVerifiedAt) {
    user.emailVerifiedAt = new Date();
    eventBus.emit('user.email_verified', { userId: user._id.toString(), ...ctx });
  }
  user.lastLoginAt = new Date();
  await user.save();

  // Verifying the email is the user's first authenticated moment, so start their session here.
  const tokens = await issueSession(user, ctx, false);
  eventBus.emit('auth.login', { userId: user._id.toString(), sessionId: tokens.sessionId, method: 'email_verification', ...ctx });
  return { user: toAuthUser(user.toObject()), tokens };
}

export async function resendEmailOtp(email: string): Promise<void> {
  const user = await UserModel.findOne({ email }).select('fullName emailVerifiedAt status');
  // Same response either way: don't reveal which emails are registered.
  if (!user || user.emailVerifiedAt || user.status !== AccountStatus.ACTIVE) return;
  try {
    const code = await issueOtp('email_verify', email);
    deliverInBackground(() => emailProvider.sendVerificationOtp(email, user.fullName, code, OTP_TTL_MINUTES));
  } catch (err) {
    // Cooldown / hourly cap: swallow so known and unknown emails get the same response.
    if (!(err instanceof ApiError)) throw err;
  }
}

/* --------------------------------------------------------------- phone OTP */

/**
 * The target number is kept in Redis (bound to the user) until verified, so an unverified
 * number never overwrites user.phone and can't be used to squat someone else's number.
 */
export async function sendPhoneOtp(userId: string, requestedPhone?: string): Promise<{ phone: string; otpExpiresInSeconds: number }> {
  const user = await UserModel.findById(userId).select('phone phoneVerifiedAt status');
  if (!user) throw ApiError.notFound('USER_NOT_FOUND', 'Account not found');
  assertActive(user);

  const target = requestedPhone ?? user.phone;
  if (!target) throw ApiError.badRequest('PHONE_REQUIRED', 'Provide a phone number to verify');
  if (target === user.phone && user.phoneVerifiedAt) throw ApiError.conflict('PHONE_ALREADY_VERIFIED', 'This phone number is already verified');

  if (target !== user.phone) {
    const taken = await UserModel.exists({ phone: target, _id: { $ne: user._id } });
    if (taken) throw ApiError.conflict('PHONE_TAKEN', 'This phone number is already registered');
  }

  const code = await issueOtp('phone_verify', `${userId}:${target}`);
  await redis.set(`${PHONE_PENDING_KEY_PREFIX}${userId}`, target, 'EX', OTP.TTL_SECONDS);
  await deliver(() => smsProvider.sendOtp(target, code));

  return { phone: target, otpExpiresInSeconds: OTP.TTL_SECONDS };
}

export async function verifyPhoneOtp(userId: string, code: string, meta: EventMeta = {}): Promise<ReturnType<typeof toAuthUser>> {
  const pendingKey = `${PHONE_PENDING_KEY_PREFIX}${userId}`;
  const phone = await redis.get(pendingKey);
  if (!phone) throw ApiError.badRequest('OTP_EXPIRED', 'Code expired or not requested. Request a new one.');

  await verifyOtp('phone_verify', `${userId}:${phone}`, code);
  await redis.del(pendingKey);

  try {
    const user = await UserModel.findByIdAndUpdate(userId, { $set: { phone, phoneVerifiedAt: new Date() } }, { returnDocument: 'after' });
    if (!user) throw ApiError.notFound('USER_NOT_FOUND', 'Account not found');
    eventBus.emit('user.phone_verified', { userId, ...meta });
    return toAuthUser(user.toObject());
  } catch (err) {
    if (isDuplicateKey(err)) throw duplicateToConflict(err);
    throw err;
  }
}

/* -------------------------------------------------------------------- login */

export async function login(input: LoginInput, ctx: RequestContext): Promise<AuthResult> {
  const { identifier, password, rememberMe } = input;
  try {
    await assertNotLocked(identifier);
  } catch (err) {
    eventBus.emit('auth.login_failed', { identifierDigest: sha256(identifier), reason: 'locked', ...ctx });
    throw err;
  }

  const user = await UserModel.findOne(identifier.includes('@') ? { email: identifier } : { username: identifier }).select('+passwordHash');

  let passwordOk = false;
  if (user?.passwordHash) passwordOk = await verifyPassword(user.passwordHash, password);
  else await verifyPassword(await dummyHash(), password);

  if (!user || !passwordOk) {
    await registerFailedLogin(identifier);
    eventBus.emit('auth.login_failed', { userId: user?._id.toString(), identifierDigest: sha256(identifier), reason: 'invalid_credentials', ...ctx });
    throw ApiError.unauthorized('INVALID_CREDENTIALS', 'Incorrect email/username or password');
  }

  if (user.status !== AccountStatus.ACTIVE) {
    eventBus.emit('auth.login_failed', { userId: user._id.toString(), identifierDigest: sha256(identifier), reason: 'account_suspended', ...ctx });
  }
  assertActive(user);

  if (!user.emailVerifiedAt) {
    // Correct password but unverified: send a fresh code (ignore cooldown) and tell the client where to go.
    try {
      const code = await issueOtp('email_verify', user.email);
      deliverInBackground(() => emailProvider.sendVerificationOtp(user.email, user.fullName, code, OTP_TTL_MINUTES));
    } catch (err) {
      if (!(err instanceof ApiError)) throw err;
    }
    eventBus.emit('auth.login_failed', { userId: user._id.toString(), identifierDigest: sha256(identifier), reason: 'email_not_verified', ...ctx });
    throw new ApiError(403, 'EMAIL_NOT_VERIFIED', 'Verify your email to continue', { email: user.email });
  }

  await redis.del(failKey(identifier));
  user.lastLoginAt = new Date();
  await user.save();

  const tokens = await issueSession(user, ctx, rememberMe);
  eventBus.emit('auth.login', { userId: user._id.toString(), sessionId: tokens.sessionId, method: 'password', ...ctx });
  return { user: toAuthUser(user.toObject()), tokens };
}

/* ------------------------------------------------------------ refresh/logout */

export async function refreshToken(rawRefreshToken: string, ctx: RequestContext): Promise<TokenPair> {
  return rotateRefreshToken(rawRefreshToken, ctx);
}

export async function logout(sessionId: string, actor?: { userId: string } & EventMeta): Promise<void> {
  await revokeSessions([new Types.ObjectId(sessionId)], 'logout');
  if (actor) eventBus.emit('auth.logout', { sessionId, ...actor });
}

export async function logoutAllDevices(userId: string, currentSessionId: string, keepCurrent: boolean, meta: EventMeta = {}): Promise<void> {
  await logoutAll(userId, keepCurrent ? currentSessionId : undefined);
  eventBus.emit('auth.logout_all', { userId, sessionId: currentSessionId, keepCurrent, ...meta });
}

/* --------------------------------------------------------- password flows */

/** Always resolves the same way, whether or not the email exists. */
export async function forgotPassword(email: string, meta: EventMeta = {}): Promise<void> {
  const user = await UserModel.findOne({ email }).select('fullName status');
  if (!user || user.status !== AccountStatus.ACTIVE) return;
  eventBus.emit('auth.password_reset_requested', { userId: user._id.toString(), ...meta });

  try {
    const code = await issueOtp('password_reset', email);
    deliverInBackground(() => emailProvider.sendPasswordResetOtp(email, user.fullName, code, OTP_TTL_MINUTES));
  } catch (err) {
    // Cooldown / hourly cap: swallow so the response stays identical.
    if (!(err instanceof ApiError)) throw err;
  }
}

export async function resetPassword(input: ResetPasswordInput, meta: EventMeta = {}): Promise<void> {
  const { email, code, newPassword } = input;
  await verifyOtp('password_reset', email, code);

  const user = await UserModel.findOne({ email });
  if (!user) throw ApiError.badRequest('OTP_INVALID', 'Incorrect code');

  user.passwordHash = await hashPassword(newPassword);
  user.passwordChangedAt = new Date();
  user.tokenVersion += 1;
  if (!user.emailVerifiedAt) {
    // They just proved control of the inbox, which is exactly what email verification means.
    user.emailVerifiedAt = new Date();
    eventBus.emit('user.email_verified', { userId: user._id.toString(), ...meta });
  }
  await user.save();

  await revokeAllUserSessions(user._id, 'password_reset');
  await redis.del(failKey(email)); // clear any login lockout
  eventBus.emit('auth.password_reset', { userId: user._id.toString(), ...meta });
}

export async function changePassword(userId: string, currentSessionId: string, input: ChangePasswordInput, meta: EventMeta = {}): Promise<void> {
  const user = await UserModel.findById(userId).select('+passwordHash');
  if (!user) throw ApiError.notFound('USER_NOT_FOUND', 'Account not found');
  if (!user.passwordHash) {
    throw ApiError.badRequest('NO_PASSWORD_SET', 'This account has no password yet. Use "Forgot password" to create one.');
  }

  if (!(await verifyPassword(user.passwordHash, input.currentPassword))) {
    throw ApiError.badRequest('INVALID_CURRENT_PASSWORD', 'Current password is incorrect');
  }
  if (input.currentPassword === input.newPassword) {
    throw ApiError.badRequest('PASSWORD_UNCHANGED', 'New password must be different from the current one');
  }

  user.passwordHash = await hashPassword(input.newPassword);
  user.passwordChangedAt = new Date();
  user.tokenVersion += 1;
  await user.save();

  // Sign out every other device; the device that made the change stays logged in.
  await revokeAllUserSessions(user._id, 'password_changed', currentSessionId);
  eventBus.emit('auth.password_changed', { userId, sessionId: currentSessionId, ...meta });
}

/* ---------------------------------------------------------------------- me */

export async function getMe(userId: string): Promise<ReturnType<typeof toAuthUser>> {
  const user = await UserModel.findById(userId).lean();
  if (!user) throw ApiError.notFound('USER_NOT_FOUND', 'Account not found');
  return toAuthUser(user);
}
