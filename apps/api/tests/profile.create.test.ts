import { eventBus } from '@/core/events';
import { ProfileModel } from '@/modules/profile/profile.model';
import { UserModel } from '@/modules/users/user.model';
import {
  auditRows, birthDateForAge, fullProfile, minimalProfile, postProfile, registerVerifiedUser,
} from './helpers';

describe('POST /profile', () => {
  it('creates a full profile and returns it with age and a 100% completion', async () => {
    const u = await registerVerifiedUser();
    const res = await postProfile(u).expect(201);
    const p = res.body.data.profile;

    expect(p).toMatchObject({
      firstName: 'Riya', lastName: 'Sharma', displayName: 'Riya S.', age: 25, gender: 'female', city: 'Delhi', country: 'India',
      sleepSchedule: 'regular', cleanlinessLevel: 'tidy', smoker: false, vegetarian: true, budgetMin: 8000, budgetMax: 15000,
      preferredLocations: ['Lajpat Nagar', 'Saket'], occupation: 'professional', workMode: 'hybrid',
      roommateGenderPreference: 'female', preferredAgeMin: 22, preferredAgeMax: 32,
      completion: { score: 100, isComplete: true, threshold: 80 },
    });
    expect(p.dateOfBirth).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(p.moveInDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(p).not.toHaveProperty('userId');
    expect(p).not.toHaveProperty('revision');
    expect(p).not.toHaveProperty('_id');
  });

  it('links the profile to the authenticated user, as a separate document from the User', async () => {
    const u = await registerVerifiedUser();
    const userBefore = await UserModel.findById(u.userId).lean();
    await postProfile(u).expect(201);

    const doc = await ProfileModel.findOne({ userId: u.userId }).lean();
    expect(doc?.userId.toString()).toBe(u.userId);
    expect(doc).toMatchObject({ revision: 0, completionScore: 100, isComplete: true });
    expect(doc?.completedAt).toBeInstanceOf(Date);
    expect(doc?.dateOfBirth).toBeInstanceOf(Date);

    // The User document is not touched by creating a profile, and does not hold profile data.
    const userAfter = await UserModel.findById(u.userId).lean();
    expect(userAfter).toEqual(userBefore);
    expect(JSON.stringify(userAfter)).not.toContain('Sharma');
  });

  it('needs only name and date of birth; defaults the display name and country', async () => {
    const u = await registerVerifiedUser();
    const res = await postProfile(u, minimalProfile()).expect(201);
    expect(res.body.data.profile).toMatchObject({
      displayName: 'Riya S.', country: 'India', completion: { score: 10, isComplete: false },
    });
    expect(res.body.data.profile.gender).toBeUndefined();
    expect(res.body.data.profile.preferredLocations).toEqual([]);
  });

  it('refuses a second profile for the same user', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u).expect(201);
    const res = await postProfile(u, minimalProfile({ firstName: 'Other' })).expect(409);
    expect(res.body.error.code).toBe('PROFILE_EXISTS');
    expect(await ProfileModel.countDocuments({ userId: u.userId })).toBe(1);
    expect((await ProfileModel.findOne({ userId: u.userId }))?.firstName).toBe('Riya');
  });

  it('two simultaneous creates produce exactly one profile', async () => {
    const u = await registerVerifiedUser();
    const results = await Promise.all([postProfile(u, minimalProfile()), postProfile(u, minimalProfile())]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await ProfileModel.countDocuments({ userId: u.userId })).toBe(1);
  });

  it('gives every user their own independent profile', async () => {
    const a = await registerVerifiedUser();
    const b = await registerVerifiedUser();
    await postProfile(a, fullProfile({ firstName: 'Anya' })).expect(201);
    await postProfile(b, fullProfile({ firstName: 'Bhavna' })).expect(201);
    expect(await ProfileModel.countDocuments({})).toBe(2);
    expect((await ProfileModel.findOne({ userId: a.userId }))?.firstName).toBe('Anya');
    expect((await ProfileModel.findOne({ userId: b.userId }))?.firstName).toBe('Bhavna');
  });

  describe('normalisation', () => {
    it('strips control, zero-width and bidi-override characters and tidies whitespace', async () => {
      const u = await registerVerifiedUser();
      const res = await postProfile(u, minimalProfile({
        firstName: '  Ri\u200Bya\u0007  ',
        lastName: 'Shar\u202Ema\u2066',
        bio: 'Line one\r\n\r\n\r\n\r\nLine\u200B   two   here\u0000',
      })).expect(201);
      expect(res.body.data.profile).toMatchObject({ firstName: 'Riya', lastName: 'Sharma', displayName: 'Riya S.' });
      expect(res.body.data.profile.bio).toBe('Line one\n\nLine two here');
    });

    it('keeps real-world names: accents, Indic scripts, apostrophes and hyphens', async () => {
      const u = await registerVerifiedUser();
      const res = await postProfile(u, minimalProfile({ firstName: 'Zoë-Marie', lastName: "O'Neil", displayName: 'अनु शर्मा' })).expect(201);
      expect(res.body.data.profile).toMatchObject({ firstName: 'Zoë-Marie', lastName: "O'Neil", displayName: 'अनु शर्मा' });
    });

    it('collapses duplicate locations (case-insensitively) and keeps order', async () => {
      const u = await registerVerifiedUser();
      const res = await postProfile(u, minimalProfile({ preferredLocations: ['Saket', ' saket ', 'Hauz  Khas', 'SAKET', 'Sector 62'] })).expect(201);
      expect(res.body.data.profile.preferredLocations).toEqual(['Saket', 'Hauz Khas', 'Sector 62']);
    });

    it('vegan implies vegetarian', async () => {
      const u = await registerVerifiedUser();
      const res = await postProfile(u, minimalProfile({ vegan: true })).expect(201);
      expect(res.body.data.profile).toMatchObject({ vegan: true, vegetarian: true });
    });

    it('computes age from the birth date, not from the year alone', async () => {
      const u = await registerVerifiedUser();
      const justTurned = await postProfile(u, minimalProfile({ dateOfBirth: birthDateForAge(30) })).expect(201);
      expect(justTurned.body.data.profile.age).toBe(30);
    });

    it('accepts the 18th birthday as of today', async () => {
      const u = await registerVerifiedUser();
      const res = await postProfile(u, minimalProfile({ dateOfBirth: birthDateForAge(18) })).expect(201);
      expect(res.body.data.profile.age).toBe(18);
    });
  });

  describe('audit and events', () => {
    it('records profile.created with names of data, never the data itself', async () => {
      const u = await registerVerifiedUser();
      const seen: string[] = [];
      eventBus.on('profile.created', (e) => void seen.push(e.userId));
      await postProfile(u).expect(201);

      const rows = await auditRows({ targetUserId: u.userId, action: { $in: ['profile.created', 'profile.completed'] } });
      expect(rows.map((r) => r.action)).toEqual(['profile.created', 'profile.completed']);
      expect(rows[0]).toMatchObject({ actorType: 'user', outcome: 'success' });
      expect(rows[0]?.actorId?.toString()).toBe(u.userId);
      expect(rows[0]?.metadata).toMatchObject({ completionScore: 100 });
      expect(rows[0]?.ip).toBeTruthy();
      expect(seen).toEqual([u.userId]);

      const dump = JSON.stringify(rows);
      for (const pii of ['Riya', 'Sharma', 'Delhi', 'coffee', 'cloudinary', fullProfile().dateOfBirth]) expect(dump).not.toContain(pii);
    });

    it('does not record profile.completed for an incomplete profile', async () => {
      const u = await registerVerifiedUser();
      await postProfile(u, minimalProfile()).expect(201);
      expect(await auditRows({ action: 'profile.completed' })).toHaveLength(0);
    });
  });
});
