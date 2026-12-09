import type { CookieOptions, Response } from 'express';
import { isProd } from '@/config/env';
import { DEVICE_COOKIE, REFRESH_COOKIE } from '@/modules/auth/auth.constants';

export const API_AUTH_PATH = '/api/v1/auth';

const base: CookieOptions = {
  httpOnly: true,
  secure: isProd,
  sameSite: 'lax',
};

/** Refresh cookie is scoped to the auth routes only, so it is never sent with ordinary API calls. */
export function setRefreshCookie(res: Response, token: string, expiresAt: Date): void {
  res.cookie(REFRESH_COOKIE, token, { ...base, path: API_AUTH_PATH, maxAge: Math.max(expiresAt.getTime() - Date.now(), 0) });
}

export function clearRefreshCookie(res: Response): void {
  res.clearCookie(REFRESH_COOKIE, { ...base, path: API_AUTH_PATH });
}

export function setDeviceCookie(res: Response, deviceId: string): void {
  res.cookie(DEVICE_COOKIE, deviceId, { ...base, path: '/', maxAge: 365 * 24 * 60 * 60 * 1000 });
}
