import axios from 'axios';
import { env } from '@/config/env';
import { ApiError } from '@/utils/ApiError';

export type OAuthProviderName = 'google' | 'github';
export const OAUTH_PROVIDERS: readonly OAuthProviderName[] = ['google', 'github'];

export interface OAuthProfile {
  /** Stable provider-side user id (Google `sub`, GitHub numeric id). The ONLY value used to recognise a returning user. */
  providerId: string;
  /** A candidate email. Only trustworthy when `emailVerified` is true. */
  email?: string;
  emailVerified: boolean;
  name?: string;
  avatarUrl?: string;
}

export interface OAuthProviderClient {
  name: OAuthProviderName;
  label: string;
  isEnabled(): boolean;
  buildAuthorizationUrl(args: { state: string; codeChallenge: string; redirectUri: string }): string;
  fetchProfile(args: { code: string; codeVerifier: string; redirectUri: string }): Promise<OAuthProfile>;
}

const TIMEOUT_MS = 8000;
const providerError = (cause?: unknown) => {
  if (cause) console.error('[oauth] provider call failed:', (cause as Error)?.message ?? cause);
  return new ApiError(502, 'OAUTH_PROVIDER_ERROR', 'Could not complete sign-in with the provider. Please try again.');
};

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/* ------------------------------------------------------------------ Google */

const google: OAuthProviderClient = {
  name: 'google',
  label: 'Google',
  isEnabled: () => !!env.GOOGLE_CLIENT_ID && !!env.GOOGLE_CLIENT_SECRET,

  buildAuthorizationUrl({ state, codeChallenge, redirectUri }) {
    const q = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID ?? '',
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    });
    return `https://accounts.google.com/o/oauth2/v2/auth?${q.toString()}`;
  },

  async fetchProfile({ code, codeVerifier, redirectUri }) {
    try {
      const token = await axios.post(
        'https://oauth2.googleapis.com/token',
        new URLSearchParams({
          code,
          client_id: env.GOOGLE_CLIENT_ID ?? '',
          client_secret: env.GOOGLE_CLIENT_SECRET ?? '',
          redirect_uri: redirectUri,
          grant_type: 'authorization_code',
          code_verifier: codeVerifier,
        }).toString(),
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: TIMEOUT_MS },
      );
      const accessToken = str(token.data?.access_token);
      if (!accessToken) throw new Error('no access_token');

      const info = await axios.get('https://openidconnect.googleapis.com/v1/userinfo', {
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: TIMEOUT_MS,
      });
      const sub = str(info.data?.sub);
      if (!sub) throw new Error('no sub');

      // Google returns a boolean, but some proxies/older flows serialise it as a string.
      const verified = info.data?.email_verified === true || info.data?.email_verified === 'true';
      return {
        providerId: sub,
        email: str(info.data?.email)?.toLowerCase(),
        emailVerified: verified,
        name: str(info.data?.name),
        avatarUrl: str(info.data?.picture),
      };
    } catch (err) {
      throw providerError(err);
    }
  },
};

/* ------------------------------------------------------------------ GitHub */

interface GithubEmail {
  email?: unknown;
  primary?: unknown;
  verified?: unknown;
}

const isNoReply = (email: string) => /@users\.noreply\.github\.com$/i.test(email);

/**
 * GitHub's `/user` email is whatever the user chose to make public (often null, and not a proof of anything).
 * The only trustworthy source is `/user/emails`, and only entries GitHub marks `verified`.
 * Verified, real (non no-reply) addresses are preferred, primary first.
 */
export function pickGithubEmail(entries: GithubEmail[]): { email?: string; verified: boolean } {
  const usable = entries
    .filter((e): e is { email: string; primary?: unknown; verified?: unknown } => typeof e.email === 'string' && !!e.email)
    .map((e) => ({ email: e.email.trim().toLowerCase(), primary: e.primary === true, verified: e.verified === true }))
    .filter((e) => !isNoReply(e.email));

  const byPrimary = (a: { primary: boolean }, b: { primary: boolean }) => Number(b.primary) - Number(a.primary);
  const verified = usable.filter((e) => e.verified).sort(byPrimary)[0];
  if (verified) return { email: verified.email, verified: true };

  const unverified = usable.sort(byPrimary)[0];
  return unverified ? { email: unverified.email, verified: false } : { verified: false };
}

const githubHeaders = (accessToken: string) => ({
  Authorization: `Bearer ${accessToken}`,
  Accept: 'application/vnd.github+json',
  'User-Agent': 'roommates-api',
});

const github: OAuthProviderClient = {
  name: 'github',
  label: 'GitHub',
  isEnabled: () => !!env.GITHUB_CLIENT_ID && !!env.GITHUB_CLIENT_SECRET,

  buildAuthorizationUrl({ state, codeChallenge, redirectUri }) {
    const q = new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID ?? '',
      redirect_uri: redirectUri,
      scope: 'read:user user:email',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      allow_signup: 'true',
    });
    return `https://github.com/login/oauth/authorize?${q.toString()}`;
  },

  async fetchProfile({ code, codeVerifier, redirectUri }) {
    try {
      const token = await axios.post(
        'https://github.com/login/oauth/access_token',
        {
          client_id: env.GITHUB_CLIENT_ID,
          client_secret: env.GITHUB_CLIENT_SECRET,
          code,
          redirect_uri: redirectUri,
          code_verifier: codeVerifier,
        },
        { headers: { Accept: 'application/json' }, timeout: TIMEOUT_MS },
      );
      // GitHub reports failures with HTTP 200 and an `error` field.
      const accessToken = token.data?.error ? undefined : str(token.data?.access_token);
      if (!accessToken) throw new Error(`token exchange failed: ${String(token.data?.error ?? 'no access_token')}`);

      const user = await axios.get('https://api.github.com/user', { headers: githubHeaders(accessToken), timeout: TIMEOUT_MS });
      const id = user.data?.id;
      if (typeof id !== 'number' && typeof id !== 'string') throw new Error('no id');

      // Missing `user:email` scope, a revoked grant or a GitHub outage must degrade to "no usable email",
      // never to trusting the profile's public email.
      let entries: GithubEmail[] = [];
      try {
        const res = await axios.get('https://api.github.com/user/emails', { headers: githubHeaders(accessToken), timeout: TIMEOUT_MS });
        if (Array.isArray(res.data)) entries = res.data as GithubEmail[];
      } catch {
        entries = [];
      }
      const picked = pickGithubEmail(entries);

      return {
        providerId: String(id),
        email: picked.email,
        emailVerified: picked.verified,
        name: str(user.data?.name) ?? str(user.data?.login),
        avatarUrl: str(user.data?.avatar_url),
      };
    } catch (err) {
      throw providerError(err);
    }
  },
};

const CLIENTS: Record<OAuthProviderName, OAuthProviderClient> = { google, github };

export const getProvider = (name: OAuthProviderName): OAuthProviderClient => CLIENTS[name];

export const redirectUriFor = (name: OAuthProviderName): string =>
  `${env.API_PUBLIC_URL.replace(/\/$/, '')}/api/v1/auth/oauth/${name}/callback`;
