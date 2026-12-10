import mongoose from 'mongoose';
import request from 'supertest';
import { redis } from '@/config/redis';
import { emailProvider } from '@/providers/email/email.provider';
import { SessionModel } from '@/modules/auth/session.model';
import { pickGithubEmail } from '@/modules/auth/oauth/oauth.providers';
import { AccountStatus, UserModel } from '@/modules/users/user.model';
import {
  BASE, app, bearer, clearOtpCooldowns, cookieLine, cookieValue, newDevice, registerVerifiedUser, userData,
} from './helpers';
import { begin, callback, landing, oauthLogin } from './oauthHelpers';
import { github, google, s256Of, world } from './oauthWorld';

const linkMail = jest.mocked(emailProvider.sendOAuthLinkOtp);
const linkCode = () => {
  const call = linkMail.mock.calls.at(-1);
  if (!call) throw new Error('No link code email was sent');
  return call[3] as string;
};

beforeEach(() => {
  world.install();
  jest.spyOn(console, 'error').mockImplementation(() => undefined); // provider failures are logged by design
});

afterEach(() => jest.restoreAllMocks());

/** After a successful callback the browser holds the refresh cookie; this is what the SPA does next. */
async function accessTokenFor(device: ReturnType<typeof newDevice>): Promise<string> {
  const res = await device.post(`${BASE}/refresh`).expect(200);
  return res.body.data.accessToken as string;
}

describe('OAuth entry point', () => {
  it('redirects to Google with state, PKCE (S256) and the exact callback URI', async () => {
    const { url } = await begin(newDevice(), 'google');
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('client_id')).toBe('google-client-id');
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:4000/api/v1/auth/oauth/google/callback');
    expect(url.searchParams.get('scope')).toBe('openid email profile');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get('state')).toHaveLength(43);
  });

  it('redirects to GitHub with the email scope and PKCE', async () => {
    const { url } = await begin(newDevice(), 'github');
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(url.searchParams.get('scope')).toBe('read:user user:email');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('binds the flow to the browser with an httpOnly state cookie', async () => {
    const flow = await begin(newDevice(), 'google');
    const line = cookieLine(flow.res, 'rm_oauth_state')!;
    expect(line).toMatch(/HttpOnly/i);
    expect(line).toMatch(/Path=\/api\/v1\/auth\/oauth/);
    expect(line).toMatch(/SameSite=Lax/i);
    expect(line).toMatch(/Max-Age=600/);
    expect(cookieValue(flow.res, 'rm_oauth_state')).toBe(flow.state);
  });

  it('stores only a hash of the state in Redis, and keeps the PKCE verifier server-side', async () => {
    const flow = await begin(newDevice(), 'google');
    const keys = await redis.keys('oauth:state:*');
    expect(keys).toHaveLength(1);
    expect(keys[0]).not.toContain(flow.state);

    const stored = JSON.parse((await redis.get(keys[0] as string)) as string);
    expect(JSON.stringify(stored)).not.toContain(flow.state);
    expect(s256Of(stored.codeVerifier)).toBe(flow.challenge); // challenge in the URL is derived from the secret verifier
    expect(flow.url.toString()).not.toContain(stored.codeVerifier);
    expect(await redis.ttl(keys[0] as string)).toBeLessThanOrEqual(600);
  });

  it('rejects unknown providers', async () => {
    await request(app).get(`${BASE}/oauth/facebook`).expect(422);
    await request(app).get(`${BASE}/oauth/accounts-typo`).expect(422);
  });

  it('is rate limited per IP', async () => {
    for (let i = 0; i < 20; i += 1) await newDevice().get(`${BASE}/oauth/google`).expect(302);
    const res = await newDevice().get(`${BASE}/oauth/google`).expect(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
  });
});

describe('Google login and signup', () => {
  it('creates a verified, password-less account and signs the user in', async () => {
    const device = newDevice();
    const identity = google({ email: 'New.Person@Example.com', name: 'New Person' });
    const flow = await begin(device, 'google');
    const res = await callback(device, 'google', identity, flow);
    const l = landing(res);

    expect(l).toMatchObject({ status: 'success', isNew: '1' });
    expect(cookieLine(res, 'rm_refresh')).toMatch(/HttpOnly/i);
    expect(res.headers.location).not.toMatch(/token|access|refresh/i); // nothing secret travels in the URL

    const user = await UserModel.findOne({ email: 'new.person@example.com' }).select('+passwordHash');
    expect(user?.passwordHash).toBeUndefined();
    expect(user?.emailVerifiedAt).toBeInstanceOf(Date);
    expect(user?.fullName).toBe('New Person');
    expect(user?.username).toMatch(/^[a-z0-9_]{3,20}$/);
    expect(user?.role).toBe('seeker');
    expect(user?.oauthAccounts).toEqual([expect.objectContaining({ provider: 'google', providerId: identity.sub, email: 'new.person@example.com' })]);

    const token = await accessTokenFor(device);
    const me = await device.get(`${BASE}/me`).set(bearer(token)).expect(200);
    expect(me.body.data.user.verification).toMatchObject({ emailVerified: true, identityLevel: 1 });
  });

  it('recognises a returning user by provider id on any device', async () => {
    const identity = google();
    await oauthLogin(newDevice(), 'google', identity);
    const again = await oauthLogin(newDevice(), 'google', identity);
    expect(again).toMatchObject({ status: 'success', isNew: '0' });
    expect(await UserModel.countDocuments({})).toBe(1);
  });

  it('keys on the provider id, not the email: a changed email neither locks out nor splits the account', async () => {
    const identity = google({ email: 'before@example.com' });
    await oauthLogin(newDevice(), 'google', identity);
    const after = await oauthLogin(newDevice(), 'google', { ...identity, email: 'after@example.com' });
    expect(after).toMatchObject({ status: 'success', isNew: '0' });
    expect(await UserModel.countDocuments({})).toBe(1);
  });

  it('accepts email_verified serialised as the string "true", but not "false"', async () => {
    expect((await oauthLogin(newDevice(), 'google', google({ email_verified: 'true' }))).status).toBe('success');
    const bad = await oauthLogin(newDevice(), 'google', google({ email_verified: 'false' }));
    expect(bad).toMatchObject({ status: 'error', code: 'OAUTH_EMAIL_UNVERIFIED' });
  });

  describe('verified email is mandatory', () => {
    it('refuses an unverified provider email: no account, no session', async () => {
      const device = newDevice();
      const flow = await begin(device, 'google');
      const res = await callback(device, 'google', google({ email_verified: false }), flow);
      expect(landing(res)).toMatchObject({ status: 'error', code: 'OAUTH_EMAIL_UNVERIFIED' });
      expect(cookieLine(res, 'rm_refresh')).toBeUndefined();
      expect(await UserModel.countDocuments({})).toBe(0);
    });

    it('refuses a profile with no email', async () => {
      const l = await oauthLogin(newDevice(), 'google', google({ email: undefined }));
      expect(l).toMatchObject({ status: 'error', code: 'OAUTH_EMAIL_REQUIRED' });
      expect(await UserModel.countDocuments({})).toBe(0);
    });
  });

  describe('PKCE', () => {
    it('sends a code_verifier that matches the challenge the browser was given', async () => {
      const device = newDevice();
      const flow = await begin(device, 'google');
      await callback(device, 'google', google(), flow);

      const exchange = world.tokenRequests.at(-1)!;
      expect(exchange.url).toBe('https://oauth2.googleapis.com/token');
      expect(exchange.grant_type).toBe('authorization_code');
      expect(exchange.client_secret).toBe('google-client-secret');
      expect(s256Of(exchange.code_verifier as string)).toBe(flow.challenge);
    });

    it('fails when the code was issued against a different challenge (an intercepted code is useless)', async () => {
      const device = newDevice();
      const flow = await begin(device, 'google');
      const attackerChallenge = s256Of('attacker-verifier-attacker-verifier-attacker-verifier-1234');
      const res = await callback(device, 'google', google(), { state: flow.state, challenge: attackerChallenge });
      expect(landing(res)).toMatchObject({ status: 'error', code: 'OAUTH_PROVIDER_ERROR' });
      expect(cookieLine(res, 'rm_refresh')).toBeUndefined();
      expect(await UserModel.countDocuments({})).toBe(0);
    });
  });

  it('handles the user cancelling at the provider and burns the state', async () => {
    const device = newDevice();
    const flow = await begin(device, 'google');
    const denied = await device.get(`${BASE}/oauth/google/callback`).query({ error: 'access_denied', state: flow.state });
    expect(landing(denied)).toMatchObject({ status: 'error', code: 'OAUTH_ACCESS_DENIED' });
    expect(await redis.keys('oauth:state:*')).toHaveLength(0);
  });

  it('blocks a suspended user, without issuing a session', async () => {
    const identity = google();
    await oauthLogin(newDevice(), 'google', identity);
    await UserModel.updateOne({}, { status: AccountStatus.SUSPENDED });

    const device = newDevice();
    const flow = await begin(device, 'google');
    const res = await callback(device, 'google', identity, flow);
    expect(landing(res)).toMatchObject({ status: 'error', code: 'ACCOUNT_SUSPENDED' });
    expect(cookieLine(res, 'rm_refresh')).toBeUndefined();
  });

  it('turns provider failures into a safe redirect', async () => {
    const device = newDevice();
    const flow = await begin(device, 'google');
    const res = await device.get(`${BASE}/oauth/google/callback`).query({ code: 'never-issued', state: flow.state });
    expect(landing(res)).toMatchObject({ status: 'error', code: 'OAUTH_PROVIDER_ERROR' });
  });
});

describe('state / CSRF protection', () => {
  it('login CSRF: a callback arriving in a different browser than the one that started the flow is rejected', async () => {
    const attacker = newDevice();
    const flow = await begin(attacker, 'google'); // attacker starts a flow with their own Google account...
    const code = world.issueCode('google', google({ email: 'attacker@example.com' }), flow.challenge);

    // ...and tricks the victim's browser into loading the callback URL. The victim has no state cookie.
    const victim = newDevice();
    const res = await victim.get(`${BASE}/oauth/google/callback`).query({ code, state: flow.state });
    expect(landing(res)).toMatchObject({ status: 'error', code: 'OAUTH_STATE_INVALID' });
    expect(cookieLine(res, 'rm_refresh')).toBeUndefined();
    expect(await UserModel.countDocuments({})).toBe(0);
  });

  it('rejects a state that does not match the cookie', async () => {
    const device = newDevice();
    const flow = await begin(device, 'google');
    const res = await callback(device, 'google', google(), { state: `${flow.state.slice(0, -1)}X`, challenge: flow.challenge });
    expect(landing(res)).toMatchObject({ status: 'error', code: 'OAUTH_STATE_INVALID' });
  });

  it('rejects a missing state or code', async () => {
    const device = newDevice();
    await begin(device, 'google');
    const res = await device.get(`${BASE}/oauth/google/callback`).query({ code: 'x' });
    expect(landing(res)).toMatchObject({ status: 'error', code: 'OAUTH_STATE_INVALID' });
  });

  it('a state works exactly once, even if the cookie is replayed', async () => {
    const device = newDevice();
    const flow = await begin(device, 'google');
    const first = await callback(device, 'google', google(), flow);
    expect(landing(first).status).toBe('success');

    const code = world.issueCode('google', google(), flow.challenge);
    const replay = await request(app).get(`${BASE}/oauth/google/callback`).set('Cookie', `rm_oauth_state=${flow.state}`).query({ code, state: flow.state });
    expect(landing(replay)).toMatchObject({ status: 'error', code: 'OAUTH_STATE_INVALID' });
  });

  it('a state issued for one provider cannot be used on another', async () => {
    const device = newDevice();
    const flow = await begin(device, 'google');
    const res = await callback(device, 'github', github(), flow);
    expect(landing(res)).toMatchObject({ status: 'error', code: 'OAUTH_STATE_INVALID' });
  });

  it('rejects an expired state', async () => {
    const device = newDevice();
    const flow = await begin(device, 'google');
    await redis.flushall(); // what Redis does when the 10-minute TTL elapses
    const res = await callback(device, 'google', google(), flow);
    expect(landing(res)).toMatchObject({ status: 'error', code: 'OAUTH_STATE_INVALID' });
  });

  it('clears the state cookie after the callback, success or failure', async () => {
    const device = newDevice();
    const flow = await begin(device, 'google');
    const res = await callback(device, 'google', google(), flow);
    expect(cookieLine(res, 'rm_oauth_state')).toMatch(/^rm_oauth_state=;/);
  });

  it('only ever redirects to the configured client URL', async () => {
    const device = newDevice();
    const flow = await begin(device, 'google');
    const res = await device.get(`${BASE}/oauth/google/callback`).query({ state: flow.state, code: 'x', redirect: 'https://evil.example', next: 'https://evil.example' });
    expect(new URL(res.headers.location as string).origin).toBe('http://localhost:3000');
  });
});

describe('account takeover prevention', () => {
  async function victimWithPassword() {
    const victim = await registerVerifiedUser({ email: 'victim@example.com' });
    linkMail.mockClear();
    return victim;
  }

  it('does NOT log in or auto-link when a verified account already owns the email', async () => {
    const victim = await victimWithPassword();
    const attackerIdentity = google({ sub: 'attacker-sub', email: 'victim@example.com' }); // Google says verified

    const attacker = newDevice();
    const flow = await begin(attacker, 'google');
    const res = await callback(attacker, 'google', attackerIdentity, flow);
    const l = landing(res);

    expect(l.status).toBe('link_required');
    expect(l.fragment.get('ticket')).toBeTruthy();
    expect(l.fragment.get('email')).toBe('v***@example.com');
    expect(l.url.search).not.toContain(l.fragment.get('ticket') as string); // ticket is in the fragment, not the query
    expect(cookieLine(res, 'rm_refresh')).toBeUndefined();

    const user = await UserModel.findById(victim.userId);
    expect(user?.oauthAccounts).toHaveLength(0);
    expect(await SessionModel.countDocuments({ userId: victim.userId, revokedAt: null })).toBe(1); // only the victim's own
  });

  it("sends the proof code to the ACCOUNT's mailbox, never to anything the attacker controls", async () => {
    await victimWithPassword();
    await oauthLogin(newDevice(), 'google', google({ sub: 'attacker-sub', email: 'victim@example.com' }));
    await new Promise((r) => setTimeout(r, 30));

    expect(linkMail).toHaveBeenCalledTimes(1);
    expect(linkMail.mock.calls[0]?.[0]).toBe('victim@example.com');
    expect(linkMail.mock.calls[0]?.[2]).toBe('Google');
  });

  it('an attacker without mailbox access cannot complete the link: wrong codes fail and lock out', async () => {
    const victim = await victimWithPassword();
    const l = await oauthLogin(newDevice(), 'google', google({ sub: 'attacker-sub', email: 'victim@example.com' }));
    const ticket = l.fragment.get('ticket') as string;
    const real = (await new Promise<string>((r) => setTimeout(() => r(linkCode()), 30)));
    const wrong = real === '000000' ? '111111' : '000000';

    const attacker = newDevice();
    const first = await attacker.post(`${BASE}/oauth/link/confirm`).send({ ticket, code: wrong }).expect(400);
    expect(first.body.error.code).toBe('OTP_INVALID');
    for (let i = 0; i < 4; i += 1) await attacker.post(`${BASE}/oauth/link/confirm`).send({ ticket, code: wrong }).expect(400);

    // Five strikes burn the code: even the real one no longer works.
    const burned = await attacker.post(`${BASE}/oauth/link/confirm`).send({ ticket, code: real });
    expect([400, 429]).toContain(burned.status);
    expect(burned.body.error.code).toMatch(/OTP_(EXPIRED|ATTEMPTS_EXCEEDED)/);

    expect((await UserModel.findById(victim.userId))?.oauthAccounts).toHaveLength(0);
    expect(cookieLine(burned, 'rm_refresh')).toBeUndefined();
  });

  it('rejects tickets that are invented, malformed or expired', async () => {
    await victimWithPassword();
    const device = newDevice();
    await device.post(`${BASE}/oauth/link/confirm`).send({ ticket: 'x'.repeat(43), code: '123456' }).expect(400);
    await device.post(`${BASE}/oauth/link/confirm`).send({ ticket: 'short', code: '123456' }).expect(422);

    const l = await oauthLogin(newDevice(), 'google', google({ email: 'victim@example.com' }));
    await redis.del(...(await redis.keys('oauth:link:*')));
    const res = await device.post(`${BASE}/oauth/link/confirm`).send({ ticket: l.fragment.get('ticket'), code: '123456' }).expect(400);
    expect(res.body.error.code).toBe('OAUTH_LINK_TICKET_INVALID');
  });

  it('lets the real owner link by proving mailbox control, then signs them in', async () => {
    const victim = await victimWithPassword();
    const identity = google({ sub: 'owner-google-sub', email: 'victim@example.com' });
    const l = await oauthLogin(newDevice(), 'google', identity);
    await new Promise((r) => setTimeout(r, 30));

    const device = newDevice();
    const res = await device.post(`${BASE}/oauth/link/confirm`).send({ ticket: l.fragment.get('ticket'), code: linkCode() }).expect(200);
    expect(res.body.data.accessToken).toEqual(expect.any(String));
    expect(res.body.data.user.id).toBe(victim.userId);
    expect(cookieLine(res, 'rm_refresh')).toMatch(/HttpOnly/i);

    const user = await UserModel.findById(victim.userId).select('+passwordHash');
    expect(user?.oauthAccounts).toEqual([expect.objectContaining({ provider: 'google', providerId: 'owner-google-sub' })]);
    expect(user?.passwordHash).toBeTruthy(); // password login keeps working

    // From now on Google logs straight in.
    const next = await oauthLogin(newDevice(), 'google', identity);
    expect(next).toMatchObject({ status: 'success', isNew: '0' });
    await victim.device.get(`${BASE}/me`).set(bearer(victim.accessToken)).expect(200);
  });

  it('a link ticket is single-use', async () => {
    await victimWithPassword();
    const l = await oauthLogin(newDevice(), 'google', google({ email: 'victim@example.com' }));
    await new Promise((r) => setTimeout(r, 30));
    const body = { ticket: l.fragment.get('ticket'), code: linkCode() };
    await newDevice().post(`${BASE}/oauth/link/confirm`).send(body).expect(200);
    const again = await newDevice().post(`${BASE}/oauth/link/confirm`).send(body).expect(400);
    expect(again.body.error.code).toMatch(/OAUTH_LINK_TICKET_INVALID|OTP_EXPIRED/);
  });

  it('stores only a hash of the ticket and never the plaintext code', async () => {
    await victimWithPassword();
    const l = await oauthLogin(newDevice(), 'google', google({ email: 'victim@example.com' }));
    await new Promise((r) => setTimeout(r, 30));
    const ticket = l.fragment.get('ticket') as string;

    const everything = JSON.stringify(await Promise.all((await redis.keys('*')).map(async (k) => [k, await redis.get(k).catch(() => null), await redis.hgetall(k).catch(() => null)])));
    expect(everything).not.toContain(ticket);
    expect(everything).not.toContain(linkCode());
  });

  it('the resend endpoint is cooldown-limited and issues a fresh code', async () => {
    await victimWithPassword();
    const l = await oauthLogin(newDevice(), 'google', google({ email: 'victim@example.com' }));
    const ticket = l.fragment.get('ticket');
    const cool = await newDevice().post(`${BASE}/oauth/link/resend`).send({ ticket }).expect(429);
    expect(cool.body.error.code).toBe('OTP_COOLDOWN');

    await clearOtpCooldowns();
    linkMail.mockClear();
    await newDevice().post(`${BASE}/oauth/link/resend`).send({ ticket }).expect(200);
    await new Promise((r) => setTimeout(r, 30));
    expect(linkMail).toHaveBeenCalledTimes(1);
  });

  it('works for OAuth-only accounts too (no password involved)', async () => {
    const gh = github({ emails: [{ email: 'multi@example.com', primary: true, verified: true }] });
    await oauthLogin(newDevice(), 'github', gh);
    linkMail.mockClear();

    const l = await oauthLogin(newDevice(), 'google', google({ email: 'multi@example.com' }));
    expect(l.status).toBe('link_required');
    await new Promise((r) => setTimeout(r, 30));
    await newDevice().post(`${BASE}/oauth/link/confirm`).send({ ticket: l.fragment.get('ticket'), code: linkCode() }).expect(200);
    expect((await UserModel.findOne({ email: 'multi@example.com' }))?.oauthAccounts).toHaveLength(2);
  });

  it('refuses a second identity from a provider that is already linked to the account', async () => {
    const first = google({ email: 'same@example.com' });
    await oauthLogin(newDevice(), 'google', first);
    const second = google({ sub: 'someone-else', email: 'same@example.com' });
    const l = await oauthLogin(newDevice(), 'google', second);
    expect(l).toMatchObject({ status: 'error', code: 'OAUTH_PROVIDER_CONFLICT' });
    expect((await UserModel.findOne({ email: 'same@example.com' }))?.oauthAccounts).toEqual([expect.objectContaining({ providerId: first.sub })]);
  });

  it('pre-hijack: an unverified password signup squatting on an email is retired when the real owner uses OAuth', async () => {
    const squatter = userData({ email: 'owner@example.com', password: 'SquatterPass1', confirmPassword: 'SquatterPass1' });
    await request(app).post(`${BASE}/signup`).send(squatter).expect(201);

    const l = await oauthLogin(newDevice(), 'google', google({ email: 'owner@example.com' }));
    expect(l).toMatchObject({ status: 'success', isNew: '1' });

    // The squatter's password no longer opens anything.
    const login = await newDevice().post(`${BASE}/login`).send({ identifier: 'owner@example.com', password: 'SquatterPass1' });
    expect(login.status).toBe(401);

    const live = await UserModel.find({ email: 'owner@example.com' }).select('+passwordHash');
    expect(live).toHaveLength(1);
    expect(live[0]?.passwordHash).toBeUndefined();
    const all = await UserModel.find({ email: 'owner@example.com' }, null, { includeDeleted: true });
    expect(all.find((u) => u.isDeleted)?.deletionReason).toBe('superseded_by_oauth_signup');
  });

  it('GitHub follows the same rule: an existing verified account is not auto-linked', async () => {
    const victim = await victimWithPassword();
    const gh = github({ emails: [{ email: 'victim@example.com', primary: true, verified: true }] });
    const l = await oauthLogin(newDevice(), 'github', gh);
    expect(l.status).toBe('link_required');
    expect((await UserModel.findById(victim.userId))?.oauthAccounts).toHaveLength(0);
  });

  it('a unique index stops two accounts from claiming one provider identity', async () => {
    const a = await registerVerifiedUser();
    const b = await registerVerifiedUser();
    const entry = { provider: 'google', providerId: 'dup-identity' };
    await UserModel.updateOne({ _id: a.userId }, { $push: { oauthAccounts: entry } });
    await expect(UserModel.updateOne({ _id: b.userId }, { $push: { oauthAccounts: entry } })).rejects.toMatchObject({ code: 11000 });
  });
});

describe('linking from a logged-in session', () => {
  async function startLink(u: Awaited<ReturnType<typeof registerVerifiedUser>>, provider: 'google' | 'github') {
    const res = await u.device.post(`${BASE}/oauth/${provider}/link`).set(bearer(u.accessToken)).expect(200);
    const url = new URL(res.body.data.authorizationUrl as string);
    return { state: url.searchParams.get('state') as string, challenge: url.searchParams.get('code_challenge') as string, res };
  }

  it('requires a verified, logged-in user', async () => {
    await request(app).post(`${BASE}/oauth/google/link`).expect(401);
  });

  it('links a provider to the account, and lists it', async () => {
    const u = await registerVerifiedUser();
    const flow = await startLink(u, 'google');
    expect(cookieLine(flow.res, 'rm_oauth_state')).toMatch(/HttpOnly/i);

    const identity = google({ email: 'different-from-account@example.com' }); // a different email is fine for an authenticated link
    const l = landing(await callback(u.device, 'google', identity, flow));
    expect(l.status).toBe('linked');

    const accounts = await u.device.get(`${BASE}/oauth/accounts`).set(bearer(u.accessToken)).expect(200);
    expect(accounts.body.data.hasPassword).toBe(true);
    expect(accounts.body.data.providers).toEqual([expect.objectContaining({ provider: 'google', email: 'different-from-account@example.com' })]);
    expect(JSON.stringify(accounts.body)).not.toMatch(/providerId/);

    // The linked identity now logs in as this account.
    await oauthLogin(newDevice(), 'google', identity);
    expect(await UserModel.countDocuments({})).toBe(1);
  });

  it('never links an identity whose provider email is unverified', async () => {
    const u = await registerVerifiedUser();
    const flow = await startLink(u, 'google');
    const l = landing(await callback(u.device, 'google', google({ email_verified: false }), flow));
    expect(l).toMatchObject({ status: 'error', code: 'OAUTH_EMAIL_UNVERIFIED' });
    expect((await UserModel.findById(u.userId))?.oauthAccounts).toHaveLength(0);
  });

  it('refuses an identity that already belongs to another account', async () => {
    const identity = google();
    await oauthLogin(newDevice(), 'google', identity); // account A owns it

    const b = await registerVerifiedUser();
    const flow = await startLink(b, 'google');
    const l = landing(await callback(b.device, 'google', identity, flow));
    expect(l).toMatchObject({ status: 'error', code: 'OAUTH_IDENTITY_TAKEN' });
    expect((await UserModel.findById(b.userId))?.oauthAccounts).toHaveLength(0);
  });

  it('refuses a second identity from a provider already linked', async () => {
    const u = await registerVerifiedUser();
    landing(await callback(u.device, 'google', google(), await startLink(u, 'google')));
    const flow2 = await startLink(u, 'google');
    const l = landing(await callback(u.device, 'google', google(), flow2));
    expect(l).toMatchObject({ status: 'error', code: 'OAUTH_PROVIDER_ALREADY_LINKED' });
  });

  it("a link flow can't be completed from another browser", async () => {
    const u = await registerVerifiedUser();
    const flow = await startLink(u, 'google');
    const intruder = newDevice();
    const l = landing(await callback(intruder, 'google', google(), flow));
    expect(l).toMatchObject({ status: 'error', code: 'OAUTH_STATE_INVALID' });
    expect((await UserModel.findById(u.userId))?.oauthAccounts).toHaveLength(0);
  });

  it('is abandoned if the account is suspended mid-flow', async () => {
    const u = await registerVerifiedUser();
    const flow = await startLink(u, 'google');
    await UserModel.updateOne({ _id: u.userId }, { status: AccountStatus.SUSPENDED });
    const l = landing(await callback(u.device, 'google', google(), flow));
    expect(l).toMatchObject({ status: 'error', code: 'OAUTH_STATE_INVALID' });
  });
});

describe('unlinking', () => {
  it('unlinks when another login method remains; the identity then no longer signs in to that account', async () => {
    const u = await registerVerifiedUser({ email: 'pw-user@example.com' });
    const identity = google({ email: 'pw-user@example.com' });
    const res = await u.device.post(`${BASE}/oauth/google/link`).set(bearer(u.accessToken)).expect(200);
    const url = new URL(res.body.data.authorizationUrl as string);
    landing(await callback(u.device, 'google', identity, { state: url.searchParams.get('state') as string, challenge: url.searchParams.get('code_challenge') as string }));

    await u.device.delete(`${BASE}/oauth/google`).set(bearer(u.accessToken)).expect(200);
    expect((await UserModel.findById(u.userId))?.oauthAccounts).toHaveLength(0);

    // Same Google identity, same email: it must prove mailbox control again rather than slip back in.
    const l = await oauthLogin(newDevice(), 'google', identity);
    expect(l.status).toBe('link_required');
  });

  it("won't remove the only way to sign in", async () => {
    const device = newDevice();
    await oauthLogin(device, 'google', google());
    const token = await accessTokenFor(device);
    const res = await device.delete(`${BASE}/oauth/google`).set(bearer(token)).expect(400);
    expect(res.body.error.code).toBe('LAST_LOGIN_METHOD');
  });

  it('allows unlinking one of two providers on a password-less account', async () => {
    const device = newDevice();
    const email = 'two@example.com';
    await oauthLogin(device, 'github', github({ emails: [{ email, primary: true, verified: true }] }));
    const token = await accessTokenFor(device);

    const res = await device.post(`${BASE}/oauth/google/link`).set(bearer(token)).expect(200);
    const url = new URL(res.body.data.authorizationUrl as string);
    landing(await callback(device, 'google', google(), { state: url.searchParams.get('state') as string, challenge: url.searchParams.get('code_challenge') as string }));

    await device.delete(`${BASE}/oauth/github`).set(bearer(token)).expect(200);
    expect((await UserModel.findOne({ email }))?.oauthAccounts.map((a) => a.provider)).toEqual(['google']);
  });

  it('404s for a provider that is not linked, and requires authentication', async () => {
    const u = await registerVerifiedUser();
    const res = await u.device.delete(`${BASE}/oauth/github`).set(bearer(u.accessToken)).expect(404);
    expect(res.body.error.code).toBe('OAUTH_NOT_LINKED');
    await request(app).delete(`${BASE}/oauth/github`).expect(401);
  });
});

describe('GitHub', () => {
  it('signs up using the verified primary email from /user/emails', async () => {
    const gh = github({ name: 'Octo Cat', emails: [{ email: 'octo@example.com', primary: true, verified: true }] });
    const l = await oauthLogin(newDevice(), 'github', gh);
    expect(l).toMatchObject({ status: 'success', isNew: '1' });

    const user = await UserModel.findOne({ email: 'octo@example.com' });
    expect(user?.fullName).toBe('Octo Cat');
    expect(user?.oauthAccounts[0]).toMatchObject({ provider: 'github', providerId: String(gh.id) });
    expect(world.tokenRequests.at(-1)).toMatchObject({ url: 'https://github.com/login/oauth/access_token', code_verifier: expect.any(String) });
  });

  it('a private / missing email is refused cleanly: nothing is created and nothing is guessed', async () => {
    const l = await oauthLogin(newDevice(), 'github', github({ publicEmail: null, emails: [] }));
    expect(l).toMatchObject({ status: 'error', code: 'OAUTH_EMAIL_REQUIRED' });
    expect(await UserModel.countDocuments({})).toBe(0);
  });

  it('treats a failing /user/emails (missing scope) as "no email", never falling back to the public profile email', async () => {
    const l = await oauthLogin(newDevice(), 'github', github({ publicEmail: 'public@example.com', emails: 'forbidden' }));
    expect(l).toMatchObject({ status: 'error', code: 'OAUTH_EMAIL_REQUIRED' });
    expect(await UserModel.countDocuments({})).toBe(0);
  });

  it('ignores an email GitHub has not verified, even if it is public on the profile', async () => {
    const gh = github({ publicEmail: 'victim@example.com', emails: [{ email: 'victim@example.com', primary: true, verified: false }] });
    const l = await oauthLogin(newDevice(), 'github', gh);
    expect(l).toMatchObject({ status: 'error', code: 'OAUTH_EMAIL_UNVERIFIED' });
    expect(await UserModel.countDocuments({})).toBe(0);
  });

  it('refuses accounts whose only email is a GitHub no-reply address', async () => {
    const gh = github({ emails: [{ email: '123+octo@users.noreply.github.com', primary: true, verified: true }] });
    const l = await oauthLogin(newDevice(), 'github', gh);
    expect(l).toMatchObject({ status: 'error', code: 'OAUTH_EMAIL_REQUIRED' });
  });

  it('an already-linked GitHub user can still sign in after hiding their email (identity-based)', async () => {
    const gh = github({ emails: [{ email: 'hide@example.com', primary: true, verified: true }] });
    await oauthLogin(newDevice(), 'github', gh);
    const l = await oauthLogin(newDevice(), 'github', { ...gh, publicEmail: null, emails: [] });
    expect(l).toMatchObject({ status: 'success', isNew: '0' });
    expect(await UserModel.countDocuments({})).toBe(1);
  });

  it('GitHub reports a bad code with HTTP 200 + error; it is handled as a provider failure', async () => {
    const device = newDevice();
    const flow = await begin(device, 'github');
    const res = await device.get(`${BASE}/oauth/github/callback`).query({ code: 'bogus', state: flow.state });
    expect(landing(res)).toMatchObject({ status: 'error', code: 'OAUTH_PROVIDER_ERROR' });
  });

  describe('pickGithubEmail', () => {
    it('prefers verified primary, then verified non-primary, and skips no-reply and unverified', () => {
      expect(pickGithubEmail([
        { email: 'a@x.com', primary: false, verified: true },
        { email: 'b@x.com', primary: true, verified: true },
        { email: 'c@x.com', primary: true, verified: false },
      ])).toEqual({ email: 'b@x.com', verified: true });

      expect(pickGithubEmail([
        { email: '1+u@users.noreply.github.com', primary: true, verified: true },
        { email: 'real@x.com', primary: false, verified: true },
      ])).toEqual({ email: 'real@x.com', verified: true });

      expect(pickGithubEmail([{ email: 'c@x.com', primary: true, verified: false }])).toEqual({ email: 'c@x.com', verified: false });
      expect(pickGithubEmail([])).toEqual({ verified: false });
      expect(pickGithubEmail([{ email: 5 as unknown as string, primary: true, verified: true }])).toEqual({ verified: false });
    });
  });
});

describe('no raw secrets at rest', () => {
  it('OAuth leaves no plaintext state, ticket, verifier or provider tokens in Redis or MongoDB', async () => {
    const device = newDevice();
    const flow = await begin(device, 'google');
    const res = await callback(device, 'google', google(), flow);
    const refreshSecret = cookieValue(res, 'rm_refresh')?.split('.')[1] as string;

    const redisDump = JSON.stringify(await Promise.all((await redis.keys('*')).map(async (k) => [k, await redis.get(k).catch(() => null)])));
    expect(redisDump).not.toContain(flow.state);

    const dump: string[] = [];
    for (const c of Object.values(mongoose.connection.collections)) dump.push(JSON.stringify(await c.find({}).toArray()));
    const all = dump.join('\n');
    expect(all).not.toContain(refreshSecret);
    expect(all).not.toContain(flow.state);
    expect(all).not.toMatch(/at_code_/); // provider access tokens are used once and discarded
    expect(all).not.toContain('google-client-secret');
  });
});
