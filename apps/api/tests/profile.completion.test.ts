import { COMPLETION_ITEMS, computeCompletion } from '@/modules/profile/profile.completion';
import { ProfileModel, type IProfile } from '@/modules/profile/profile.model';
import { PROFILE, bearer, dateOnly, fullProfile, minimalProfile, patchProfile, postProfile, registerVerifiedUser } from './helpers';

/** Builds a plain profile-shaped object for the pure function, with exactly the given fields. */
const doc = (o: Partial<IProfile> = {}): Partial<IProfile> => ({ preferredLocations: [], ...o });
const FULL: Partial<IProfile> = {
  firstName: 'Riya', lastName: 'Sharma', displayName: 'Riya S.', dateOfBirth: new Date('2000-01-01'), gender: 'female' as never,
  city: 'Delhi', state: 'Delhi', country: 'India', bio: 'hello there', profilePhotoUrl: 'https://res.cloudinary.com/x.jpg',
  sleepSchedule: 'regular' as never, wakeupSchedule: 'morning' as never, cleanlinessLevel: 'tidy' as never,
  smoker: false, drinker: false, petsFriendly: true, vegetarian: true, cookingFrequency: 'often' as never,
  budgetMin: 8000, budgetMax: 15000, preferredLocations: ['Saket'], moveInDate: new Date(),
  occupation: 'professional' as never, company: 'Acme', workMode: 'hybrid' as never,
  roommateGenderPreference: 'any' as never, preferredAgeMin: 22, preferredAgeMax: 32,
};

describe('computeCompletion (pure scoring)', () => {
  it('weights add up to exactly 100, section by section', () => {
    const total = COMPLETION_ITEMS.reduce((n, i) => n + i.weight, 0);
    expect(total).toBe(100);
    const r = computeCompletion(null);
    expect(Object.fromEntries(Object.entries(r.sections).map(([k, v]) => [k, v.max]))).toEqual({
      basic: 35, lifestyle: 25, housing: 20, professional: 10, preferences: 10,
    });
  });

  it('an absent profile scores 0 with everything missing', () => {
    const r = computeCompletion(null);
    expect(r).toMatchObject({ score: 0, isComplete: false });
    expect(r.missing).toHaveLength(COMPLETION_ITEMS.length);
    expect(r.missingEssentials.sort()).toEqual(['budget', 'cleanlinessLevel', 'gender', 'location', 'sleepSchedule', 'smoker']);
  });

  it('a fully filled profile scores 100 and is complete', () => {
    const r = computeCompletion(FULL);
    expect(r).toMatchObject({ score: 100, isComplete: true, missing: [], missingEssentials: [] });
    for (const s of Object.values(r.sections)) expect(s.score).toBe(s.max);
  });

  it.each(COMPLETION_ITEMS.map((i) => [i.key, i.weight] as const))('item "%s" is worth exactly %i points', (key, weight) => {
    const item = COMPLETION_ITEMS.find((i) => i.key === key)!;
    const withItem = computeCompletion(FULL);
    // Take the item away by blanking every field it looks at.
    const stripped = { ...FULL } as Record<string, unknown>;
    for (const f of Object.keys(stripped)) {
      const probe = { ...FULL, [f]: undefined } as Partial<IProfile>;
      if (f === 'preferredLocations') (probe as Record<string, unknown>)[f] = [];
      if (item.done(FULL) && !item.done(probe)) stripped[f] = f === 'preferredLocations' ? [] : undefined;
    }
    const without = computeCompletion(stripped as Partial<IProfile>);
    expect(withItem.score - without.score).toBe(weight);
    expect(without.missing).toContain(key);
  });

  it('booleans count once answered, even when the answer is false', () => {
    expect(computeCompletion(doc({ smoker: false })).sections.lifestyle.score).toBe(3);
    expect(computeCompletion(doc({})).sections.lifestyle.score).toBe(0);
    expect(computeCompletion(doc({ vegan: false })).sections.lifestyle.missing).not.toContain('diet');
  });

  it('partial items do not score: location needs city, state and country; budget needs both bounds', () => {
    expect(computeCompletion(doc({ city: 'Delhi', state: 'Delhi' })).sections.basic.missing).toContain('location');
    expect(computeCompletion(doc({ budgetMin: 5000 })).sections.housing.missing).toContain('budget');
    expect(computeCompletion(doc({ preferredAgeMin: 22 })).sections.preferences.missing).toContain('preferredAgeRange');
  });

  it('whitespace-only text and an empty location list count as missing', () => {
    const r = computeCompletion(doc({ bio: '   ', preferredLocations: [] }));
    expect(r.sections.basic.missing).toContain('bio');
    expect(r.sections.housing.missing).toContain('preferredLocations');
  });

  it('either company or college satisfies "organisation"', () => {
    expect(computeCompletion(doc({ company: 'Acme' })).sections.professional.missing).not.toContain('organisation');
    expect(computeCompletion(doc({ college: 'IIT' })).sections.professional.missing).not.toContain('organisation');
    expect(computeCompletion(doc({})).sections.professional.missing).toContain('organisation');
  });

  describe('"complete" needs the threshold AND every essential item', () => {
    it('is complete at 88 when only bio, photo and cooking frequency are missing', () => {
      const r = computeCompletion({ ...FULL, bio: undefined, profilePhotoUrl: undefined, cookingFrequency: undefined });
      expect(r).toMatchObject({ score: 88, isComplete: true });
    });

    it('is not complete at 92 when an essential item (budget) is missing', () => {
      const r = computeCompletion({ ...FULL, budgetMin: undefined, budgetMax: undefined });
      expect(r.score).toBe(92);
      expect(r).toMatchObject({ isComplete: false, missingEssentials: ['budget'] });
    });

    it('is not complete below the threshold even with every essential present', () => {
      const essentialsOnly = doc({
        firstName: 'R', lastName: 'S', displayName: 'R S.', dateOfBirth: new Date(), gender: 'female' as never, city: 'D', state: 'D', country: 'I',
        sleepSchedule: 'regular' as never, cleanlinessLevel: 'tidy' as never, smoker: false, budgetMin: 1, budgetMax: 2,
      });
      const r = computeCompletion(essentialsOnly);
      expect(r.missingEssentials).toEqual([]);
      expect(r.score).toBeLessThan(80);
      expect(r.isComplete).toBe(false);
    });

    it('is complete at exactly the threshold', () => {
      const r = computeCompletion({ ...FULL, roommateGenderPreference: undefined, preferredAgeMin: undefined, bio: undefined, profilePhotoUrl: undefined });
      expect(r.score).toBe(80);
      expect(r.isComplete).toBe(true);
    });
  });
});

describe('completion through the API', () => {
  const completionOf = async (u: Awaited<ReturnType<typeof registerVerifiedUser>>) =>
    (await u.device.get(`${PROFILE}/completion`).set(bearer(u.accessToken)).expect(200)).body.data.completion;

  it('GET /profile/completion works before a profile exists', async () => {
    const u = await registerVerifiedUser();
    const c = await completionOf(u);
    expect(c).toMatchObject({ hasProfile: false, score: 0, isComplete: false, threshold: 80 });
    expect(c.missing).toHaveLength(COMPLETION_ITEMS.length);
    expect(c.sections.basic).toMatchObject({ score: 0, max: 35 });
  });

  it('score climbs step by step as the user fills in each section', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u, minimalProfile()).expect(201);
    expect(await completionOf(u)).toMatchObject({ hasProfile: true, score: 10, isComplete: false }); // name + DOB

    await patchProfile(u, { gender: 'female', city: 'Delhi', state: 'Delhi' }).expect(200); // + gender 5 + location 10 (country defaulted)
    expect((await completionOf(u)).score).toBe(25);

    await patchProfile(u, {
      sleepSchedule: 'regular', wakeupSchedule: 'morning', cleanlinessLevel: 'tidy', smoker: false, drinker: false,
      petsFriendly: true, vegetarian: true, cookingFrequency: 'often',
    }).expect(200); // + lifestyle 25
    const afterLifestyle = await completionOf(u);
    expect(afterLifestyle.score).toBe(50);
    expect(afterLifestyle.sections.lifestyle).toMatchObject({ score: 25, max: 25, missing: [] });

    await patchProfile(u, { budgetMin: 8000, budgetMax: 15000, preferredLocations: ['Saket'], moveInDate: dateOnly(20) }).expect(200); // + housing 20
    expect((await completionOf(u)).score).toBe(70);

    await patchProfile(u, { occupation: 'professional', workMode: 'hybrid', company: 'Acme' }).expect(200); // + professional 10
    const atEighty = await completionOf(u);
    expect(atEighty).toMatchObject({ score: 80, isComplete: true }); // threshold reached, every essential present

    await patchProfile(u, { roommateGenderPreference: 'any', preferredAgeMin: 22, preferredAgeMax: 32 }).expect(200); // + preferences 10
    expect((await completionOf(u)).score).toBe(90);

    await patchProfile(u, { bio: 'Quiet, tidy and friendly.', profilePhotoUrl: 'https://res.cloudinary.com/rm/a.jpg' }).expect(200);
    const full = await completionOf(u);
    expect(full).toMatchObject({ score: 100, isComplete: true, missing: [], missingEssentials: [] });
  });

  it('what the endpoint reports always equals what is persisted for discovery', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u, fullProfile({ bio: undefined, budgetMax: undefined, budgetMin: undefined })).expect(201);
    await patchProfile(u, { bio: 'Now with a bio of some length.' }).expect(200);
    const reported = await completionOf(u);
    const stored = await ProfileModel.findOne({ userId: u.userId }).lean();
    expect(stored).toMatchObject({ completionScore: reported.score, isComplete: reported.isComplete });
  });

  it('lists exactly what is still missing, per section', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u, fullProfile({ bio: undefined, workMode: undefined, drinker: undefined })).expect(201);
    const c = await completionOf(u);
    expect(c.score).toBe(100 - 5 - 3 - 3);
    expect(c.sections.basic.missing).toEqual(['bio']);
    expect(c.sections.lifestyle.missing).toEqual(['drinker']);
    expect(c.sections.professional.missing).toEqual(['workMode']);
    expect(c.missing.sort()).toEqual(['bio', 'drinker', 'workMode']);
  });
});
