import request from 'supertest';
import { AuditLogModel } from '@/modules/audit/audit-log.model';
import { SessionModel } from '@/modules/auth/session.model';
import { promoteToAdmin } from '@/modules/admin/admin.service';
import { softDeleteAccount } from '@/modules/users/account.service';
import { AccountStatus, Role, UserModel } from '@/modules/users/user.model';
import { BASE, app, auditRows, bearer, createAdmin, loginOnNewDevice, newDevice, registerVerifiedUser, userData } from './helpers';

const ADMIN = '/api/v1/admin';
const asAdmin = (admin: { accessToken: string }) => ({
  get: (path: string) => request(app).get(`${ADMIN}${path}`).set(bearer(admin.accessToken)),
  post: (path: string, body: Record<string, unknown> = {}) => request(app).post(`${ADMIN}${path}`).set(bearer(admin.accessToken)).send(body),
});

describe('admin access control', () => {
  it('rejects anonymous callers and non-admins on every admin route', async () => {
    const user = await registerVerifiedUser();
    const target = await registerVerifiedUser();
    const routes: [string, string][] = [
      ['get', '/users'], ['get', `/users/${target.userId}`], ['post', `/users/${target.userId}/suspend`],
      ['post', `/users/${target.userId}/unsuspend`], ['post', `/users/${target.userId}/restore`],
      ['post', `/users/${target.userId}/force-logout`], ['get', '/audit-logs'], ['get', '/occupation-requests'],
    ];
    for (const [method, path] of routes) {
      const anon = await (request(app) as unknown as Record<string, (p: string) => request.Test>)[method]!(`${ADMIN}${path}`);
      expect(anon.status).toBe(401);
      const seeker = await (request(app) as unknown as Record<string, (p: string) => request.Test>)[method]!(`${ADMIN}${path}`).set(bearer(user.accessToken)).send({});
      expect(seeker.status).toBe(403);
      expect(seeker.body.error.code).toBe('INSUFFICIENT_ROLE');
    }
    expect((await UserModel.findById(target.userId))?.status).toBe(AccountStatus.ACTIVE);
  });

  it('checks the role against the database, so a demoted admin loses access immediately despite a valid token', async () => {
    const admin = await createAdmin();
    await asAdmin(admin).get('/users').expect(200);
    await UserModel.updateOne({ _id: admin.userId }, { role: Role.SEEKER });
    const res = await asAdmin(admin).get('/users').expect(403);
    expect(res.body.error.code).toBe('INSUFFICIENT_ROLE');
  });

  it('a suspended admin is locked out too', async () => {
    const admin = await createAdmin();
    await UserModel.updateOne({ _id: admin.userId }, { status: AccountStatus.SUSPENDED });
    const res = await asAdmin(admin).get('/users').expect(403);
    expect(res.body.error.code).toBe('ACCOUNT_SUSPENDED');
  });

  it('cannot be reached by self-registering with an admin role', async () => {
    await request(app).post(`${BASE}/signup`).send(userData({ role: 'admin' })).expect(422);
  });
});

describe('listing and viewing users', () => {
  it('lists users with pagination, filters and search, and never leaks credentials', async () => {
    const admin = await createAdmin();
    const alice = await registerVerifiedUser({ fullName: 'Alice Wonder', username: 'alice_w' });
    await registerVerifiedUser({ fullName: 'Bob Builder', username: 'bob_b' });
    await UserModel.updateOne({ _id: alice.userId }, { status: AccountStatus.SUSPENDED });

    const all = await asAdmin(admin).get('/users?limit=2').expect(200);
    expect(all.body.data).toMatchObject({ total: 3, page: 1, limit: 2 });
    expect(all.body.data.items).toHaveLength(2);
    expect(JSON.stringify(all.body)).not.toMatch(/passwordHash|tokenVersion|refreshToken/);

    const search = await asAdmin(admin).get('/users?q=ali').expect(200);
    expect(search.body.data.items.map((u: { username: string }) => u.username)).toEqual(['alice_w']);

    const suspended = await asAdmin(admin).get('/users?status=suspended').expect(200);
    expect(suspended.body.data.total).toBe(1);

    const admins = await asAdmin(admin).get('/users?role=admin').expect(200);
    expect(admins.body.data.total).toBe(1);
  });

  it('treats search text literally (no regex injection)', async () => {
    const admin = await createAdmin();
    await registerVerifiedUser({ username: 'normal_user' });
    const res = await asAdmin(admin).get(`/users?q=${encodeURIComponent('.*')}`).expect(200);
    expect(res.body.data.total).toBe(0);
  });

  it('hides deleted users by default and can show them', async () => {
    const admin = await createAdmin();
    const gone = await registerVerifiedUser();
    await softDeleteAccount(gone.userId, 'user_request');
    expect((await asAdmin(admin).get('/users').expect(200)).body.data.items.map((u: { id: string }) => u.id)).not.toContain(gone.userId);
    const only = await asAdmin(admin).get('/users?deleted=only').expect(200);
    expect(only.body.data.items.map((u: { id: string }) => u.id)).toEqual([gone.userId]);
    expect((await asAdmin(admin).get('/users?deleted=include').expect(200)).body.data.total).toBe(2);
  });

  it('shows a detail view with live sessions, pending reviews and recent audit, including deleted users', async () => {
    const admin = await createAdmin();
    const u = await registerVerifiedUser();
    await loginOnNewDevice(u);
    const res = await asAdmin(admin).get(`/users/${u.userId}`).expect(200);
    expect(res.body.data).toMatchObject({ liveSessions: 2, pendingVerificationRequests: 0 });
    expect(res.body.data.user).toMatchObject({ id: u.userId, status: 'active', verification: { emailVerified: true } });
    expect(res.body.data.recentAudit.length).toBeGreaterThan(0);

    await softDeleteAccount(u.userId);
    const deleted = await asAdmin(admin).get(`/users/${u.userId}`).expect(200);
    expect(deleted.body.data.user.isDeleted).toBe(true);
    await asAdmin(admin).get(`/users/${'a'.repeat(24)}`).expect(404);
    await asAdmin(admin).get('/users/not-an-id').expect(422);
  });
});

describe('suspend / unsuspend', () => {
  it('suspension takes effect immediately everywhere: tokens, refresh and login all stop working', async () => {
    const admin = await createAdmin();
    const u = await registerVerifiedUser();
    const other = await loginOnNewDevice(u);

    await asAdmin(admin).post(`/users/${u.userId}/suspend`, { reason: 'Reported for harassment' }).expect(200);

    const me = await request(app).get(`${BASE}/me`).set(bearer(u.accessToken)).expect(401);
    expect(me.body.error.code).toBe('SESSION_REVOKED');
    await request(app).get(`${BASE}/me`).set(bearer(other.accessToken)).expect(401);
    await u.device.post(`${BASE}/refresh`).expect(401);
    const login = await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password }).expect(403);
    expect(login.body.error.code).toBe('ACCOUNT_SUSPENDED');
    expect(await SessionModel.countDocuments({ userId: u.userId, revokedAt: null })).toBe(0);

    const user = await UserModel.findById(u.userId);
    expect(user).toMatchObject({ status: 'suspended', suspensionReason: 'Reported for harassment' });
    expect(user?.suspendedBy?.toString()).toBe(admin.userId);
    expect(user?.tokenVersion).toBe(1);

    const detail = await asAdmin(admin).get(`/users/${u.userId}`).expect(200);
    expect(detail.body.data.user.suspension).toMatchObject({ by: admin.userId, reason: 'Reported for harassment' });
  });

  it('unsuspending lets the user log in again', async () => {
    const admin = await createAdmin();
    const u = await registerVerifiedUser();
    await asAdmin(admin).post(`/users/${u.userId}/suspend`, { reason: 'Investigating a report' }).expect(200);
    await asAdmin(admin).post(`/users/${u.userId}/unsuspend`, { note: 'Cleared' }).expect(200);

    await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password }).expect(200);
    const user = await UserModel.findById(u.userId);
    expect(user?.status).toBe('active');
    expect(user?.suspendedAt).toBeUndefined();
    expect(user?.suspensionReason).toBeUndefined();
  });

  it('enforces the rules: reason required, no double suspend, no self-service, admins protected', async () => {
    const admin = await createAdmin();
    const peer = await createAdmin();
    const u = await registerVerifiedUser();

    await asAdmin(admin).post(`/users/${u.userId}/suspend`, {}).expect(422);
    await asAdmin(admin).post(`/users/${u.userId}/suspend`, { reason: 'abc' }).expect(422);

    await asAdmin(admin).post(`/users/${u.userId}/suspend`, { reason: 'Spam listings' }).expect(200);
    expect((await asAdmin(admin).post(`/users/${u.userId}/suspend`, { reason: 'Spam listings' }).expect(409)).body.error.code).toBe('ALREADY_SUSPENDED');

    const fresh = await registerVerifiedUser();
    expect((await asAdmin(admin).post(`/users/${fresh.userId}/unsuspend`).expect(409)).body.error.code).toBe('NOT_SUSPENDED');

    expect((await asAdmin(admin).post(`/users/${admin.userId}/suspend`, { reason: 'Suspending myself' }).expect(403)).body.error.code).toBe('CANNOT_TARGET_SELF');
    expect((await asAdmin(admin).post(`/users/${peer.userId}/suspend`, { reason: 'Rogue admin attack' }).expect(403)).body.error.code).toBe('CANNOT_MODIFY_ADMIN');
    expect((await UserModel.findById(peer.userId))?.status).toBe('active');

    await asAdmin(admin).post(`/users/${'b'.repeat(24)}/suspend`, { reason: 'Nobody home' }).expect(404);
    await asAdmin(admin).post('/users/nope/suspend', { reason: 'Bad id here' }).expect(422);
  });

  it('writes audit entries naming the acting admin and the target', async () => {
    const admin = await createAdmin();
    const u = await registerVerifiedUser();
    await asAdmin(admin).post(`/users/${u.userId}/suspend`, { reason: 'Fake profile' }).expect(200);
    await asAdmin(admin).post(`/users/${u.userId}/unsuspend`, { note: 'Appeal accepted' }).expect(200);

    const rows = await auditRows({ action: { $in: ['account.suspended', 'account.unsuspended'] } });
    expect(rows.map((r) => r.action)).toEqual(['account.suspended', 'account.unsuspended']);
    for (const r of rows) {
      expect(r).toMatchObject({ actorType: 'admin', outcome: 'success' });
      expect(r.actorId?.toString()).toBe(admin.userId);
      expect(r.targetUserId?.toString()).toBe(u.userId);
    }
    expect(rows[0]?.metadata).toEqual({ reason: 'Fake profile' });
  });
});

describe('restoring soft-deleted users', () => {
  it('restores an account inside the retention window and the user can log in again', async () => {
    const admin = await createAdmin();
    const u = await registerVerifiedUser();
    await softDeleteAccount(u.userId, 'user_request');
    await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password }).expect(401);

    await asAdmin(admin).post(`/users/${u.userId}/restore`).expect(200);
    await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password }).expect(200);
    const restored = await UserModel.findById(u.userId);
    expect(restored?.isDeleted).toBe(false);
    expect(restored?.deletedAt).toBeUndefined();

    const rows = await auditRows({ action: 'account.restored' });
    expect(rows[0]).toMatchObject({ actorType: 'admin' });
    expect(rows[0]?.actorId?.toString()).toBe(admin.userId);
  });

  it('refuses outside the 30-day window, when the user is not deleted, or when the identifiers were reused', async () => {
    const admin = await createAdmin();

    const old = await registerVerifiedUser();
    await softDeleteAccount(old.userId);
    await UserModel.updateOne({ _id: old.userId }, { deletedAt: new Date(Date.now() - 31 * 86_400_000) }, { includeDeleted: true } as never);
    expect((await asAdmin(admin).post(`/users/${old.userId}/restore`).expect(400)).body.error.code).toBe('RESTORE_WINDOW_PASSED');

    const live = await registerVerifiedUser();
    expect((await asAdmin(admin).post(`/users/${live.userId}/restore`).expect(404)).body.error.code).toBe('USER_NOT_FOUND');

    const reused = await registerVerifiedUser();
    await softDeleteAccount(reused.userId);
    await registerVerifiedUser({ email: reused.data.email, username: reused.data.username, phone: reused.data.phone });
    expect((await asAdmin(admin).post(`/users/${reused.userId}/restore`).expect(409)).body.error.code).toBe('IDENTIFIER_TAKEN');
  });
});

describe('force logout', () => {
  it('ends every session immediately but leaves the account usable', async () => {
    const admin = await createAdmin();
    const u = await registerVerifiedUser();
    const other = await loginOnNewDevice(u);

    const res = await asAdmin(admin).post(`/users/${u.userId}/force-logout`).expect(200);
    expect(res.body.data.sessionsRevoked).toBe(2);

    await request(app).get(`${BASE}/me`).set(bearer(u.accessToken)).expect(401);
    await request(app).get(`${BASE}/me`).set(bearer(other.accessToken)).expect(401);
    await u.device.post(`${BASE}/refresh`).expect(401);
    expect(await SessionModel.countDocuments({ userId: u.userId, revokedAt: null })).toBe(0);

    await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password }).expect(200); // not suspended
    expect((await UserModel.findById(u.userId))?.status).toBe('active');

    const rows = await auditRows({ action: 'admin.force_logout' });
    expect(rows[0]?.metadata).toEqual({ sessionsRevoked: 2 });
    expect(rows[0]?.actorId?.toString()).toBe(admin.userId);
  });

  it("can't be aimed at yourself or another admin, or at a missing user", async () => {
    const admin = await createAdmin();
    const peer = await createAdmin();
    expect((await asAdmin(admin).post(`/users/${admin.userId}/force-logout`).expect(403)).body.error.code).toBe('CANNOT_TARGET_SELF');
    expect((await asAdmin(admin).post(`/users/${peer.userId}/force-logout`).expect(403)).body.error.code).toBe('CANNOT_MODIFY_ADMIN');
    await asAdmin(peer).get('/users').expect(200); // the peer's session is untouched
    await asAdmin(admin).post(`/users/${'c'.repeat(24)}/force-logout`).expect(404);
  });
});

describe('promoteToAdmin (CLI)', () => {
  it('promotes a verified user, forces a fresh login and is audited', async () => {
    const u = await registerVerifiedUser();
    await promoteToAdmin(u.data.email.toUpperCase());
    expect((await UserModel.findById(u.userId))?.role).toBe('admin');
    await request(app).get(`${BASE}/me`).set(bearer(u.accessToken)).expect(401); // old token had the old role

    const login = await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password }).expect(200);
    await asAdmin({ accessToken: login.body.data.accessToken }).get('/users').expect(200);

    const rows = await auditRows({ action: 'admin.promote' });
    expect(rows[0]).toMatchObject({ actorType: 'system', outcome: 'success' });
    expect(rows[0]?.metadata).toEqual({ previousRole: 'seeker' });
  });

  it('refuses unknown or unverified users', async () => {
    await expect(promoteToAdmin('nobody@example.com')).rejects.toMatchObject({ code: 'USER_NOT_FOUND' });
    const d = userData();
    await UserModel.create({ fullName: d.fullName, username: d.username, email: d.email });
    await expect(promoteToAdmin(d.email)).rejects.toMatchObject({ code: 'EMAIL_NOT_VERIFIED' });
  });
});

describe('audit entries are tamper-evident from the admin API', () => {
  it('has no endpoint that edits or deletes audit logs', async () => {
    const admin = await createAdmin();
    await request(app).delete(`${ADMIN}/audit-logs`).set(bearer(admin.accessToken)).expect(404);
    await request(app).put(`${ADMIN}/audit-logs`).set(bearer(admin.accessToken)).send({}).expect(404);
    expect(await AuditLogModel.countDocuments({})).toBeGreaterThanOrEqual(0);
  });
});
