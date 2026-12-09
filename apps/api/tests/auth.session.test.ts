import jwt from 'jsonwebtoken';
import request from 'supertest';
import { SessionModel } from '@/modules/auth/session.model';
import { signAccessToken } from '@/modules/auth/token.service';
import { AccountStatus, Role, UserModel } from '@/modules/users/user.model';
import { BASE, app, bearer, cookieLine, cookieValue, loginOnNewDevice, newDevice, registerVerifiedUser } from './helpers';

describe('POST /auth/refresh', () => {
  it('rotates the refresh token and issues a new access token', async () => {
    const u = await registerVerifiedUser();
    const before = await SessionModel.findOne({ userId: u.userId }).lean();

    const res = await u.device.post(`${BASE}/refresh`).expect(200);
    expect(res.body.data.accessToken).toEqual(expect.any(String));
    expect(res.body.data.sessionId).toBe(u.sessionId); // same session, new secret

    const after = await SessionModel.findOne({ userId: u.userId }).lean();
    expect(after?.refreshTokenHash).not.toBe(before?.refreshTokenHash);
    expect(after?.prevRefreshTokenHash).toBe(before?.refreshTokenHash);

    await request(app).get(`${BASE}/me`).set(bearer(res.body.data.accessToken)).expect(200);
  });

  it('can keep refreshing repeatedly', async () => {
    const u = await registerVerifiedUser();
    for (let i = 0; i < 4; i += 1) await u.device.post(`${BASE}/refresh`).expect(200);
  });

  it('returns 401 REFRESH_MISSING without a cookie', async () => {
    const res = await newDevice().post(`${BASE}/refresh`).expect(401);
    expect(res.body.error.code).toBe('REFRESH_MISSING');
  });

  it('rejects a garbage token and clears the cookie', async () => {
    const res = await request(app).post(`${BASE}/refresh`).set('Cookie', 'rm_refresh=not-a-token').expect(401);
    expect(res.body.error.code).toBe('REFRESH_INVALID');
    expect(cookieLine(res, 'rm_refresh')).toMatch(/^rm_refresh=;/);
  });

  it('detects reuse of a rotated token and revokes the whole session', async () => {
    const u = await registerVerifiedUser();
    const stolen = cookieValue(await u.device.post(`${BASE}/refresh`).expect(200), 'rm_refresh');
    // `stolen` is now the *current* token; rotate once more so it becomes the previous one.
    const latest = await u.device.post(`${BASE}/refresh`).expect(200);
    const latestToken = cookieValue(latest, 'rm_refresh');

    const replay = await request(app).post(`${BASE}/refresh`).set('Cookie', `rm_refresh=${stolen}`).expect(401);
    expect(replay.body.error.code).toBe('REFRESH_REUSED');

    // The legitimate holder of the newest token is logged out too, and so is the access token.
    await request(app).post(`${BASE}/refresh`).set('Cookie', `rm_refresh=${latestToken}`).expect(401);
    const me = await request(app).get(`${BASE}/me`).set(bearer(latest.body.data.accessToken)).expect(401);
    expect(me.body.error.code).toBe('SESSION_REVOKED');

    const session = await SessionModel.findById(u.sessionId).lean();
    expect(session?.revokedReason).toBe('refresh_reuse_detected');
  });

  it('only one of two concurrent refreshes with the same token succeeds', async () => {
    const u = await registerVerifiedUser();
    const login = await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password });
    const cookie = `rm_refresh=${cookieValue(login, 'rm_refresh')}`;

    const results = await Promise.all([
      request(app).post(`${BASE}/refresh`).set('Cookie', cookie),
      request(app).post(`${BASE}/refresh`).set('Cookie', cookie),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
  });

  it('rejects refresh for a suspended or deleted user', async () => {
    const u = await registerVerifiedUser();
    await UserModel.updateOne({ _id: u.userId }, { status: AccountStatus.SUSPENDED });
    const res = await u.device.post(`${BASE}/refresh`).expect(401);
    expect(res.body.error.code).toBe('ACCOUNT_INACTIVE');
  });
});

describe('access token handling', () => {
  it('requires a Bearer token', async () => {
    const res = await request(app).get(`${BASE}/me`).expect(401);
    expect(res.body.error.code).toBe('TOKEN_MISSING');
  });

  it('rejects tampered, wrongly signed and expired tokens', async () => {
    const u = await registerVerifiedUser();
    const tampered = await request(app).get(`${BASE}/me`).set(bearer(`${u.accessToken}x`)).expect(401);
    expect(tampered.body.error.code).toBe('TOKEN_INVALID');

    const forged = jwt.sign({ sid: u.sessionId, role: 'admin', ver: 0 }, 'some-other-secret-some-other-secret-1234', { subject: u.userId, issuer: 'roommates-api' });
    await request(app).get(`${BASE}/me`).set(bearer(forged)).expect(401);

    const expired = jwt.sign({ sid: u.sessionId, role: 'seeker', ver: 0 }, process.env.JWT_ACCESS_SECRET as string, {
      subject: u.userId, issuer: 'roommates-api', expiresIn: -10,
    });
    const res = await request(app).get(`${BASE}/me`).set(bearer(expired)).expect(401);
    expect(res.body.error.code).toBe('TOKEN_EXPIRED');
  });

  it('rejects a token signed with alg=none', async () => {
    const u = await registerVerifiedUser();
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const none = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: u.userId, sid: u.sessionId, role: 'admin', iss: 'roommates-api', exp: 9999999999 })}.`;
    await request(app).get(`${BASE}/me`).set(bearer(none)).expect(401);
  });

  it('accepts a freshly signed token for a live session', async () => {
    const u = await registerVerifiedUser();
    const token = signAccessToken({ sub: u.userId, sid: u.sessionId, role: Role.SEEKER, ver: 0 });
    await request(app).get(`${BASE}/me`).set(bearer(token)).expect(200);
  });
});

describe('POST /auth/logout and /auth/logout-all', () => {
  it('logout revokes the session immediately: access token and refresh token both die', async () => {
    const u = await registerVerifiedUser();
    const res = await u.device.post(`${BASE}/logout`).set(bearer(u.accessToken)).expect(200);
    expect(cookieLine(res, 'rm_refresh')).toMatch(/^rm_refresh=;/);

    const me = await request(app).get(`${BASE}/me`).set(bearer(u.accessToken)).expect(401);
    expect(me.body.error.code).toBe('SESSION_REVOKED');
    await u.device.post(`${BASE}/refresh`).expect(401);
  });

  it('logout only affects the current device', async () => {
    const a = await registerVerifiedUser();
    const b = await loginOnNewDevice(a);
    await a.device.post(`${BASE}/logout`).set(bearer(a.accessToken)).expect(200);
    await b.device.get(`${BASE}/me`).set(bearer(b.accessToken)).expect(200);
  });

  it('logout-all signs out every device including this one', async () => {
    const a = await registerVerifiedUser();
    const b = await loginOnNewDevice(a);
    await a.device.post(`${BASE}/logout-all`).set(bearer(a.accessToken)).send({}).expect(200);

    await request(app).get(`${BASE}/me`).set(bearer(a.accessToken)).expect(401);
    await request(app).get(`${BASE}/me`).set(bearer(b.accessToken)).expect(401);
    await b.device.post(`${BASE}/refresh`).expect(401);
    expect(await SessionModel.countDocuments({ userId: a.userId, revokedAt: null })).toBe(0);
  });

  it('logout-all with keepCurrent leaves this device logged in', async () => {
    const a = await registerVerifiedUser();
    const b = await loginOnNewDevice(a);
    await a.device.post(`${BASE}/logout-all`).set(bearer(a.accessToken)).send({ keepCurrent: true }).expect(200);

    await a.device.get(`${BASE}/me`).set(bearer(a.accessToken)).expect(200);
    await request(app).get(`${BASE}/me`).set(bearer(b.accessToken)).expect(401);
  });

  it('requires authentication', async () => {
    await request(app).post(`${BASE}/logout`).expect(401);
    await request(app).post(`${BASE}/logout-all`).send({}).expect(401);
  });
});

describe('GET /auth/sessions and DELETE /auth/sessions/:id', () => {
  it('lists live devices and flags the current one', async () => {
    const a = await registerVerifiedUser();
    const b = await loginOnNewDevice(a);
    const res = await a.device.get(`${BASE}/sessions`).set(bearer(a.accessToken)).expect(200);

    const list = res.body.data.sessions as { id: string; current: boolean; device: { label: string } }[];
    expect(list).toHaveLength(2);
    expect(list.filter((s) => s.current)).toEqual([expect.objectContaining({ id: a.sessionId })]);
    expect(list.map((s) => s.id)).toContain(b.sessionId);
    expect(JSON.stringify(res.body)).not.toMatch(/refreshTokenHash|userAgent/);
  });

  it('revokes another device', async () => {
    const a = await registerVerifiedUser();
    const b = await loginOnNewDevice(a);
    await a.device.delete(`${BASE}/sessions/${b.sessionId}`).set(bearer(a.accessToken)).expect(200);
    await request(app).get(`${BASE}/me`).set(bearer(b.accessToken)).expect(401);
    await a.device.get(`${BASE}/me`).set(bearer(a.accessToken)).expect(200);
  });

  it("cannot revoke another user's session (404, not 403, so ids can't be probed)", async () => {
    const a = await registerVerifiedUser();
    const other = await registerVerifiedUser();
    const res = await a.device.delete(`${BASE}/sessions/${other.sessionId}`).set(bearer(a.accessToken)).expect(404);
    expect(res.body.error.code).toBe('SESSION_NOT_FOUND');
    await other.device.get(`${BASE}/me`).set(bearer(other.accessToken)).expect(200);
  });

  it('validates the session id', async () => {
    const a = await registerVerifiedUser();
    await a.device.delete(`${BASE}/sessions/not-an-id`).set(bearer(a.accessToken)).expect(422);
  });
});
