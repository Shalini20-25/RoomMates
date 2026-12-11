import mongoose from 'mongoose';
import request from 'supertest';
import { ProfileModel } from '@/modules/profile/profile.model';
import { issueSession } from '@/modules/auth/token.service';
import { AccountStatus, UserModel } from '@/modules/users/user.model';
import {
  ONBOARDING, PROFILE, app, auditRows, bearer, createAdmin, fullProfile, getProfile, minimalProfile, newDevice, patchProfile, postProfile,
  registerVerifiedUser, userData,
} from './helpers';

const ROUTES: [string, string][] = [
  ['get', `${PROFILE}/me`], ['get', `${PROFILE}/completion`], ['post', PROFILE], ['patch', PROFILE], ['delete', PROFILE], ['get', `${ONBOARDING}/status`],
];
const call = (method: string, path: string) => (request(app) as unknown as Record<string, (p: string) => request.Test>)[method]!(path);

describe('authentication is required on every route', () => {
  it.each(ROUTES)('%s %s → 401 without a token', async (method, path) => {
    const res = await call(method, path).send({});
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('TOKEN_MISSING');
  });

  it.each(ROUTES)('%s %s → 401 with a malformed or forged token', async (method, path) => {
    const bad = await call(method, path).set(bearer('garbage')).send({});
    expect(bad.status).toBe(401);
    const forged = await call(method, path).set(bearer('eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.')).send({});
    expect(forged.status).toBe(401);
  });

  it('a revoked session stops working immediately on profile routes', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u).expect(201);
    await u.device.post('/api/v1/auth/logout').set(bearer(u.accessToken)).expect(200);
    const res = await getProfile(u).expect(401);
    expect(res.body.error.code).toBe('SESSION_REVOKED');
  });
});

describe('account state gates', () => {
  async function unverifiedToken() {
    const d = userData();
    const user = await UserModel.create({ fullName: d.fullName, username: d.username, email: d.email });
    const tokens = await issueSession(user, { ip: '127.0.0.1', userAgent: 'jest', deviceId: `unverified-${d.username}-000000` }, false);
    return tokens.accessToken;
  }

  it.each(ROUTES.filter(([, p]) => p.startsWith(PROFILE)))('%s %s → 403 EMAIL_NOT_VERIFIED for an unverified account', async (method, path) => {
    const res = await call(method, path).set(bearer(await unverifiedToken())).send(minimalProfile());
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    expect(await ProfileModel.countDocuments({})).toBe(0);
  });

  it('a suspended account cannot read or write profile data, even with a still-valid token', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u).expect(201);
    await UserModel.updateOne({ _id: u.userId }, { status: AccountStatus.SUSPENDED });
    for (const [method, path] of ROUTES.filter(([, p]) => p.startsWith(PROFILE))) {
      const res = await call(method, path).set(bearer(u.accessToken)).send({ city: 'Pune' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ACCOUNT_SUSPENDED');
    }
    expect((await ProfileModel.findOne({ userId: u.userId }))?.city).toBe('Delhi');
  });
});

describe('a user can only reach their own profile', () => {
  it('there is no route that takes a profile or user id', async () => {
    const a = await registerVerifiedUser();
    const b = await registerVerifiedUser();
    await postProfile(a, fullProfile({ firstName: 'Anya' })).expect(201);
    await postProfile(b, fullProfile({ firstName: 'Bhavna' })).expect(201);
    const bProfile = await ProfileModel.findOne({ userId: b.userId });

    for (const id of [b.userId, bProfile!._id.toString()]) {
      await a.device.get(`${PROFILE}/${id}`).set(bearer(a.accessToken)).expect(404);
      await a.device.patch(`${PROFILE}/${id}`).set(bearer(a.accessToken)).send({ city: 'Hacked' }).expect(404);
      await a.device.delete(`${PROFILE}/${id}`).set(bearer(a.accessToken)).expect(404);
    }
    expect((await ProfileModel.findOne({ userId: b.userId }))?.city).toBe('Delhi');
    expect(await ProfileModel.countDocuments({})).toBe(2);
  });

  it('ignores ids smuggled in the query string or headers', async () => {
    const a = await registerVerifiedUser();
    const b = await registerVerifiedUser();
    await postProfile(a, fullProfile({ firstName: 'Anya' })).expect(201);
    await postProfile(b, fullProfile({ firstName: 'Bhavna' })).expect(201);

    const res = await a.device.get(`${PROFILE}/me`).query({ userId: b.userId, id: b.userId }).set(bearer(a.accessToken)).set('X-User-Id', b.userId).expect(200);
    expect(res.body.data.profile.firstName).toBe('Anya');
    await a.device.patch(PROFILE).query({ userId: b.userId }).set(bearer(a.accessToken)).send({ city: 'Mine' }).expect(200);
    expect((await ProfileModel.findOne({ userId: a.userId }))?.city).toBe('Mine');
    expect((await ProfileModel.findOne({ userId: b.userId }))?.city).toBe('Delhi');
  });

  it('a userId in the body is rejected, so a profile can never be created for or moved to someone else', async () => {
    const a = await registerVerifiedUser();
    const b = await registerVerifiedUser();
    await postProfile(a, minimalProfile({ userId: b.userId })).expect(422);
    await postProfile(a, minimalProfile()).expect(201);
    await patchProfile(a, { userId: b.userId }).expect(422);
    expect(await ProfileModel.countDocuments({ userId: b.userId })).toBe(0);
    expect(await ProfileModel.countDocuments({ userId: a.userId })).toBe(1);
  });

  it('each user’s reads, updates and deletes never touch anyone else’s data', async () => {
    const a = await registerVerifiedUser();
    const b = await registerVerifiedUser();
    await postProfile(a, fullProfile({ firstName: 'Anya', city: 'Delhi' })).expect(201);
    await postProfile(b, fullProfile({ firstName: 'Bhavna', city: 'Mumbai' })).expect(201);
    await patchProfile(a, { bio: 'Only mine, thanks.' }).expect(200);
    expect((await getProfile(b).expect(200)).body.data.profile).toMatchObject({ firstName: 'Bhavna', city: 'Mumbai', bio: fullProfile().bio });
    await a.device.delete(PROFILE).set(bearer(a.accessToken)).expect(200);
    expect((await getProfile(b).expect(200)).body.data.profile.firstName).toBe('Bhavna');
  });

  it('an admin token gets no special read access to profiles through these routes', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u).expect(201);
    const admin = await createAdmin();
    const res = await request(app).get(`${PROFILE}/me`).set(bearer(admin.accessToken)).expect(404);
    expect(res.body.error.code).toBe('PROFILE_NOT_FOUND'); // the admin has no profile of their own; they never see u's
  });
});

describe('injection and hostile input', () => {
  it.each([
    [{ firstName: { $gt: '' } }],
    [{ firstName: { $ne: null } }],
    [{ firstName: ['a', 'b'] }],
    [{ city: { $where: 'sleep(1000)' } }],
    [{ budgetMin: { $gt: 0 } }],
    [{ gender: { $in: ['male'] } }],
    [{ preferredLocations: { $each: ['x'] } }],
    [{ 'bio.$': 'x' }],
    [{ '$set': { role: 'admin' } }],
  ])('operator/injection payload %j is rejected and nothing is stored', async (payload) => {
    const u = await registerVerifiedUser();
    await postProfile(u, minimalProfile(payload)).expect(422);
    expect(await ProfileModel.countDocuments({})).toBe(0);
    await postProfile(u, minimalProfile()).expect(201);
    await patchProfile(u, payload).expect(422);
    expect((await ProfileModel.findOne({ userId: u.userId }))?.firstName).toBe('Riya');
  });

  it('script and markup in free text never makes it into the database', async () => {
    // One user per field: rejected attempts count toward the rate limit too (by design), so don't exhaust one quota.
    for (const field of ['firstName', 'lastName', 'displayName', 'city', 'state', 'bio', 'company', 'college']) {
      const u = await registerVerifiedUser();
      await postProfile(u, minimalProfile({ [field]: '<script>alert(document.cookie)</script>' })).expect(422);
      await postProfile(u, minimalProfile({ [field]: '<img src=x onerror=alert(1)>' })).expect(422);
    }
    expect(await ProfileModel.countDocuments({})).toBe(0);
  });

  it('rejected attempts count toward the rate limit, so validation errors cannot be probed without limit', async () => {
    const u = await registerVerifiedUser();
    for (let i = 0; i < 10; i += 1) await postProfile(u, minimalProfile({ firstName: '<b>' })).expect(422);
    await postProfile(u, minimalProfile({ firstName: '<b>' })).expect(429);
  });

  it('text spoofing characters (bidi overrides, zero-width) are removed before storage', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u, minimalProfile({ bio: 'safe\u202Etxt.exe\u202D text\u200B' })).expect(201);
    const stored = await ProfileModel.findOne({ userId: u.userId }).lean();
    expect(stored?.bio).toBe('safetxt.exe text');
    expect(stored?.bio).not.toMatch(/[\u202A-\u202E\u2066-\u2069\u200B]/);
  });

  it('oversized and malformed bodies are refused', async () => {
    const u = await registerVerifiedUser();
    await u.device.post(PROFILE).set(bearer(u.accessToken)).send({ ...minimalProfile(), bio: 'x'.repeat(20_000) }).expect(413);
    await u.device.post(PROFILE).set(bearer(u.accessToken)).set('Content-Type', 'application/json').send('{"firstName":').expect(400);
  });
});

describe('rate limiting', () => {
  it('limits profile creation per user (10 per hour) without affecting other users', async () => {
    const u = await registerVerifiedUser();
    for (let i = 0; i < 10; i += 1) {
      await postProfile(u, minimalProfile()).expect(201);
      await u.device.delete(PROFILE).set(bearer(u.accessToken)).expect(200);
    }
    const blocked = await postProfile(u, minimalProfile()).expect(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
    expect(blocked.headers['retry-after']).toBeDefined();

    const other = await registerVerifiedUser();
    await postProfile(other, minimalProfile()).expect(201);
  });

  it('limits profile deletion per user', async () => {
    const u = await registerVerifiedUser();
    for (let i = 0; i < 10; i += 1) await u.device.delete(PROFILE).set(bearer(u.accessToken)).expect(404);
    await u.device.delete(PROFILE).set(bearer(u.accessToken)).expect(429);
  });

  it('limits updates per user (60 per hour)', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u, minimalProfile()).expect(201);
    for (let i = 0; i < 60; i += 1) await patchProfile(u, { city: `City ${i % 2 ? 'A' : 'B'}${i}` }).expect(200);
    await patchProfile(u, { city: 'One More' }).expect(429);
  });
});

describe('audit trail', () => {
  it('records create, update, complete and delete, each attributed to the right user, and never contains profile content', async () => {
    const u = await registerVerifiedUser();
    const other = await registerVerifiedUser();
    await postProfile(other, minimalProfile({ firstName: 'Someone', lastName: 'Else' })).expect(201);

    await postProfile(u, fullProfile({ budgetMin: undefined, budgetMax: undefined })).expect(201);
    await patchProfile(u, { budgetMin: 8000, budgetMax: 15000, bio: 'Quiet, tidy and friendly person.' }).expect(200);
    await u.device.delete(PROFILE).set(bearer(u.accessToken)).expect(200);

    const rows = await auditRows({ actorId: new mongoose.Types.ObjectId(u.userId), action: /^profile\./ });
    expect(rows.map((r) => r.action)).toEqual(['profile.created', 'profile.updated', 'profile.completed', 'profile.deleted']);
    for (const r of rows) {
      expect(r).toMatchObject({ actorType: 'user', outcome: 'success' });
      expect(r.targetUserId?.toString()).toBe(u.userId);
      expect(r.ip).toBeTruthy();
    }
    expect((rows[1]?.metadata as { changedFields: string[] }).changedFields.sort()).toEqual(['bio', 'budgetMax', 'budgetMin']);
    expect(rows[1]?.metadata).toMatchObject({ completionBefore: 92, completionAfter: 100 });

    const everything = JSON.stringify(await auditRows());
    for (const content of ['Riya', 'Sharma', 'Delhi', 'Quiet, tidy', 'cloudinary', 'Lajpat', 'Someone']) expect(everything).not.toContain(content);
  });

  it('failed (rejected) writes leave no profile and no success entry', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u, minimalProfile({ gender: 'robot' })).expect(422);
    expect(await ProfileModel.countDocuments({})).toBe(0);
    expect(await auditRows({ action: /^profile\./ })).toHaveLength(0);
  });
});

describe('the database is the last line of defence', () => {
  it('a unique index makes a second profile per user impossible even if application code is bypassed', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u, minimalProfile()).expect(201);
    const doc = await ProfileModel.findOne({ userId: u.userId }).lean();
    await expect(ProfileModel.collection.insertOne({ ...doc, _id: new mongoose.Types.ObjectId() })).rejects.toMatchObject({ code: 11000 });
    expect(await ProfileModel.countDocuments({ userId: u.userId })).toBe(1);
  });

  it('schema validators reject bad data written straight through the model', async () => {
    const u = await registerVerifiedUser();
    const base = { userId: u.userId, firstName: 'R', lastName: 'S', displayName: 'R S.', dateOfBirth: new Date('2000-01-01') };
    await expect(ProfileModel.create({ ...base, gender: 'robot' } as never)).rejects.toThrow(/gender/);
    await expect(ProfileModel.create({ ...base, budgetMin: -5 })).rejects.toThrow(/budgetMin/);
    await expect(ProfileModel.create({ ...base, budgetMax: 5_000_000 })).rejects.toThrow(/budgetMax/);
    await expect(ProfileModel.create({ ...base, preferredAgeMin: 12 })).rejects.toThrow(/preferredAgeMin/);
    await expect(ProfileModel.create({ ...base, bio: 'x'.repeat(501) })).rejects.toThrow(/bio/);
    await expect(ProfileModel.create({ ...base, preferredLocations: Array.from({ length: 11 }, (_v, i) => `L${i}`) })).rejects.toThrow(/locations/i);
    expect(await ProfileModel.countDocuments({})).toBe(0);
  });
});

describe('new-device access sanity', () => {
  it('a second device of the same user sees the same single profile', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u).expect(201);
    const d2 = newDevice();
    const login = await d2.post('/api/v1/auth/login').send({ identifier: u.data.email, password: u.data.password }).expect(200);
    const res = await d2.get(`${PROFILE}/me`).set(bearer(login.body.data.accessToken)).expect(200);
    expect(res.body.data.profile.firstName).toBe('Riya');
  });
});
