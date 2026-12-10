import mongoose from 'mongoose';
import request from 'supertest';
import { redis } from '@/config/redis';
import { AuditLogModel } from '@/modules/audit/audit-log.model';
import { sanitizeMetadata } from '@/modules/audit/audit.service';
import { softDeleteAccount } from '@/modules/users/account.service';
import { sha256 } from '@/utils/crypto';
import {
  BASE, app, auditRows, bearer, clearOtpCooldowns, cookieValue, createAdmin, lastEmailCode, lastSmsCode, loginOnNewDevice, mocks, newDevice,
  registerVerifiedUser, userData, waitForCalls,
} from './helpers';
import { begin, callback, landing } from './oauthHelpers';
import { google, world } from './oauthWorld';

beforeEach(() => world.install());

const actionsFor = async (userId: string) => (await auditRows({ targetUserId: userId })).map((r) => r.action);

describe('what gets logged', () => {
  it('registration, email verification and the first login', async () => {
    const device = newDevice();
    const data = userData();
    await device.post(`${BASE}/signup`).set('User-Agent', 'jest-agent/1.0').send(data).expect(201);
    const res = await device.post(`${BASE}/verify-email`).send({ email: data.email, code: lastEmailCode(mocks.verifyEmail) }).expect(200);
    const userId = res.body.data.user.id as string;

    const rows = await auditRows({ targetUserId: userId });
    expect(rows.map((r) => r.action)).toEqual(expect.arrayContaining(['user.registered', 'auth.email_verified', 'auth.login']));
    const login = rows.find((r) => r.action === 'auth.login');
    expect(login).toMatchObject({ actorType: 'user', outcome: 'success', sessionId: res.body.data.sessionId });
    expect(login?.metadata).toEqual({ method: 'email_verification' });
    expect(login?.ip).toBeTruthy();
    expect(login?.deviceId).toBe(cookieValue(res, 'rm_device'));
  });

  it('successful and failed logins, with the right context', async () => {
    const u = await registerVerifiedUser();
    const device = newDevice();
    await device.post(`${BASE}/login`).set('User-Agent', 'jest-agent/2.0').send({ identifier: u.data.email, password: u.data.password }).expect(200);
    await device.post(`${BASE}/login`).send({ identifier: u.data.email, password: 'WrongPass1' }).expect(401);

    const rows = await auditRows({ targetUserId: u.userId, action: { $in: ['auth.login', 'auth.login_failed'] } });
    const ok = rows.filter((r) => r.action === 'auth.login').at(-1);
    expect(ok).toMatchObject({ outcome: 'success', userAgent: 'jest-agent/2.0' });
    expect(ok?.metadata).toEqual({ method: 'password' });

    const failed = rows.find((r) => r.action === 'auth.login_failed');
    expect(failed).toMatchObject({ outcome: 'failure', actorType: 'anonymous' });
    expect(failed?.metadata).toMatchObject({ reason: 'invalid_credentials' });
  });

  it('failed logins for unknown identifiers store a digest, never the identifier or password', async () => {
    await newDevice().post(`${BASE}/login`).send({ identifier: 'stranger@example.com', password: 'Sup3rSecretGuess' }).expect(401);
    const rows = await auditRows({ action: 'auth.login_failed' });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.targetUserId).toBeUndefined();
    expect(rows[0]?.metadata).toEqual({ reason: 'invalid_credentials', identifierDigest: sha256('stranger@example.com') });
    expect(JSON.stringify(rows)).not.toMatch(/stranger|Sup3rSecretGuess/);
  });

  it('lockouts, unverified-email and suspended-account attempts', async () => {
    const u = await registerVerifiedUser();
    for (let i = 0; i < 5; i += 1) await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: 'WrongPass1' }).expect(401);
    await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password }).expect(429);
    const reasons = (await auditRows({ action: 'auth.login_failed' })).map((r) => (r.metadata as { reason: string }).reason);
    expect(reasons.filter((r) => r === 'invalid_credentials')).toHaveLength(5);
    expect(reasons).toContain('locked');
  });

  it('logout and logout-all', async () => {
    const a = await registerVerifiedUser();
    const b = await loginOnNewDevice(a);
    await b.device.post(`${BASE}/logout`).set(bearer(b.accessToken)).expect(200);
    await a.device.post(`${BASE}/logout-all`).set(bearer(a.accessToken)).send({ keepCurrent: true }).expect(200);

    const rows = await auditRows({ targetUserId: a.userId, action: { $in: ['auth.logout', 'auth.logout_all'] } });
    expect(rows.map((r) => r.action)).toEqual(['auth.logout', 'auth.logout_all']);
    expect(rows[0]?.sessionId).toBe(b.sessionId);
    expect(rows[1]?.metadata).toEqual({ keepCurrent: true });
  });

  it('password reset request, reset and change', async () => {
    const u = await registerVerifiedUser();
    await newDevice().post(`${BASE}/forgot-password`).send({ email: u.data.email }).expect(200);
    await waitForCalls(mocks.resetEmail, 1);
    await newDevice().post(`${BASE}/reset-password`)
      .send({ email: u.data.email, code: lastEmailCode(mocks.resetEmail), newPassword: 'BrandNew1Pass', confirmPassword: 'BrandNew1Pass' }).expect(200);
    const again = await loginOnNewDevice({ data: { ...u.data, password: 'BrandNew1Pass' } });
    await again.device.post(`${BASE}/change-password`).set(bearer(again.accessToken))
      .send({ currentPassword: 'BrandNew1Pass', newPassword: 'Another1Pass', confirmPassword: 'Another1Pass' }).expect(200);

    const actions = await actionsFor(u.userId);
    expect(actions).toEqual(expect.arrayContaining(['auth.password_reset_requested', 'auth.password_reset', 'auth.password_changed']));
    const reset = (await auditRows({ action: 'auth.password_reset' }))[0];
    expect(reset?.actorId?.toString()).toBe(u.userId);
  });

  it('does not log a reset request for an unknown email (nothing to attribute, nothing to leak)', async () => {
    await newDevice().post(`${BASE}/forgot-password`).send({ email: 'ghost@example.com' }).expect(200);
    expect(await auditRows({ action: 'auth.password_reset_requested' })).toHaveLength(0);
  });

  it('phone verification', async () => {
    const u = await registerVerifiedUser();
    await u.device.post(`${BASE}/phone/send-otp`).set(bearer(u.accessToken)).send({}).expect(200);
    await u.device.post(`${BASE}/phone/verify`).set(bearer(u.accessToken)).send({ code: lastSmsCode() }).expect(200);
    expect(await actionsFor(u.userId)).toContain('auth.phone_verified');
  });

  it('refresh-token reuse (a likely stolen token) is recorded as a failure', async () => {
    const u = await registerVerifiedUser();
    const stolen = cookieValue(await u.device.post(`${BASE}/refresh`).expect(200), 'rm_refresh');
    await u.device.post(`${BASE}/refresh`).expect(200);
    await request(app).post(`${BASE}/refresh`).set('Cookie', `rm_refresh=${stolen}`).expect(401);

    const row = (await auditRows({ action: 'auth.refresh_reuse_detected' }))[0];
    expect(row).toMatchObject({ outcome: 'failure', sessionId: u.sessionId });
    expect(row?.targetUserId?.toString()).toBe(u.userId);
  });

  it('account deletion', async () => {
    const u = await registerVerifiedUser();
    await softDeleteAccount(u.userId, 'user_request');
    expect(await actionsFor(u.userId)).toContain('account.deleted');
  });

  it('OAuth signup, login, link request, link and unlink', async () => {
    const identity = google({ email: 'audit-oauth@example.com' });
    const device = newDevice();
    let flow = await begin(device, 'google');
    expect(landing(await callback(device, 'google', identity, flow)).status).toBe('success');
    const token = (await device.post(`${BASE}/refresh`).expect(200)).body.data.accessToken as string;
    const user = (await device.get(`${BASE}/me`).set(bearer(token)).expect(200)).body.data.user;

    // second sign-in
    const d2 = newDevice();
    flow = await begin(d2, 'google');
    await callback(d2, 'google', identity, flow);

    // a link attempt against a password account (takeover guard)
    const owner = await registerVerifiedUser({ email: 'owner-audit@example.com' });
    const d3 = newDevice();
    flow = await begin(d3, 'google');
    const l = landing(await callback(d3, 'google', google({ email: 'owner-audit@example.com' }), flow));
    expect(l.status).toBe('link_required');

    // authenticated link + unlink on the password account
    const linkRes = await owner.device.post(`${BASE}/oauth/google/link`).set(bearer(owner.accessToken)).expect(200);
    const url = new URL(linkRes.body.data.authorizationUrl as string);
    await callback(owner.device, 'google', google(), { state: url.searchParams.get('state') as string, challenge: url.searchParams.get('code_challenge') as string });
    await owner.device.delete(`${BASE}/oauth/google`).set(bearer(owner.accessToken)).expect(200);

    expect(await actionsFor(user.id)).toEqual(expect.arrayContaining(['oauth.signup', 'oauth.login']));
    const ownerActions = await actionsFor(owner.userId);
    expect(ownerActions).toEqual(expect.arrayContaining(['oauth.link_requested', 'oauth.link', 'oauth.unlink']));

    const link = (await auditRows({ action: 'oauth.link' }))[0];
    expect(link?.metadata).toEqual({ provider: 'google', via: 'authenticated_session' });
  });

  it('rejected OAuth attempts (CSRF) are logged as failures with no user attached', async () => {
    const attacker = newDevice();
    const flow = await begin(attacker, 'google');
    await callback(newDevice(), 'google', google(), flow); // victim browser, no cookie
    const row = (await auditRows({ action: 'oauth.rejected' }))[0];
    expect(row).toMatchObject({ outcome: 'failure' });
    expect(row?.metadata).toEqual({ provider: 'google', reason: 'state_cookie_mismatch' });
  });

  it('admin occupation decisions name the admin and the user', async () => {
    const admin = await createAdmin();
    const u = await registerVerifiedUser();
    await u.device.put('/api/v1/occupation/declaration').set(bearer(u.accessToken)).send({ type: 'student', organization: 'IIT Delhi' }).expect(200);
    const sub = await u.device.post('/api/v1/occupation/documents').set(bearer(u.accessToken))
      .send({ documentType: 'student_id', documentUrl: 'https://res.cloudinary.com/rm/id.jpg' }).expect(201);
    await request(app).post(`/api/v1/admin/occupation-requests/${sub.body.data.request.id}/approve`).set(bearer(admin.accessToken)).send({}).expect(200);

    const row = (await auditRows({ action: 'admin.occupation_approve' }))[0];
    expect(row).toMatchObject({ actorType: 'admin' });
    expect(row?.actorId?.toString()).toBe(admin.userId);
    expect(row?.targetUserId?.toString()).toBe(u.userId);
    expect(await actionsFor(u.userId)).toEqual(expect.arrayContaining(['occupation.declared', 'occupation.document_submitted']));
  });
});

describe('secrets never reach the log', () => {
  it('sanitizeMetadata redacts secret-looking keys at any depth and truncates long values', () => {
    const out = sanitizeMetadata({
      reason: 'ok',
      password: 'p', newPassword: 'p', accessToken: 't', refreshToken: 't', otp: '123456', code: '123456', state: 's',
      authorization: 'Bearer x', cookie: 'c', passwordHash: 'h', ticket: 'k', codeVerifier: 'v', client_secret: 's',
      nested: { deeper: { token: 'x', keep: 'me' } },
      list: [{ secret: 'x', fine: 1 }],
      long: 'x'.repeat(1000),
      when: new Date('2026-01-01T00:00:00Z'),
    }) as Record<string, unknown>;

    for (const k of ['password', 'newPassword', 'accessToken', 'refreshToken', 'otp', 'code', 'state', 'authorization', 'cookie', 'passwordHash', 'ticket', 'codeVerifier', 'client_secret']) {
      expect(out[k]).toBe('[redacted]');
    }
    expect(out.reason).toBe('ok');
    expect(out.nested).toEqual({ deeper: { token: '[redacted]', keep: 'me' } });
    expect(out.list).toEqual([{ secret: '[redacted]', fine: 1 }]);
    expect((out.long as string).length).toBeLessThan(400);
    expect(out.when).toBe('2026-01-01T00:00:00.000Z');
  });

  it('after real flows, no password, token, OTP or session secret appears anywhere in the audit log', async () => {
    const u = await registerVerifiedUser();
    const signupCode = lastEmailCode(mocks.verifyEmail);
    const refreshed = await u.device.post(`${BASE}/refresh`).expect(200);
    const refreshSecret = cookieValue(refreshed, 'rm_refresh')!.split('.')[1] as string;
    await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: 'NotMyPassword1' }).expect(401);
    await newDevice().post(`${BASE}/forgot-password`).send({ email: u.data.email }).expect(200);
    await waitForCalls(mocks.resetEmail, 1);
    const resetCode = lastEmailCode(mocks.resetEmail);
    await newDevice().post(`${BASE}/reset-password`).send({ email: u.data.email, code: resetCode, newPassword: 'BrandNew1Pass', confirmPassword: 'BrandNew1Pass' }).expect(200);

    const dump = JSON.stringify(await auditRows());
    for (const secret of [u.data.password, 'NotMyPassword1', 'BrandNew1Pass', u.accessToken, refreshed.body.data.accessToken, refreshSecret, signupCode, resetCode]) {
      expect(dump).not.toContain(secret);
    }
  });

  it('no raw token, OTP or password is stored in MongoDB or Redis after a full session lifecycle', async () => {
    const u = await registerVerifiedUser();
    const otp = lastEmailCode(mocks.verifyEmail);
    const refreshed = await u.device.post(`${BASE}/refresh`).expect(200);
    const refreshSecret = cookieValue(refreshed, 'rm_refresh')!.split('.')[1] as string;
    await clearOtpCooldowns();
    await u.device.post(`${BASE}/phone/send-otp`).set(bearer(u.accessToken)).send({}).expect(200);
    const smsCode = lastSmsCode();

    const mongoDump: string[] = [];
    for (const c of Object.values(mongoose.connection.collections)) mongoDump.push(JSON.stringify(await c.find({}).toArray()));
    const redisDump = JSON.stringify(await Promise.all((await redis.keys('*')).map(async (k) => [k, await redis.get(k).catch(() => null), await redis.hgetall(k).catch(() => null)])));
    const everything = `${mongoDump.join('\n')}\n${redisDump}`;

    for (const secret of [u.data.password, u.accessToken, refreshed.body.data.accessToken, refreshSecret, otp, smsCode]) {
      expect(everything).not.toContain(secret);
    }
  });
});

describe('integrity', () => {
  it('is append-only: updates and deletes through the model are rejected', async () => {
    const u = await registerVerifiedUser();
    await auditRows();
    const row = await AuditLogModel.findOne({ targetUserId: u.userId });
    expect(row).toBeTruthy();

    await expect(AuditLogModel.updateOne({ _id: row?._id }, { outcome: 'failure' })).rejects.toThrow(/append-only/);
    await expect(AuditLogModel.updateMany({}, { action: 'nothing.happened' })).rejects.toThrow(/append-only/);
    await expect(AuditLogModel.findOneAndUpdate({ _id: row?._id }, { actorType: 'system' })).rejects.toThrow(/append-only/);
    await expect(AuditLogModel.replaceOne({ _id: row?._id }, { action: 'x', actorType: 'system' })).rejects.toThrow(/append-only/);
    await expect(AuditLogModel.deleteOne({ _id: row?._id })).rejects.toThrow(/append-only/);
    await expect(AuditLogModel.deleteMany({})).rejects.toThrow(/append-only/);
    await expect(AuditLogModel.findOneAndDelete({ _id: row?._id })).rejects.toThrow(/append-only/);

    row!.outcome = 'failure';
    await expect(row!.save()).rejects.toThrow(/append-only/);
    expect(await AuditLogModel.countDocuments({ targetUserId: u.userId })).toBeGreaterThan(0);
    expect((await AuditLogModel.findById(row?._id))?.outcome).toBe('success');
  });

  it('a failing audit write never breaks the request, and is reported loudly', async () => {
    const u = await registerVerifiedUser();
    const spy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const create = jest.spyOn(AuditLogModel, 'create').mockRejectedValue(new Error('disk full') as never);

    await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password }).expect(200);
    await auditRows().catch(() => undefined);

    expect(spy).toHaveBeenCalledWith('[audit] FAILED TO WRITE', 'auth.login', 'disk full');
    create.mockRestore();
    spy.mockRestore();
  });
});

describe('GET /admin/audit-logs', () => {
  it('lets an admin filter by user, action, outcome and date, newest first, with pagination', async () => {
    const admin = await createAdmin();
    const u = await registerVerifiedUser();
    await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: 'WrongPass1' }).expect(401);
    await auditRows();

    const byUser = await request(app).get('/api/v1/admin/audit-logs').query({ userId: u.userId }).set(bearer(admin.accessToken)).expect(200);
    expect(byUser.body.data.total).toBeGreaterThanOrEqual(4);
    const times = byUser.body.data.items.map((i: { createdAt: string }) => new Date(i.createdAt).getTime());
    expect([...times].sort((a, b) => b - a)).toEqual(times);

    const failures = await request(app).get('/api/v1/admin/audit-logs').query({ userId: u.userId, outcome: 'failure' }).set(bearer(admin.accessToken)).expect(200);
    expect(failures.body.data.items.map((i: { action: string }) => i.action)).toEqual(['auth.login_failed']);

    const byAction = await request(app).get('/api/v1/admin/audit-logs').query({ action: 'user.registered' }).set(bearer(admin.accessToken)).expect(200);
    expect(byAction.body.data.items.every((i: { action: string }) => i.action === 'user.registered')).toBe(true);

    const future = await request(app).get('/api/v1/admin/audit-logs').query({ from: new Date(Date.now() + 86_400_000).toISOString() }).set(bearer(admin.accessToken)).expect(200);
    expect(future.body.data.items).toEqual([]);

    const paged = await request(app).get('/api/v1/admin/audit-logs').query({ userId: u.userId, limit: 2, page: 2 }).set(bearer(admin.accessToken)).expect(200);
    expect(paged.body.data).toMatchObject({ page: 2, limit: 2 });
    expect(paged.body.data.items.length).toBeLessThanOrEqual(2);
  });

  it('validates filters and is admin-only', async () => {
    const admin = await createAdmin();
    const u = await registerVerifiedUser();
    await request(app).get('/api/v1/admin/audit-logs').query({ userId: 'nope' }).set(bearer(admin.accessToken)).expect(422);
    await request(app).get('/api/v1/admin/audit-logs').query({ limit: 5000 }).set(bearer(admin.accessToken)).expect(422);
    await request(app).get('/api/v1/admin/audit-logs').set(bearer(u.accessToken)).expect(403);
  });
});
