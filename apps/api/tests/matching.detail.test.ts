import { UserModel } from '@/modules/users/user.model';
import { birthDateForAge } from './helpers';
import { detailAs, newId, seed } from './matchHelpers';

/** Both people unrestricted, so nothing but compatibility is being measured. */
const OPEN = { roommateGenderPreference: 'any', preferredAgeMin: 18, preferredAgeMax: 100 };

describe('GET /matches/:userId', () => {
  describe('the worked example, end to end (same numbers as the hand-calculated unit tests)', () => {
    async function pair() {
      const viewer = await seed({ profile: { ...OPEN } });
      const cand = await seed({
        profile: {
          ...OPEN, displayName: 'Ben B.', sleepSchedule: 'night_owl', wakeupSchedule: 'late_morning', cleanlinessLevel: 'moderate', drinker: true,
          vegetarian: false, nonVegetarian: true, cookingFrequency: 'sometimes', budgetMin: 10000, budgetMax: 20000,
          preferredLocations: ['Saket', 'Hauz Khas', 'Green Park'], moveInDate: '2030-03-31', workMode: 'remote',
        },
      });
      return { viewer, cand };
    }
    const matchOf = async (viewer: Awaited<ReturnType<typeof seed>>, id: string) => (await detailAs(viewer, id).expect(200)).body.data.match;

    it('returns the compatibility score, category scores and every public factor', async () => {
      const { viewer, cand } = await pair();
      const m = (await matchOf(viewer, cand.userId)).matching;
      expect(m.compatibilityScore).toBe(81);
      expect(m.compatibilityBreakdown.rating).toBe('good');
      expect(m.compatibilityBreakdown.categories).toEqual({
        lifestyle: { score: 69, weight: 40 }, housing: { score: 82, weight: 30 }, preferences: { score: 100, weight: 20 }, professional: { score: 85, weight: 10 },
      });
      expect(Object.fromEntries(m.compatibilityBreakdown.factors.map((f: { key: string; score: number }) => [f.key, f.score]))).toEqual({
        sleepSchedule: 60, wakeupSchedule: 70, cleanliness: 65, smoking: 100, drinking: 30, pets: 100, diet: 50, cooking: 80,
        budget: 91, city: 100, localities: 50, moveIn: 75, occupation: 100, workMode: 70,
      });
    });

    it('explains the result in words that use only public fields', async () => {
      const { viewer, cand } = await pair();
      const e = (await matchOf(viewer, cand.userId)).matching.matchingExplanation;
      expect(e.strengths).toEqual([
        'Budgets overlap (71% of the narrower range is shared)', 'Both are non-smokers', 'Looking in the same city', 'Same occupation type', 'Similar cooking habits',
      ]);
      expect(e.concerns).toEqual(['One drinks and the other does not']);
      expect(e.summary).toBe(
        'A good match (81/100). Strengths: Budgets overlap (71% of the narrower range is shared); Both are non-smokers; Looking in the same city. Things to discuss: One drinks and the other does not.',
      );
    });

    it('labels each factor and ties it to its category and weight', async () => {
      const { viewer, cand } = await pair();
      const factors = (await matchOf(viewer, cand.userId)).matching.compatibilityBreakdown.factors;
      expect(factors).toHaveLength(14);
      expect(factors.find((f: { key: string }) => f.key === 'budget')).toEqual({ key: 'budget', label: 'Budget', category: 'housing', score: 91, weight: 45 });
    });

    it('the other person sees the same score for you (symmetry through the API)', async () => {
      const { viewer, cand } = await pair();
      const back = (await matchOf(cand, viewer.userId)).matching;
      expect(back.compatibilityScore).toBe(81);
      expect(back.compatibilityBreakdown.categories.housing.score).toBe(82);
    });
  });

  it('returns the public profile in the contract groups, with the candidate’s age and country', async () => {
    const viewer = await seed();
    const cand = await seed({ profile: { displayName: 'Cara K.' } });
    const m = (await detailAs(viewer, cand.userId).expect(200)).body.data.match;
    expect(m.identity).toMatchObject({ userId: cand.userId, displayName: 'Cara K.' });
    expect(m.demographics).toEqual({ age: 25, gender: 'female' });
    expect(m.location).toEqual({ city: 'Delhi', state: 'Delhi', country: 'India' });
  });

  it('works for someone in another city (the city just costs points)', async () => {
    const viewer = await seed();
    const cand = await seed({ profile: { city: 'Mumbai' } });
    const m = (await detailAs(viewer, cand.userId).expect(200)).body.data.match.matching;
    expect(m.compatibilityBreakdown.factors.find((f: { key: string }) => f.key === 'city').score).toBe(0);
    expect(m.compatibilityScore).toBeLessThan(100);
  });

  it('a candidate who left optional fields blank: those factors are simply not listed, and nothing hints at what is missing', async () => {
    const viewer = await seed();
    const cand = await seed({ profile: { wakeupSchedule: undefined, drinker: undefined, cookingFrequency: undefined, bio: undefined, profilePhotoUrl: undefined } });
    const res = await detailAs(viewer, cand.userId).expect(200);
    const m = res.body.data.match.matching;
    const keys = m.compatibilityBreakdown.factors.map((f: { key: string }) => f.key);
    expect(keys).toHaveLength(11);
    for (const k of ['wakeupSchedule', 'drinking', 'cooking']) expect(keys).not.toContain(k);
    expect(m.compatibilityScore).toBe(100);
    expect(JSON.stringify(res.body)).not.toMatch(/confidence|coverage|available|less certain|missing|incomplete/i);
  });

  describe('not found: one answer for every reason', () => {
    it('is the same 404 for yourself, an unknown id, and every kind of hidden user', async () => {
      const viewer = await seed();
      const hiddenKinds: Parameters<typeof seed>[0][] = [
        { user: { status: 'suspended' } },
        { user: { emailVerifiedAt: undefined } },
        { user: { isDeleted: true, deletedAt: new Date() } },
        { profile: null },
        { profile: { smoker: undefined } },
        { raw: { isComplete: false } },
        { raw: { completionScore: 79 } },
        { profile: { gender: 'male' } },
        { profile: { roommateGenderPreference: 'male' } },
        { profile: { dateOfBirth: birthDateForAge(45) } },
        { profile: { preferredAgeMin: 30, preferredAgeMax: 40 } },
      ];
      const responses = [await detailAs(viewer, viewer.userId), await detailAs(viewer, newId())];
      for (const opts of hiddenKinds) responses.push(await detailAs(viewer, (await seed(opts)).userId));
      for (const res of responses) {
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('MATCH_NOT_FOUND');
      }
      expect(new Set(responses.map((r) => JSON.stringify(r.body))).size).toBe(1);
    });

    it('a visible person next to those control cases is found', async () => {
      const viewer = await seed();
      await detailAs(viewer, (await seed()).userId).expect(200);
    });

    it('a malformed id is a validation error, not a lookup', async () => {
      const viewer = await seed();
      for (const bad of ['abc', '123', 'zzzzzzzzzzzzzzzzzzzzzzzz', '%24ne', '{"$ne":1}', `${newId()}0`]) {
        const res = await detailAs(viewer, bad);
        expect([404, 422]).toContain(res.status);
        if (res.status === 422) expect(res.body.error.code).toBe('VALIDATION_ERROR');
      }
      expect((await detailAs(viewer, 'abc').expect(422)).body.error.code).toBe('VALIDATION_ERROR');
    });
  });

  it('shows a hidden person again as soon as they qualify', async () => {
    const viewer = await seed();
    const cand = await seed({ user: { status: 'suspended' } });
    await detailAs(viewer, cand.userId).expect(404);
    await UserModel.updateOne({ _id: cand.userId }, { status: 'active' });
    await detailAs(viewer, cand.userId).expect(200);
  });
});
