import request from 'supertest';
import { AuditLogModel } from '@/modules/audit/audit-log.model';
import { SessionModel } from '@/modules/auth/session.model';
import { ProfileModel } from '@/modules/profile/profile.model';
import { restoreAccount, softDeleteAccount } from '@/modules/users/account.service';
import { UserModel } from '@/modules/users/user.model';
import {
  BASE, PROFILE, app, auditRows, bearer, fullProfile, getProfile, minimalProfile, newDevice, patchProfile, postProfile, registerVerifiedUser,
} from './helpers';

describe('GET /profile/me', () => {
  it('returns the caller’s profile', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u).expect(201);
    const res = await getProfile(u).expect(200);
    expect(res.body.data.profile).toMatchObject({ firstName: 'Riya', age: 25, city: 'Delhi', completion: { score: 100, isComplete: true } });
    expect(res.body.data.profile.dateOfBirth).toBe(fullProfile().dateOfBirth); // the owner sees their own DOB
  });

  it('returns 404 PROFILE_NOT_FOUND (a clear signal to start onboarding) when none exists', async () => {
    const u = await registerVerifiedUser();
    const res = await getProfile(u).expect(404);
    expect(res.body.error.code).toBe('PROFILE_NOT_FOUND');
  });

  it('exposes no internals: no user id, revision, version key or credentials', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u).expect(201);
    const body = JSON.stringify((await getProfile(u).expect(200)).body);
    for (const leak of ['userId', 'revision', '__v', '_id', 'completionScore', 'passwordHash', u.data.email, u.data.phone, u.userId]) {
      expect(body).not.toContain(leak);
    }
  });

  it('reflects updates immediately', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u).expect(201);
    await patchProfile(u, { city: 'Pune' }).expect(200);
    expect((await getProfile(u).expect(200)).body.data.profile.city).toBe('Pune');
  });
});

describe('DELETE /profile', () => {
  it('deletes the profile and ONLY the profile: the account keeps working', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u).expect(201);
    const userBefore = await UserModel.findById(u.userId).lean();
    const sessionsBefore = await SessionModel.countDocuments({ userId: u.userId, revokedAt: null });

    const res = await u.device.delete(PROFILE).set(bearer(u.accessToken)).expect(200);
    expect(res.body.data.message).toMatch(/account is unchanged/i);

    expect(await ProfileModel.countDocuments({ userId: u.userId })).toBe(0);
    await getProfile(u).expect(404);

    // The User document is byte-for-byte the same, sessions are still alive and login still works.
    expect(await UserModel.findById(u.userId).lean()).toEqual(userBefore);
    expect(await SessionModel.countDocuments({ userId: u.userId, revokedAt: null })).toBe(sessionsBefore);
    await u.device.get(`${BASE}/me`).set(bearer(u.accessToken)).expect(200);
    await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password }).expect(200);
    await u.device.post(`${BASE}/refresh`).expect(200);
  });

  it('is a hard delete: no personal data is left behind in the collection', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u).expect(201);
    await u.device.delete(PROFILE).set(bearer(u.accessToken)).expect(200);
    expect(await ProfileModel.collection.countDocuments({})).toBe(0);
  });

  it('a second delete is a clean 404', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u).expect(201);
    await u.device.delete(PROFILE).set(bearer(u.accessToken)).expect(200);
    const res = await u.device.delete(PROFILE).set(bearer(u.accessToken)).expect(404);
    expect(res.body.error.code).toBe('PROFILE_NOT_FOUND');
  });

  it('lets the user start over with a fresh profile', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u, fullProfile({ firstName: 'Old' })).expect(201);
    await u.device.delete(PROFILE).set(bearer(u.accessToken)).expect(200);
    const res = await postProfile(u, minimalProfile({ firstName: 'New' })).expect(201);
    expect(res.body.data.profile).toMatchObject({ firstName: 'New', completion: { score: 10 } });
    expect(res.body.data.profile.bio).toBeUndefined(); // nothing carried over from the deleted one
  });

  it('only affects the caller’s own profile', async () => {
    const a = await registerVerifiedUser();
    const b = await registerVerifiedUser();
    await postProfile(a, fullProfile({ firstName: 'Anya' })).expect(201);
    await postProfile(b, fullProfile({ firstName: 'Bhavna' })).expect(201);
    await a.device.delete(PROFILE).set(bearer(a.accessToken)).expect(200);
    expect((await getProfile(b).expect(200)).body.data.profile.firstName).toBe('Bhavna');
  });

  it('returns 404 when there is no profile to delete, and writes no audit entry', async () => {
    const u = await registerVerifiedUser();
    await u.device.delete(PROFILE).set(bearer(u.accessToken)).expect(404);
    expect(await auditRows({ action: 'profile.deleted' })).toHaveLength(0);
  });

  it('records profile.deleted without keeping the deleted content in the log', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u).expect(201);
    await u.device.delete(PROFILE).set(bearer(u.accessToken)).expect(200);

    const row = (await auditRows({ action: 'profile.deleted' }))[0];
    expect(row).toMatchObject({ actorType: 'user', outcome: 'success' });
    expect(row?.actorId?.toString()).toBe(u.userId);
    expect(row?.metadata).toMatchObject({ completionScore: 100, revision: 0 });
    expect(JSON.stringify(await AuditLogModel.find({}).lean())).not.toMatch(/Riya|Sharma|Delhi|coffee/);
  });
});

describe('profile vs account lifecycle', () => {
  it('a soft-deleted account locks the profile away without destroying it; restoring brings it back', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u).expect(201);

    await softDeleteAccount(u.userId, 'user_request');
    const blocked = await request(app).get(`${PROFILE}/me`).set(bearer(u.accessToken)).expect(401);
    expect(blocked.body.error.code).toBe('SESSION_REVOKED');
    expect(await ProfileModel.countDocuments({ userId: u.userId })).toBe(1); // retained for the restore window

    await restoreAccount(u.userId);
    const login = await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password }).expect(200);
    const res = await request(app).get(`${PROFILE}/me`).set(bearer(login.body.data.accessToken)).expect(200);
    expect(res.body.data.profile.firstName).toBe('Riya');
  });
});
