import type { Request, RequestHandler, Response } from 'express';
import { env } from '@/config/env';
import { requireAuth } from '@/middlewares/authenticate';
import { ApiError } from '@/utils/ApiError';
import { asyncHandler } from '@/utils/asyncHandler';
import { clearOAuthStateCookie, setOAuthStateCookie, setRefreshCookie } from '@/utils/cookies';
import { OAUTH_STATE_COOKIE } from '../auth.constants';
import { contextOf, metaOf, sessionPayload } from '../auth.controller';
import * as oauth from './oauth.service';
import type { OAuthProviderName } from './oauth.providers';

const providerOf = (req: Request) => req.params.provider as OAuthProviderName;

/**
 * Where the browser lands after the provider round-trip. Fixed to CLIENT_URL (no caller-supplied
 * redirect, so no open redirect). Only a status and error code go in the query string; a link ticket
 * goes in the fragment, which browsers don't send to servers or leak via Referer. Tokens never appear here.
 */
function clientRedirect(res: Response, status: string, opts: { code?: string; fragment?: Record<string, string>; extra?: Record<string, string> } = {}): void {
  const url = new URL('/oauth/callback', env.CLIENT_URL);
  url.searchParams.set('status', status);
  if (opts.code) url.searchParams.set('code', opts.code);
  for (const [k, v] of Object.entries(opts.extra ?? {})) url.searchParams.set(k, v);
  if (opts.fragment) url.hash = new URLSearchParams(opts.fragment).toString();
  res.redirect(302, url.toString());
}

/** Login / signup entry point: sends the browser to the provider. */
export const start: RequestHandler = asyncHandler(async (req, res) => {
  const { url, state } = await oauth.startAuthorization({ provider: providerOf(req), mode: 'login' });
  setOAuthStateCookie(res, state);
  res.redirect(302, url);
});

/** Link entry point for a logged-in user. Returns the URL (a redirect can't carry the Bearer token). */
export const startLink: RequestHandler = asyncHandler(async (req, res) => {
  const auth = requireAuth(req);
  const { url, state } = await oauth.startAuthorization({ provider: providerOf(req), mode: 'link', userId: auth.userId });
  setOAuthStateCookie(res, state);
  res.json({ data: { authorizationUrl: url } });
});

export const callback: RequestHandler = async (req, res) => {
  const q = req.query as Record<string, unknown>;
  const text = (v: unknown) => (typeof v === 'string' && v.length <= 2048 ? v : undefined);

  try {
    const result = await oauth.handleCallback({
      provider: providerOf(req),
      code: text(q.code),
      state: text(q.state),
      providerError: text(q.error),
      cookieState: req.cookies?.[OAUTH_STATE_COOKIE] as string | undefined,
      ctx: contextOf(req, res),
    });
    clearOAuthStateCookie(res);

    if (result.type === 'session') {
      setRefreshCookie(res, result.tokens.refreshToken, result.tokens.refreshExpiresAt);
      return clientRedirect(res, 'success', { extra: { new: result.isNewUser ? '1' : '0' } });
    }
    if (result.type === 'linked') return clientRedirect(res, 'linked');
    return clientRedirect(res, 'link_required', { fragment: { ticket: result.ticket, email: result.maskedEmail } });
  } catch (err) {
    clearOAuthStateCookie(res);
    if (err instanceof ApiError) return clientRedirect(res, 'error', { code: err.code });
    console.error('[oauth] callback failed:', err);
    return clientRedirect(res, 'error', { code: 'OAUTH_FAILED' });
  }
};

export const confirmLink: RequestHandler = asyncHandler(async (req, res) => {
  const { ticket, code } = req.body as { ticket: string; code: string };
  const { tokens, user } = await oauth.confirmLink(ticket, code, contextOf(req, res));
  res.json({ data: { user, ...sessionPayload(res, tokens) } });
});

export const resendLink: RequestHandler = asyncHandler(async (req, res) => {
  const result = await oauth.resendLinkCode((req.body as { ticket: string }).ticket);
  res.json({ data: { message: `A new code was sent to ${result.maskedEmail}` } });
});

export const accounts: RequestHandler = asyncHandler(async (req, res) => {
  res.json({ data: await oauth.listLinked(requireAuth(req).userId) });
});

export const unlink: RequestHandler = asyncHandler(async (req, res) => {
  await oauth.unlink(requireAuth(req).userId, providerOf(req), metaOf(req));
  res.json({ data: { message: 'Account unlinked' } });
});
