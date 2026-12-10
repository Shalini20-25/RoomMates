import { createHash } from 'node:crypto';
import axios from 'axios';

export interface GoogleIdentity {
  sub: string;
  email?: string;
  email_verified?: boolean | string;
  name?: string;
  picture?: string;
}

export interface GithubEmailEntry {
  email: string;
  primary: boolean;
  verified: boolean;
}

export interface GithubIdentity {
  id: number;
  login: string;
  name?: string | null;
  publicEmail?: string | null;
  /** Response of GET /user/emails; 'forbidden' simulates a missing `user:email` scope. */
  emails?: GithubEmailEntry[] | 'forbidden';
}

type Provider = 'google' | 'github';
interface IssuedCode {
  provider: Provider;
  identity: GoogleIdentity | GithubIdentity;
  /** The PKCE challenge the authorization request carried. The "provider" enforces it, as a real one does. */
  challenge: string;
}

const s256 = (verifier: string) => createHash('sha256').update(verifier).digest('base64url');
const grantError = () => Object.assign(new Error('invalid_grant'), { response: { status: 400, data: { error: 'invalid_grant' } } });

/** A scripted Google + GitHub: issues one-time codes, enforces PKCE, serves userinfo. */
export const world = {
  codes: new Map<string, IssuedCode>(),
  tokens: new Map<string, IssuedCode>(),
  tokenRequests: [] as Record<string, string>[],
  counter: 0,

  issueCode(provider: Provider, identity: GoogleIdentity | GithubIdentity, challenge: string): string {
    this.counter += 1;
    const code = `code_${this.counter}_${provider}`;
    this.codes.set(code, { provider, identity, challenge });
    return code;
  },

  reset(): void {
    this.codes.clear();
    this.tokens.clear();
    this.tokenRequests = [];
    this.counter = 0;
  },

  install(): void {
    this.reset();

    (axios.post as unknown as jest.Mock).mockImplementation(async (url: string, body: unknown) => {
      const params = typeof body === 'string' ? Object.fromEntries(new URLSearchParams(body)) : { ...(body as Record<string, string>) };
      this.tokenRequests.push({ url, ...params });

      const issued = this.codes.get(params.code ?? '');
      const isGithub = url.includes('github.com');
      // Codes are single-use; an unknown or replayed code is an error (GitHub signals it with HTTP 200 + `error`).
      if (!issued) {
        if (isGithub) return { data: { error: 'bad_verification_code' } };
        throw grantError();
      }
      this.codes.delete(params.code as string);

      if (!params.code_verifier || s256(params.code_verifier) !== issued.challenge) {
        if (isGithub) return { data: { error: 'bad_verification_code' } };
        throw grantError();
      }
      const accessToken = `at_${params.code}`;
      this.tokens.set(accessToken, issued);
      return { data: { access_token: accessToken, token_type: 'bearer' } };
    });

    (axios.get as unknown as jest.Mock).mockImplementation(async (url: string, config?: { headers?: Record<string, string> }) => {
      const token = config?.headers?.Authorization?.replace('Bearer ', '') ?? '';
      const issued = this.tokens.get(token);
      if (!issued) throw Object.assign(new Error('401'), { response: { status: 401 } });

      if (url.includes('openidconnect.googleapis.com')) return { data: issued.identity };

      const gh = issued.identity as GithubIdentity;
      if (url.endsWith('/user/emails')) {
        if (gh.emails === 'forbidden') throw Object.assign(new Error('403'), { response: { status: 403 } });
        return { data: gh.emails ?? [] };
      }
      return { data: { id: gh.id, login: gh.login, name: gh.name ?? null, email: gh.publicEmail ?? null, avatar_url: 'https://avatars.example/x.png' } };
    });
  },
};

let n = 0;
export const google = (o: Partial<GoogleIdentity> = {}): GoogleIdentity => {
  n += 1;
  return { sub: `google-sub-${n}`, email: `guser${n}@example.com`, email_verified: true, name: 'Gina Google', ...o };
};

export const github = (o: Partial<GithubIdentity> = {}): GithubIdentity => {
  n += 1;
  const email = `ghuser${n}@example.com`;
  return { id: 5000 + n, login: `ghuser${n}`, name: 'Hugh Hub', publicEmail: null, emails: [{ email, primary: true, verified: true }], ...o };
};

export const s256Of = s256;
