import type { Response } from 'supertest';
import { BASE, type Device } from './helpers';
import { world, type GithubIdentity, type GoogleIdentity } from './oauthWorld';

type Provider = 'google' | 'github';
export interface Flow {
  state: string;
  challenge: string;
  url: URL;
  res: Response;
}

/** Step 1: the browser hits our entry point and is redirected to the provider. */
export async function begin(device: Device, provider: Provider): Promise<Flow> {
  const res = await device.get(`${BASE}/oauth/${provider}`).expect(302);
  const url = new URL(res.headers.location as string);
  return { state: url.searchParams.get('state') as string, challenge: url.searchParams.get('code_challenge') as string, url, res };
}

/** Step 2: the provider authenticates the person and sends the browser back with a code. */
export function callback(device: Device, provider: Provider, identity: GoogleIdentity | GithubIdentity, flow: Pick<Flow, 'state' | 'challenge'>) {
  const code = world.issueCode(provider, identity, flow.challenge);
  return device.get(`${BASE}/oauth/${provider}/callback`).query({ code, state: flow.state });
}

export interface Landing {
  status: string | null;
  code: string | null;
  isNew: string | null;
  fragment: URLSearchParams;
  url: URL;
}

/** Where the callback sent the browser. Always a redirect to CLIENT_URL, never JSON. */
export function landing(res: Response): Landing {
  expect(res.status).toBe(302);
  const url = new URL(res.headers.location as string);
  expect(url.origin).toBe('http://localhost:3000');
  expect(url.pathname).toBe('/oauth/callback');
  return {
    status: url.searchParams.get('status'),
    code: url.searchParams.get('code'),
    isNew: url.searchParams.get('new'),
    fragment: new URLSearchParams(url.hash.replace(/^#/, '')),
    url,
  };
}

/** The whole happy-path round trip on one device. */
export async function oauthLogin(device: Device, provider: Provider, identity: GoogleIdentity | GithubIdentity): Promise<Landing> {
  const flow = await begin(device, provider);
  return landing(await callback(device, provider, identity, flow));
}
