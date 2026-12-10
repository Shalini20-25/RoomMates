import type { CookieOptions, Response } from 'express';
import { isProd } from '@/config/env';
import { DEVICE_COOKIE, OAUTH_STATE_COOKIE, REFRESH_COOKIE } from '@/modules/auth/auth.constants';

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

export const OAUTH_COOKIE_PATH = `${API_AUTH_PATH}/oauth`;

/** Binds an OAuth round-trip to the browser that started it (defeats login CSRF). Lax: the callback is a top-level GET. */
export function setOAuthStateCookie(res: Response, state: string): void {
  res.cookie(OAUTH_STATE_COOKIE, state, { ...base, path: OAUTH_COOKIE_PATH, maxAge: 10 * 60 * 1000 });
}

export function clearOAuthStateCookie(res: Response): void {
  res.clearCookie(OAUTH_STATE_COOKIE, { ...base, path: OAUTH_COOKIE_PATH });
}
