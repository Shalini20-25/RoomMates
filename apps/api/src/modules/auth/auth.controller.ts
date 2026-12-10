import type { Request, RequestHandler, Response } from 'express';
import type { EventMeta } from '@/core/events';
import { requireAuth } from '@/middlewares/authenticate';
import { ApiError } from '@/utils/ApiError';
import { asyncHandler } from '@/utils/asyncHandler';
import { clearRefreshCookie, setDeviceCookie, setRefreshCookie } from '@/utils/cookies';
import { DEVICE_COOKIE, REFRESH_COOKIE } from './auth.constants';
import * as authService from './auth.service';
import { resolveDeviceId, type RequestContext } from './device';
import { listSessions, revokeSessionById } from './session.service';
import type { TokenPair } from './token.service';

/** Builds the device/IP context for a request, minting a device cookie on first contact. */
export function contextOf(req: Request, res: Response): RequestContext {
  const candidate = (req.cookies?.[DEVICE_COOKIE] as string | undefined) ?? req.header('x-device-id');
  const { deviceId } = resolveDeviceId(candidate);
  if (deviceId !== candidate || !req.cookies?.[DEVICE_COOKIE]) setDeviceCookie(res, deviceId);
  return { ip: req.ip ?? 'unknown', userAgent: req.get('user-agent') ?? '', deviceId };
}

/** Read-only request context for audit/events (never sets cookies). */
export function metaOf(req: Request): EventMeta {
  return { ip: req.ip ?? 'unknown', userAgent: req.get('user-agent') ?? '', deviceId: req.cookies?.[DEVICE_COOKIE] as string | undefined };
}

/** The refresh token only ever travels in an httpOnly cookie; the body carries the access token. */
export function sessionPayload(res: Response, tokens: TokenPair) {
  setRefreshCookie(res, tokens.refreshToken, tokens.refreshExpiresAt);
  return { accessToken: tokens.accessToken, expiresIn: tokens.accessExpiresIn, sessionId: tokens.sessionId };
}

export const signup: RequestHandler = asyncHandler(async (req, res) => {
  const result = await authService.signup(req.body, metaOf(req));
  res.status(201).json({ data: result });
});

export const verifyEmail: RequestHandler = asyncHandler(async (req, res) => {
  const { email, code } = req.body as { email: string; code: string };
  const { user, tokens } = await authService.verifyEmail(email, code, contextOf(req, res));
  res.json({ data: { user, ...sessionPayload(res, tokens) } });
});

export const resendEmailOtp: RequestHandler = asyncHandler(async (req, res) => {
  await authService.resendEmailOtp((req.body as { email: string }).email);
  res.json({ data: { message: 'If the account exists and is unverified, a new code has been sent.' } });
});

export const login: RequestHandler = asyncHandler(async (req, res) => {
  const { user, tokens } = await authService.login(req.body, contextOf(req, res));
  res.json({ data: { user, ...sessionPayload(res, tokens) } });
});

export const refresh: RequestHandler = asyncHandler(async (req, res) => {
  const raw = req.cookies?.[REFRESH_COOKIE] as string | undefined;
  if (!raw) throw ApiError.unauthorized('REFRESH_MISSING', 'No refresh token');
  try {
    const tokens = await authService.refreshToken(raw, contextOf(req, res));
    res.json({ data: sessionPayload(res, tokens) });
  } catch (err) {
    clearRefreshCookie(res); // a rejected refresh token is useless; don't keep resending it
    throw err;
  }
});

export const logout: RequestHandler = asyncHandler(async (req, res) => {
  const auth = requireAuth(req);
  await authService.logout(auth.sessionId, { userId: auth.userId, ...metaOf(req) });
  clearRefreshCookie(res);
  res.json({ data: { message: 'Logged out' } });
});

export const logoutAll: RequestHandler = asyncHandler(async (req, res) => {
  const auth = requireAuth(req);
  const { keepCurrent } = req.body as { keepCurrent: boolean };
  await authService.logoutAllDevices(auth.userId, auth.sessionId, keepCurrent, metaOf(req));
  if (!keepCurrent) clearRefreshCookie(res);
  res.json({ data: { message: keepCurrent ? 'Logged out of all other devices' : 'Logged out of all devices' } });
});

export const sendPhoneOtp: RequestHandler = asyncHandler(async (req, res) => {
  const auth = requireAuth(req);
  const result = await authService.sendPhoneOtp(auth.userId, (req.body as { phone?: string }).phone);
  res.json({ data: result });
});

export const verifyPhone: RequestHandler = asyncHandler(async (req, res) => {
  const auth = requireAuth(req);
  const user = await authService.verifyPhoneOtp(auth.userId, (req.body as { code: string }).code, metaOf(req));
  res.json({ data: { user } });
});

export const forgotPassword: RequestHandler = asyncHandler(async (req, res) => {
  await authService.forgotPassword((req.body as { email: string }).email, metaOf(req));
  res.json({ data: { message: 'If an account exists for this email, a reset code has been sent.' } });
});

export const resetPassword: RequestHandler = asyncHandler(async (req, res) => {
  await authService.resetPassword(req.body, metaOf(req));
  res.json({ data: { message: 'Password updated. Please log in with your new password.' } });
});

export const changePassword: RequestHandler = asyncHandler(async (req, res) => {
  const auth = requireAuth(req);
  await authService.changePassword(auth.userId, auth.sessionId, req.body, metaOf(req));
  res.json({ data: { message: 'Password changed. Other devices have been logged out.' } });
});

export const me: RequestHandler = asyncHandler(async (req, res) => {
  res.json({ data: { user: await authService.getMe(requireAuth(req).userId) } });
});

export const sessions: RequestHandler = asyncHandler(async (req, res) => {
  const auth = requireAuth(req);
  res.json({ data: { sessions: await listSessions(auth.userId, auth.sessionId) } });
});

export const revokeSession: RequestHandler = asyncHandler(async (req, res) => {
  const auth = requireAuth(req);
  await revokeSessionById(auth.userId, String(req.params.id));
  res.json({ data: { message: 'Session revoked' } });
});
