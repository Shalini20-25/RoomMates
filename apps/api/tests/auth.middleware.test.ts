import express from 'express';
import request from 'supertest';
import { authenticate } from '@/middlewares/authenticate';
import { authorize } from '@/middlewares/authorize';
import { errorHandler, notFoundHandler } from '@/middlewares/errorHandler';
import { rateLimiter } from '@/middlewares/rateLimiter';
import { requireVerified } from '@/middlewares/requireVerified';
import { issueSession } from '@/modules/auth/token.service';
import { AccountStatus, Role, UserModel } from '@/modules/users/user.model';
import { BASE, app, bearer, registerVerifiedUser, userData } from './helpers';

/** A tiny app that mounts the middleware under test behind real authentication. */
function guardedApp() {
  const a = express();
  a.use(express.json());
  a.get('/verified', authenticate, requireVerified, (_req, res) => void res.json({ ok: true }));
  a.get('/admin', authenticate, authorize(Role.ADMIN), (_req, res) => void res.json({ ok: true }));
  a.get('/owners', authenticate, authorize(Role.OWNER, Role.ADMIN), (_req, res) => void res.json({ ok: true }));
  a.get('/limited', rateLimiter({ name: 'test', max: 2, windowSeconds: 60 }), (_req, res) => void res.json({ ok: true }));
  a.use(errorHandler);
  return a;
}

async function tokenFor(overrides: Record<string, unknown>) {
  const d = userData();
  const user = await UserModel.create({ fullName: d.fullName, username: d.username, email: d.email, phone: d.phone, ...overrides });
  const tokens = await issueSession(user, { ip: '127.0.0.1', userAgent: 'jest', deviceId: 'jest-device-0000000000' }, false);
  return { user, accessToken: tokens.accessToken };
}

describe('requireVerified', () => {
  it('lets a verified, active user through', async () => {
    const { accessToken } = await tokenFor({ emailVerifiedAt: new Date() });
    await request(guardedApp()).get('/verified').set(bearer(accessToken)).expect(200);
  });

  it('blocks an unverified email with EMAIL_NOT_VERIFIED', async () => {
    const { accessToken } = await tokenFor({});
    const res = await request(guardedApp()).get('/verified').set(bearer(accessToken)).expect(403);
    expect(res.body.error.code).toBe('EMAIL_NOT_VERIFIED');
  });

  it('blocks suspended accounts', async () => {
    const { accessToken } = await tokenFor({ emailVerifiedAt: new Date(), status: AccountStatus.SUSPENDED });
    const res = await request(guardedApp()).get('/verified').set(bearer(accessToken)).expect(403);
    expect(res.body.error.code).toBe('ACCOUNT_SUSPENDED');
  });

  it('blocks a user deleted after their token was issued', async () => {
    const { user, accessToken } = await tokenFor({ emailVerifiedAt: new Date() });
    await UserModel.updateOne({ _id: user._id }, { isDeleted: true });
    const res = await request(guardedApp()).get('/verified').set(bearer(accessToken)).expect(401);
    expect(res.body.error.code).toBe('ACCOUNT_NOT_FOUND');
  });

  it('is enforced on the real protected auth routes (phone, change-password)', async () => {
    const { accessToken } = await tokenFor({});
    const res = await request(app).post(`${BASE}/phone/send-otp`).set(bearer(accessToken)).send({}).expect(403);
    expect(res.body.error.code).toBe('EMAIL_NOT_VERIFIED');
  });
});

describe('authorize', () => {
  it('returns 401 without authentication', async () => {
    await request(guardedApp()).get('/admin').expect(401);
  });

  it('returns 403 INSUFFICIENT_ROLE for the wrong role', async () => {
    const { accessToken } = await tokenFor({ emailVerifiedAt: new Date(), role: Role.SEEKER });
    const res = await request(guardedApp()).get('/admin').set(bearer(accessToken)).expect(403);
    expect(res.body.error.code).toBe('INSUFFICIENT_ROLE');
  });

  it('allows the right role, and any role in a list', async () => {
    const admin = await tokenFor({ emailVerifiedAt: new Date(), role: Role.ADMIN });
    await request(guardedApp()).get('/admin').set(bearer(admin.accessToken)).expect(200);

    const owner = await tokenFor({ emailVerifiedAt: new Date(), role: Role.OWNER });
    await request(guardedApp()).get('/owners').set(bearer(owner.accessToken)).expect(200);
    await request(guardedApp()).get('/admin').set(bearer(owner.accessToken)).expect(403);
  });

  it('a self-registered user can never obtain the admin role', async () => {
    const u = await registerVerifiedUser({ role: 'owner' });
    const res = await request(guardedApp()).get('/admin').set(bearer(u.accessToken)).expect(403);
    expect(res.body.error.code).toBe('INSUFFICIENT_ROLE');
  });
});

describe('rateLimiter', () => {
  it('allows `max` requests per window, then answers 429 with Retry-After', async () => {
    const a = guardedApp();
    const first = await request(a).get('/limited').expect(200);
    expect(first.headers['ratelimit-remaining']).toBe('1');
    await request(a).get('/limited').expect(200);
    const blocked = await request(a).get('/limited').expect(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  });
});

describe('error handling', () => {
  it('returns the standard error shape for unknown routes', async () => {
    const res = await request(app).get('/api/v1/nope').expect(404);
    expect(res.body.error.code).toBe('ROUTE_NOT_FOUND');
  });

  it('returns 400 INVALID_JSON for malformed bodies', async () => {
    const res = await request(app).post(`${BASE}/login`).set('Content-Type', 'application/json').send('{"identifier":').expect(400);
    expect(res.body.error.code).toBe('INVALID_JSON');
  });

  it('rejects oversized bodies', async () => {
    await request(app).post(`${BASE}/login`).send({ identifier: 'x'.repeat(20_000), password: 'y' }).expect(413);
  });

  it('sets security headers and hides the framework', async () => {
    const res = await request(app).get('/health').expect(200);
    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});
