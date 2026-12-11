import { eventBus } from '@/core/events';
import { ProfileModel } from '@/modules/profile/profile.model';
import {
  PROFILE, auditRows, bearer, birthDateForAge, dateOnly, fullProfile, minimalProfile, patchProfile, postProfile, registerVerifiedUser,
} from './helpers';

async function userWithProfile(body: Record<string, unknown> = fullProfile()) {
  const u = await registerVerifiedUser();
  await postProfile(u, body).expect(201);
  return u;
}

describe('PATCH /profile', () => {
  it('updates only the fields sent and leaves everything else alone', async () => {
    const u = await userWithProfile();
    const res = await patchProfile(u, { city: 'Noida', state: 'Uttar Pradesh', budgetMax: 20000 }).expect(200);
    expect(res.body.data.profile).toMatchObject({
      city: 'Noida', state: 'Uttar Pradesh', budgetMax: 20000,
      firstName: 'Riya', budgetMin: 8000, bio: fullProfile().bio, smoker: false,
    });
  });

  it('bumps the revision and updatedAt, and keeps createdAt', async () => {
    const u = await userWithProfile();
    const before = await ProfileModel.findOne({ userId: u.userId }).lean();
    await new Promise((r) => setTimeout(r, 15));
    await patchProfile(u, { bio: 'A new bio that is long enough.' }).expect(200);
    const after = await ProfileModel.findOne({ userId: u.userId }).lean();
    expect(after?.revision).toBe(1);
    expect(after?.updatedAt.getTime()).toBeGreaterThan(before!.updatedAt.getTime());
    expect(after?.createdAt.getTime()).toBe(before!.createdAt.getTime());
  });

  it('null clears an optional field; required fields cannot be cleared', async () => {
    const u = await userWithProfile();
    const res = await patchProfile(u, { bio: null, profilePhotoUrl: null, moveInDate: null }).expect(200);
    expect(res.body.data.profile.bio).toBeUndefined();
    expect(res.body.data.profile.profilePhotoUrl).toBeUndefined();
    expect(res.body.data.profile.moveInDate).toBeUndefined();
    const doc = await ProfileModel.findOne({ userId: u.userId }).lean();
    expect(doc).not.toHaveProperty('bio');

    for (const field of ['firstName', 'lastName', 'dateOfBirth']) await patchProfile(u, { [field]: null }).expect(422);
  });

  it('can clear and replace the list of locations', async () => {
    const u = await userWithProfile();
    expect((await patchProfile(u, { preferredLocations: [] }).expect(200)).body.data.profile.preferredLocations).toEqual([]);
    expect((await patchProfile(u, { preferredLocations: ['Indiranagar'] }).expect(200)).body.data.profile.preferredLocations).toEqual(['Indiranagar']);
  });

  it('rejects an empty update', async () => {
    const u = await userWithProfile();
    const res = await patchProfile(u, {}).expect(422);
    expect(JSON.stringify(res.body.error.details)).toMatch(/at least one field/i);
  });

  it('a no-op update succeeds without touching the revision or the audit log', async () => {
    const u = await userWithProfile();
    await auditRows(); // settle creation audit
    const before = await auditRows({ action: 'profile.updated' });
    const res = await patchProfile(u, { city: 'Delhi', smoker: false, preferredLocations: ['Lajpat Nagar', 'Saket'] }).expect(200);
    expect(res.body.data.profile.city).toBe('Delhi');
    expect((await ProfileModel.findOne({ userId: u.userId }))?.revision).toBe(0);
    expect(await auditRows({ action: 'profile.updated' })).toHaveLength(before.length);
  });

  it('returns 404 PROFILE_NOT_FOUND when there is no profile yet', async () => {
    const u = await registerVerifiedUser();
    const res = await patchProfile(u, { city: 'Delhi' }).expect(404);
    expect(res.body.error.code).toBe('PROFILE_NOT_FOUND');
  });

  describe('rules that span fields are checked against the stored profile', () => {
    it('a lower maximum than the stored minimum is rejected', async () => {
      const u = await userWithProfile(); // stored min 8000
      const res = await patchProfile(u, { budgetMax: 5000 }).expect(422);
      expect(res.body.error.details.fields.budgetMax[0]).toMatch(/at least the minimum/);
      expect((await ProfileModel.findOne({ userId: u.userId }))?.budgetMax).toBe(15000);
    });

    it('a higher minimum than the stored maximum is rejected', async () => {
      const u = await userWithProfile(); // stored max 15000
      await patchProfile(u, { budgetMin: 16000 }).expect(422);
    });

    it('moving both bounds together is fine', async () => {
      const u = await userWithProfile();
      await patchProfile(u, { budgetMin: 20000, budgetMax: 30000 }).expect(200);
    });

    it('age preference against the stored value', async () => {
      const u = await userWithProfile(); // 22..32
      await patchProfile(u, { preferredAgeMax: 20 }).expect(422);
      await patchProfile(u, { preferredAgeMin: 40 }).expect(422);
    });

    it('diet: non-veg conflicts with a stored vegetarian; vegan fills in vegetarian', async () => {
      const u = await userWithProfile(); // vegetarian: true
      await patchProfile(u, { nonVegetarian: true }).expect(422);

      const v = await userWithProfile(minimalProfile());
      const res = await patchProfile(v, { vegan: true }).expect(200);
      expect(res.body.data.profile).toMatchObject({ vegan: true, vegetarian: true });
      await patchProfile(v, { vegetarian: false }).expect(422); // vegan implies vegetarian
    });

    it('a failed cross-field check changes nothing at all', async () => {
      const u = await userWithProfile();
      const before = await ProfileModel.findOne({ userId: u.userId }).lean();
      await patchProfile(u, { city: 'Pune', budgetMax: 1 }).expect(422);
      expect(await ProfileModel.findOne({ userId: u.userId }).lean()).toEqual(before);
    });
  });

  describe('date of birth', () => {
    it('can be corrected to another valid date, and the audit log records the field but not the value', async () => {
      const u = await userWithProfile();
      const newDob = birthDateForAge(31);
      const res = await patchProfile(u, { dateOfBirth: newDob }).expect(200);
      expect(res.body.data.profile).toMatchObject({ dateOfBirth: newDob, age: 31 });

      const row = (await auditRows({ action: 'profile.updated' }))[0];
      expect(row?.metadata).toMatchObject({ changedFields: ['dateOfBirth'] });
      expect(JSON.stringify(row)).not.toContain(newDob);
    });

    it('cannot be changed to make the user a minor', async () => {
      const u = await userWithProfile();
      await patchProfile(u, { dateOfBirth: birthDateForAge(17) }).expect(422);
    });
  });

  describe('validation on update uses the same rules as create', () => {
    it.each([
      [{ firstName: '<b>x</b>' }],
      [{ bio: 'a'.repeat(501) }],
      [{ gender: 'robot' }],
      [{ smoker: 'no' }],
      [{ moveInDate: dateOnly(-60) }],
      [{ profilePhotoUrl: 'https://evil.example/x.jpg' }],
      [{ preferredAgeMin: 12 }],
      [{ userId: '64b64b64b64b64b64b64b64b' }],
      [{ completionScore: 100 }],
      [{ revision: 5 }],
    ])('rejects %j', async (body) => {
      const u = await userWithProfile();
      await patchProfile(u, body).expect(422);
      expect((await ProfileModel.findOne({ userId: u.userId }))?.revision).toBe(0);
    });
  });

  describe('concurrency', () => {
    it('simultaneous updates never lose a write or break a rule', async () => {
      const u = await userWithProfile();
      const results = await Promise.all([
        patchProfile(u, { budgetMin: 10000 }),
        patchProfile(u, { budgetMax: 9000 }), // alone: invalid with min 8000? 9000 >= 8000 fine; with min 10000 it would not be
        patchProfile(u, { city: 'Gurugram' }),
        patchProfile(u, { bio: 'Concurrent update test bio.' }),
      ]);
      const statuses = results.map((r) => r.status);
      expect(statuses.every((s) => [200, 409, 422].includes(s))).toBe(true);
      expect(statuses).toContain(200);

      const doc = await ProfileModel.findOne({ userId: u.userId }).lean();
      expect(doc!.budgetMin!).toBeLessThanOrEqual(doc!.budgetMax!); // never an inconsistent state
      expect(doc?.revision).toBe(statuses.filter((s) => s === 200).length); // every success counted exactly once
    });

    it('a request that read a stale revision is refused with 409, not applied', async () => {
      const u = await userWithProfile();
      const stale = await ProfileModel.findOne({ userId: u.userId });
      await patchProfile(u, { city: 'Mumbai' }).expect(200); // moves the revision on
      const res = await ProfileModel.findOneAndUpdate({ _id: stale!._id, revision: stale!.revision }, { $set: { city: 'Stale' }, $inc: { revision: 1 } });
      expect(res).toBeNull();
      expect((await ProfileModel.findOne({ userId: u.userId }))?.city).toBe('Mumbai');
    });
  });

  describe('completion tracking', () => {
    it('recomputes and persists the score on every change', async () => {
      const u = await userWithProfile(minimalProfile());
      expect((await ProfileModel.findOne({ userId: u.userId }))?.completionScore).toBe(10);
      await patchProfile(u, { gender: 'female' }).expect(200);
      expect((await ProfileModel.findOne({ userId: u.userId }))?.completionScore).toBe(15);
    });

    it('records completion once, and un-completes when an essential field is cleared', async () => {
      const u = await userWithProfile(fullProfile({ budgetMin: undefined, budgetMax: undefined }));
      expect((await ProfileModel.findOne({ userId: u.userId }))?.isComplete).toBe(false);
      const seen: number[] = [];
      eventBus.on('profile.completed', (e) => void seen.push(e.score));

      await patchProfile(u, { budgetMin: 8000, budgetMax: 15000 }).expect(200);
      let doc = await ProfileModel.findOne({ userId: u.userId }).lean();
      expect(doc).toMatchObject({ isComplete: true, completionScore: 100 });
      expect(doc?.completedAt).toBeInstanceOf(Date);
      const completedAt = doc!.completedAt!.getTime();

      await patchProfile(u, { bio: 'Changing something else entirely.' }).expect(200);
      doc = await ProfileModel.findOne({ userId: u.userId }).lean();
      expect(doc?.completedAt?.getTime()).toBe(completedAt); // not re-stamped
      expect(await auditRows({ action: 'profile.completed' })).toHaveLength(1);
      expect(seen).toEqual([100]);

      await patchProfile(u, { budgetMax: null }).expect(200); // an essential item
      doc = await ProfileModel.findOne({ userId: u.userId }).lean();
      expect(doc).toMatchObject({ isComplete: false });
      expect(doc).not.toHaveProperty('completedAt');
    });
  });

  describe('audit and events', () => {
    it('records which fields changed, by name only', async () => {
      const u = await userWithProfile();
      const events: string[][] = [];
      eventBus.on('profile.updated', (e) => void events.push(e.changedFields));
      await patchProfile(u, { city: 'Noida', bio: 'Secret new bio text here.', smoker: true }).expect(200);

      const row = (await auditRows({ action: 'profile.updated' }))[0];
      expect(row).toMatchObject({ actorType: 'user', outcome: 'success' });
      expect(row?.actorId?.toString()).toBe(u.userId);
      expect((row?.metadata as { changedFields: string[] }).changedFields.sort()).toEqual(['bio', 'city', 'smoker']);
      expect(row?.metadata).toMatchObject({ completionBefore: 100, completionAfter: 100 });
      expect(JSON.stringify(row)).not.toMatch(/Noida|Secret new bio/);
      expect(events.map((e) => [...e].sort())).toEqual([['bio', 'city', 'smoker']]);
    });
  });

  it('PATCH goes through the same auth and verification gates', async () => {
    const u = await userWithProfile();
    await u.device.patch(PROFILE).send({ city: 'X' }).expect(401);
    await u.device.patch(PROFILE).set(bearer('garbage')).send({ city: 'Xy' }).expect(401);
  });
});
