import { createHash, randomInt } from 'node:crypto';
import { Types } from 'mongoose';
import { env } from '@/config/env';
import { redis } from '@/config/redis';
import { eventBus, type EventMeta } from '@/core/events';
import { deliverInBackground } from '@/providers/deliver';
import { emailProvider } from '@/providers/email/email.provider';
import { ApiError } from '@/utils/ApiError';
import { randomToken, safeEqual, sha256 } from '@/utils/crypto';
import { recordAudit } from '@/modules/audit/audit.service';
import { AuditAction } from '@/modules/audit/audit.constants';
import { AccountStatus, OAuthProvider, UserModel, toAuthUser, type UserDoc } from '@/modules/users/user.model';
import { OTP } from '../auth.constants';
import type { RequestContext } from '../device';
import { issueOtp, verifyOtp } from '../otp.service';
import { issueSession, type TokenPair } from '../token.service';
import { getProvider, redirectUriFor, type OAuthProfile, type OAuthProviderName } from './oauth.providers';

const STATE_TTL_SECONDS = 10 * 60;
const TICKET_TTL_SECONDS = 10 * 60;
const stateKey = (state: string) => `oauth:state:${sha256(state)}`;
const ticketKey = (ticket: string) => `oauth:link:${sha256(ticket)}`;

/** Marker for errors that are safe to show to the user as a short code in the redirect URL. */
export const isOAuthError = (err: unknown): err is ApiError => err instanceof ApiError;

interface StateRecord {
  provider: OAuthProviderName;
  codeVerifier: string;
  mode: 'login' | 'link';
  userId?: string;
}

interface LinkTicket {
  provider: OAuthProviderName;
  providerId: string;
  providerEmail: string;
  userId: string;
}

export type CallbackResult =
  | { type: 'session'; tokens: TokenPair; isNewUser: boolean }
  | { type: 'linked' }
  | { type: 'link_required'; ticket: string; maskedEmail: string };

const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');
const providerEnum = (name: OAuthProviderName) => (name === 'google' ? OAuthProvider.GOOGLE : OAuthProvider.GITHUB);

export function maskEmail(email: string): string {
  const [local = '', domain = ''] = email.split('@');
  return `${local.slice(0, 1)}***@${domain}`;
}

function requireEnabled(provider: OAuthProviderName) {
  const client = getProvider(provider);
  if (!client.isEnabled()) throw ApiError.notFound('OAUTH_PROVIDER_DISABLED', `${client.label} sign-in is not available`);
  return client;
}

/* -------------------------------------------------------------- authorization */

/**
 * Starts an OAuth round-trip. The returned `state` goes (a) to the provider as the CSRF `state` param and
 * (b) into an httpOnly cookie, so the callback only works in the browser that started it. Redis holds only
 * its SHA-256, plus the PKCE verifier, which never leaves the server.
 */
export async function startAuthorization(args: {
  provider: OAuthProviderName;
  mode: 'login' | 'link';
  userId?: string;
}): Promise<{ url: string; state: string }> {
  const client = requireEnabled(args.provider);
  const state = randomToken(32);
  const codeVerifier = randomToken(48); // 64 chars, within the RFC 7636 43-128 range

  const record: StateRecord = { provider: args.provider, codeVerifier, mode: args.mode, userId: args.userId };
  await redis.set(stateKey(state), JSON.stringify(record), 'EX', STATE_TTL_SECONDS);

  const url = client.buildAuthorizationUrl({ state, codeChallenge: s256(codeVerifier), redirectUri: redirectUriFor(args.provider) });
  return { url, state };
}

/** Atomically reads and deletes the state record: each state works exactly once. */
async function consumeState(state: string): Promise<StateRecord | null> {
  const res = await redis.multi().get(stateKey(state)).del(stateKey(state)).exec();
  const raw = res?.[0]?.[1];
  if (typeof raw !== 'string') return null;
  try {
    return JSON.parse(raw) as StateRecord;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ callback */

export async function handleCallback(p: {
  provider: OAuthProviderName;
  code?: string;
  state?: string;
  cookieState?: string;
  providerError?: string;
  ctx: RequestContext;
}): Promise<CallbackResult> {
  const client = requireEnabled(p.provider);
  const meta: EventMeta = { ip: p.ctx.ip, userAgent: p.ctx.userAgent, deviceId: p.ctx.deviceId };

  // 1. CSRF / login-CSRF: the state in the URL must match the cookie set when WE started the flow...
  if (!p.state || !p.cookieState || !safeEqual(p.state, p.cookieState)) {
    await recordAudit({ action: AuditAction.OAUTH_REJECTED, outcome: 'failure', meta, metadata: { provider: p.provider, reason: 'state_cookie_mismatch' } });
    throw ApiError.badRequest('OAUTH_STATE_INVALID', 'Sign-in session is invalid or expired. Please try again.');
  }
  // 2. ...and must be a live, unused state issued for this very provider.
  const record = await consumeState(p.state);
  if (!record || record.provider !== p.provider) {
    await recordAudit({ action: AuditAction.OAUTH_REJECTED, outcome: 'failure', meta, metadata: { provider: p.provider, reason: 'state_unknown_or_replayed' } });
    throw ApiError.badRequest('OAUTH_STATE_INVALID', 'Sign-in session is invalid or expired. Please try again.');
  }

  if (p.providerError) {
    throw p.providerError === 'access_denied'
      ? ApiError.badRequest('OAUTH_ACCESS_DENIED', 'Sign-in was cancelled')
      : new ApiError(502, 'OAUTH_PROVIDER_ERROR', 'The provider reported an error. Please try again.');
  }
  if (!p.code) throw ApiError.badRequest('OAUTH_CODE_MISSING', 'Missing authorization code');

  // The PKCE verifier (server-side only) proves this exchange comes from the party that started the flow.
  const profile = await client.fetchProfile({ code: p.code, codeVerifier: record.codeVerifier, redirectUri: redirectUriFor(p.provider) });

  return record.mode === 'link'
    ? linkToAuthenticatedUser(p.provider, profile, record, meta)
    : loginOrSignup(p.provider, profile, p.ctx, meta);
}

/** Verified email is mandatory to create, link or match anything by email. */
function requireVerifiedEmail(profile: OAuthProfile): string {
  if (!profile.email) {
    throw ApiError.badRequest(
      'OAUTH_EMAIL_REQUIRED',
      'We could not get a verified email from this provider. Make a verified email available to the app, or sign up with email instead.',
    );
  }
  if (!profile.emailVerified) {
    throw ApiError.badRequest('OAUTH_EMAIL_UNVERIFIED', 'The email on this account is not verified by the provider. Verify it there first, or sign up with email.');
  }
  return profile.email.toLowerCase();
}

async function loginOrSignup(provider: OAuthProviderName, profile: OAuthProfile, ctx: RequestContext, meta: EventMeta): Promise<CallbackResult> {
  // A returning user is recognised by the provider's stable id, never by email. An email that changed or
  // became private at the provider cannot lock anyone out, and cannot be used to impersonate anyone.
  const linked = await UserModel.findOne({ oauthAccounts: { $elemMatch: { provider: providerEnum(provider), providerId: profile.providerId } } });
  if (linked) {
    if (linked.status !== AccountStatus.ACTIVE) {
      await recordAudit({ action: AuditAction.OAUTH_REJECTED, outcome: 'failure', actorId: linked._id, targetUserId: linked._id, meta, metadata: { provider, reason: 'account_suspended' } });
      throw ApiError.forbidden('ACCOUNT_SUSPENDED', 'Your account is suspended');
    }
    return startSession(linked, provider, ctx, meta, false);
  }

  const email = requireVerifiedEmail(profile);
  const existing = await UserModel.findOne({ email });

  if (existing) {
    if (!existing.emailVerifiedAt) {
      // Pre-hijack defence: someone registered this address with a password but never proved they own it.
      // The provider just proved the real owner does, so the squatter's account (and password) is retired.
      await UserModel.updateOne(
        { _id: existing._id },
        { $set: { isDeleted: true, deletedAt: new Date(), deletionReason: 'superseded_by_oauth_signup' }, $inc: { tokenVersion: 1 } },
      );
      await recordAudit({ action: AuditAction.OAUTH_UNVERIFIED_ACCOUNT_SUPERSEDED, actorType: 'system', targetUserId: existing._id, meta, metadata: { provider } });
    } else {
      // Takeover defence: a verified account with this email already exists. We do NOT trust the provider's
      // claim enough to hand over that account. The owner must prove control of the mailbox first.
      return requireLinkProof(provider, profile, email, existing, meta);
    }
  }

  const user = await createOAuthUser(provider, profile, email);
  eventBus.emit('user.registered', { userId: user._id.toString(), ...meta });
  eventBus.emit('user.email_verified', { userId: user._id.toString(), ...meta });
  await recordAudit({ action: AuditAction.OAUTH_SIGNUP, actorId: user._id, targetUserId: user._id, meta, metadata: { provider } });
  return startSession(user, provider, ctx, meta, true);
}

async function startSession(user: UserDoc, provider: OAuthProviderName, ctx: RequestContext, meta: EventMeta, isNewUser: boolean): Promise<CallbackResult> {
  user.lastLoginAt = new Date();
  await user.save();
  const tokens = await issueSession(user, ctx, false);
  eventBus.emit('auth.login', { userId: user._id.toString(), sessionId: tokens.sessionId, method: `oauth:${provider}`, ...meta });
  if (!isNewUser) {
    await recordAudit({ action: AuditAction.OAUTH_LOGIN, actorId: user._id, targetUserId: user._id, sessionId: tokens.sessionId, meta, metadata: { provider } });
  }
  return { type: 'session', tokens, isNewUser };
}

/* --------------------------------------------------------------- user creation */

async function generateUsername(profile: OAuthProfile, email: string): Promise<string> {
  const seed = (profile.name?.split(/\s+/)[0] ?? email.split('@')[0] ?? 'user').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 12);
  const base = seed.length >= 3 ? seed : `${seed}user`.slice(0, 12);
  for (let i = 0; i < 8; i += 1) {
    const candidate = `${base}_${randomInt(1000, 10000)}`;
    if (!(await UserModel.exists({ username: candidate }))) return candidate;
  }
  return `${base}_${randomToken(4).toLowerCase().replace(/[^a-z0-9]/g, '0')}`.slice(0, 20);
}

async function createOAuthUser(provider: OAuthProviderName, profile: OAuthProfile, email: string): Promise<UserDoc> {
  const fullName = (profile.name ?? email.split('@')[0] ?? 'New user').slice(0, 80).padEnd(2, ' ').trim() || 'New user';
  try {
    return await UserModel.create({
      fullName,
      username: await generateUsername(profile, email),
      email,
      emailVerifiedAt: new Date(), // the provider verified it, and we required that
      oauthAccounts: [{ provider: providerEnum(provider), providerId: profile.providerId, email, linkedAt: new Date() }],
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      throw ApiError.conflict('OAUTH_ACCOUNT_CONFLICT', 'An account with these details was just created. Please try signing in again.');
    }
    throw err;
  }
}

/* ------------------------------------------------- link proof (existing account) */

const otpIdentifier = (t: LinkTicket) => `${t.userId}:${t.provider}:${t.providerId}`;

async function sendLinkCode(t: LinkTicket, user: Pick<UserDoc, 'email' | 'fullName'>): Promise<void> {
  const code = await issueOtp('oauth_link', otpIdentifier(t));
  const label = getProvider(t.provider).label;
  deliverInBackground(() => emailProvider.sendOAuthLinkOtp(user.email, user.fullName, label, code, OTP.TTL_SECONDS / 60));
}

async function requireLinkProof(provider: OAuthProviderName, profile: OAuthProfile, email: string, existing: UserDoc, meta: EventMeta): Promise<CallbackResult> {
  const already = existing.oauthAccounts.find((a) => a.provider === providerEnum(provider));
  if (already) {
    // They already linked a *different* identity from this provider. Never let a second one in by email.
    await recordAudit({ action: AuditAction.OAUTH_REJECTED, outcome: 'failure', targetUserId: existing._id, meta, metadata: { provider, reason: 'different_identity_already_linked' } });
    throw ApiError.conflict('OAUTH_PROVIDER_CONFLICT', `This email already has a different ${getProvider(provider).label} account linked. Sign in with that one.`);
  }

  const ticketPayload: LinkTicket = { provider, providerId: profile.providerId, providerEmail: email, userId: existing._id.toString() };
  const ticket = randomToken(32);
  await redis.set(ticketKey(ticket), JSON.stringify(ticketPayload), 'EX', TICKET_TTL_SECONDS);

  try {
    await sendLinkCode(ticketPayload, existing);
  } catch (err) {
    if (!(err instanceof ApiError)) throw err; // resend cooldown: a code was just sent, the ticket is still usable
  }

  await recordAudit({ action: AuditAction.OAUTH_LINK_REQUESTED, actorType: 'anonymous', targetUserId: existing._id, meta, metadata: { provider } });
  return { type: 'link_required', ticket, maskedEmail: maskEmail(existing.email) };
}

async function peekTicket(ticket: string): Promise<LinkTicket> {
  const raw = await redis.get(ticketKey(ticket));
  if (!raw) throw ApiError.badRequest('OAUTH_LINK_TICKET_INVALID', 'This link request has expired. Please sign in with the provider again.');
  return JSON.parse(raw) as LinkTicket;
}

export async function resendLinkCode(ticket: string): Promise<{ maskedEmail: string }> {
  const t = await peekTicket(ticket);
  const user = await UserModel.findById(t.userId).select('email fullName status');
  if (!user || user.status !== AccountStatus.ACTIVE) throw ApiError.badRequest('OAUTH_LINK_TICKET_INVALID', 'This link request is no longer valid.');
  await sendLinkCode(t, user); // OTP cooldown / hourly cap errors propagate as 429
  return { maskedEmail: maskEmail(user.email) };
}

/** Completes the link after the owner proves they control the account's mailbox, then signs them in. */
export async function confirmLink(ticket: string, code: string, ctx: RequestContext): Promise<{ tokens: TokenPair; user: ReturnType<typeof toAuthUser> }> {
  const meta: EventMeta = { ip: ctx.ip, userAgent: ctx.userAgent, deviceId: ctx.deviceId };
  const t = await peekTicket(ticket);

  const user = await UserModel.findById(t.userId);
  if (!user || user.status !== AccountStatus.ACTIVE) throw ApiError.badRequest('OAUTH_LINK_TICKET_INVALID', 'This link request is no longer valid.');

  await verifyOtp('oauth_link', otpIdentifier(t), code); // wrong guesses are counted; 5 strikes burn the code
  if ((await redis.del(ticketKey(ticket))) !== 1) throw ApiError.badRequest('OAUTH_LINK_TICKET_INVALID', 'This link request has already been used.');

  await attachIdentity(user._id, t.provider, t.providerId, t.providerEmail);
  await recordAudit({ action: AuditAction.OAUTH_LINK, actorId: user._id, targetUserId: user._id, meta, metadata: { provider: t.provider, via: 'email_otp_proof' } });

  const result = await startSession(user, t.provider, ctx, meta, false);
  if (result.type !== 'session') throw new Error('unreachable');
  return { tokens: result.tokens, user: toAuthUser(user.toObject()) };
}

/* ------------------------------------------------------ authenticated linking */

async function attachIdentity(userId: Types.ObjectId, provider: OAuthProviderName, providerId: string, email: string): Promise<void> {
  try {
    const res = await UserModel.updateOne(
      { _id: userId, 'oauthAccounts.provider': { $ne: providerEnum(provider) } },
      { $push: { oauthAccounts: { provider: providerEnum(provider), providerId, email, linkedAt: new Date() } } },
    );
    if (res.modifiedCount !== 1) throw ApiError.conflict('OAUTH_PROVIDER_ALREADY_LINKED', `A ${getProvider(provider).label} account is already linked`);
  } catch (err) {
    // The unique (provider, providerId) index is the final guard if two accounts race for one identity.
    if ((err as { code?: number }).code === 11000) throw ApiError.conflict('OAUTH_IDENTITY_TAKEN', 'This account is already linked to another user');
    throw err;
  }
}

async function linkToAuthenticatedUser(provider: OAuthProviderName, profile: OAuthProfile, record: StateRecord, meta: EventMeta): Promise<CallbackResult> {
  const user = record.userId ? await UserModel.findById(record.userId) : null;
  if (!user || user.status !== AccountStatus.ACTIVE || !user.emailVerifiedAt) {
    throw ApiError.badRequest('OAUTH_STATE_INVALID', 'Sign-in session is invalid or expired. Please try again.');
  }

  const email = requireVerifiedEmail(profile); // an unverified provider email can never be linked

  const owner = await UserModel.findOne({ oauthAccounts: { $elemMatch: { provider: providerEnum(provider), providerId: profile.providerId } } }).select('_id');
  if (owner && !owner._id.equals(user._id)) {
    await recordAudit({ action: AuditAction.OAUTH_REJECTED, outcome: 'failure', actorId: user._id, targetUserId: owner._id, meta, metadata: { provider, reason: 'identity_belongs_to_another_account' } });
    throw ApiError.conflict('OAUTH_IDENTITY_TAKEN', 'This account is already linked to another user');
  }
  if (!owner) await attachIdentity(user._id, provider, profile.providerId, email);

  await recordAudit({ action: AuditAction.OAUTH_LINK, actorId: user._id, targetUserId: user._id, meta, metadata: { provider, via: 'authenticated_session' } });
  return { type: 'linked' };
}

/* ------------------------------------------------------------ list / unlink */

export async function listLinked(userId: string) {
  const user = await UserModel.findById(userId).select('+passwordHash oauthAccounts').lean();
  if (!user) throw ApiError.notFound('USER_NOT_FOUND', 'Account not found');
  return {
    hasPassword: !!user.passwordHash,
    providers: user.oauthAccounts.map((a) => ({ provider: a.provider, email: a.email, linkedAt: a.linkedAt })),
  };
}

export async function unlink(userId: string, provider: OAuthProviderName, meta: EventMeta): Promise<void> {
  const user = await UserModel.findById(userId).select('+passwordHash oauthAccounts');
  if (!user) throw ApiError.notFound('USER_NOT_FOUND', 'Account not found');

  if (!user.oauthAccounts.some((a) => a.provider === providerEnum(provider))) {
    throw ApiError.notFound('OAUTH_NOT_LINKED', 'This provider is not linked to your account');
  }
  const loginMethods = (user.passwordHash ? 1 : 0) + user.oauthAccounts.length;
  if (loginMethods <= 1) {
    throw ApiError.badRequest('LAST_LOGIN_METHOD', 'This is your only way to sign in. Set a password or link another account first.');
  }

  await UserModel.updateOne({ _id: user._id }, { $pull: { oauthAccounts: { provider: providerEnum(provider) } } });
  await recordAudit({ action: AuditAction.OAUTH_UNLINK, actorId: user._id, targetUserId: user._id, meta, metadata: { provider } });
}
