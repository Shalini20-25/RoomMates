import mongoose from 'mongoose';
import { DISCOVERY } from '@/modules/matching/matching.constants';
import { ProfileModel } from '@/modules/profile/profile.model';
import { UserModel } from '@/modules/users/user.model';
import { birthDateForAge } from './helpers';
import { addProfile, discoverAs, idsOf, scoresOf, seed, seedMany } from './matchHelpers';

describe('GET /matches/discover', () => {
  it('returns compatible candidates with a score, a breakdown and a discovery-safe profile', async () => {
    const viewer = await seed();
    const cand = await seed({ profile: { displayName: 'Cara K.' } });
    const res = await discoverAs(viewer).expect(200);

    expect(res.body.data).toMatchObject({ page: 1, limit: 20, total: 1, truncated: false, city: 'Delhi' });
    const item = res.body.data.items[0];
    expect(item.identity).toMatchObject({ userId: cand.userId, displayName: 'Cara K.' });
    expect(item.demographics).toEqual({ age: 25, gender: 'female' });
    expect(item.location).toEqual({ city: 'Delhi', state: 'Delhi', country: 'India' });
    expect(item.matching.compatibilityScore).toBe(100);
    expect(item.matching.compatibilityBreakdown.rating).toBe('excellent');
    expect(item.matching.compatibilityBreakdown.categories).toEqual({
      lifestyle: { score: 100, weight: 40 }, housing: { score: 100, weight: 30 }, preferences: { score: 100, weight: 20 }, professional: { score: 100, weight: 10 },
    });
    expect(item.matching.matchingExplanation.strengths.length).toBeGreaterThan(0);
    expect(item.matching.matchingExplanation.concerns).toEqual([]);
  });

  it('an empty result is a normal 200, not an error', async () => {
    const viewer = await seed();
    const res = await discoverAs(viewer).expect(200);
    expect(res.body.data).toMatchObject({ items: [], total: 0, truncated: false });
  });

  describe('who is never shown', () => {
    const excluded: [string, Parameters<typeof seed>[0]][] = [
      ['a suspended user', { user: { status: 'suspended' } }],
      ['a user whose email is not verified', { user: { emailVerifiedAt: undefined } }],
      ['a soft-deleted user', { user: { isDeleted: true, deletedAt: new Date() } }],
      ['a user with no profile', { profile: null }],
      ['an incomplete profile (an essential field is missing)', { profile: { budgetMin: undefined, budgetMax: undefined } }],
      ['a profile marked incomplete', { raw: { isComplete: false } }],
      ['a complete profile below the score threshold (79)', { raw: { completionScore: 79 } }],
      ['someone in another city', { profile: { city: 'Mumbai' } }],
      ['someone whose gender the viewer does not want', { profile: { gender: 'male', roommateGenderPreference: 'female' } }],
      ['someone who does not want the viewer’s gender', { profile: { roommateGenderPreference: 'male' } }],
      ['someone outside the age range the viewer wants', { profile: { dateOfBirth: birthDateForAge(40) } }],
      ['someone whose age range excludes the viewer', { profile: { preferredAgeMin: 30, preferredAgeMax: 40 } }],
    ];

    it.each(excluded)('%s', async (_label, opts) => {
      const viewer = await seed();
      const control = await seed({ profile: { displayName: 'Control' } });
      const hidden = await seed(opts);
      const res = await discoverAs(viewer).expect(200);
      expect(idsOf(res)).toContain(control.userId); // the filter is not simply returning nothing
      expect(idsOf(res)).not.toContain(hidden.userId);
      expect(res.body.data.total).toBe(1);
    });

    it('the viewer themselves', async () => {
      const viewer = await seed();
      expect((await discoverAs(viewer).expect(200)).body.data.total).toBe(0);
      const other = await seed();
      const res = await discoverAs(viewer).expect(200);
      expect(idsOf(res)).toEqual([other.userId]);
      expect(idsOf(res)).not.toContain(viewer.userId);
    });

    it('anyone excluded for several reasons at once', async () => {
      const viewer = await seed();
      await seed({ user: { status: 'suspended', emailVerifiedAt: undefined }, profile: { city: 'Pune' }, raw: { isComplete: false } });
      expect((await discoverAs(viewer).expect(200)).body.data.total).toBe(0);
    });
  });

  describe('who is shown', () => {
    it('a candidate with no preferences at all (they accept anyone)', async () => {
      const viewer = await seed();
      const open = await seed({ profile: { roommateGenderPreference: undefined, preferredAgeMin: undefined, preferredAgeMax: undefined } });
      expect(idsOf(await discoverAs(viewer).expect(200))).toEqual([open.userId]);
    });

    it('a viewer who wants "any" gender sees every gender who accepts them', async () => {
      const viewer = await seed({ profile: { roommateGenderPreference: 'any', gender: 'female' } });
      const male = await seed({ profile: { gender: 'male', roommateGenderPreference: 'any' } });
      const nb = await seed({ profile: { gender: 'non_binary', roommateGenderPreference: 'any' } });
      const other = await seed({ profile: { gender: 'other', roommateGenderPreference: 'any' } });
      const femaleOnly = await seed({ profile: { gender: 'male', roommateGenderPreference: 'female' } });
      const ids = idsOf(await discoverAs(viewer).expect(200));
      expect(ids.sort()).toEqual([male.userId, nb.userId, other.userId, femaleOnly.userId].sort());
    });

    it('a specific gender preference only shows that gender (and "other" only to people who want "any")', async () => {
      const viewer = await seed({ profile: { gender: 'female', roommateGenderPreference: 'non_binary' } });
      const nb = await seed({ profile: { gender: 'non_binary', roommateGenderPreference: 'any' } });
      await seed({ profile: { gender: 'female', roommateGenderPreference: 'any' } });
      await seed({ profile: { gender: 'other', roommateGenderPreference: 'any' } });
      expect(idsOf(await discoverAs(viewer).expect(200))).toEqual([nb.userId]);
    });

    it('different cities are never mixed by default', async () => {
      const viewer = await seed();
      await seed({ profile: { city: 'Mumbai' } });
      await seed({ profile: { city: 'Bengaluru' } });
      expect((await discoverAs(viewer).expect(200)).body.data.total).toBe(0);
    });

    it('the city comparison ignores case', async () => {
      const viewer = await seed({ profile: { city: 'delhi' } });
      const cand = await seed({ profile: { city: 'DELHI' } });
      expect(idsOf(await discoverAs(viewer).expect(200))).toEqual([cand.userId]);
    });
  });

  describe('age rules use real birthdays, in both directions', () => {
    it("the viewer's range (22-32) is inclusive and exact on the day", async () => {
      const viewer = await seed();
      const at = async (dob: string) => seed({ profile: { dateOfBirth: dob, preferredAgeMin: undefined, preferredAgeMax: undefined } });
      const is22 = await at(birthDateForAge(22));
      const turns22Tomorrow = await at(birthDateForAge(22, 1)); // still 21
      const is32 = await at(birthDateForAge(32));
      const is33 = await at(birthDateForAge(33));
      const turns33Tomorrow = await at(birthDateForAge(33, 1)); // still 32
      const ids = idsOf(await discoverAs(viewer).expect(200));
      expect(ids.sort()).toEqual([is22.userId, is32.userId, turns33Tomorrow.userId].sort());
      expect(ids).not.toContain(turns22Tomorrow.userId);
      expect(ids).not.toContain(is33.userId);
    });

    it("the candidate's range is inclusive too (the viewer is 25)", async () => {
      const viewer = await seed();
      const min25 = await seed({ profile: { preferredAgeMin: 25, preferredAgeMax: 40 } });
      const max25 = await seed({ profile: { preferredAgeMin: 20, preferredAgeMax: 25 } });
      await seed({ profile: { preferredAgeMin: 26, preferredAgeMax: 40 } });
      await seed({ profile: { preferredAgeMin: 18, preferredAgeMax: 24 } });
      expect(idsOf(await discoverAs(viewer).expect(200)).sort()).toEqual([min25.userId, max25.userId].sort());
    });

    it('a viewer who has just turned 26 stops matching a candidate who wants 22-25', async () => {
      const candidate = await seed({ profile: { preferredAgeMin: 22, preferredAgeMax: 25 } });
      const young = await seed({ profile: { dateOfBirth: birthDateForAge(25) } });
      const older = await seed({ profile: { dateOfBirth: birthDateForAge(26) } });
      expect(idsOf(await discoverAs(young).expect(200))).toContain(candidate.userId);
      expect(idsOf(await discoverAs(older).expect(200))).not.toContain(candidate.userId);
    });
  });

  describe('ordering', () => {
    it('best match first, with strictly decreasing scores for distinct matches', async () => {
      const viewer = await seed();
      // Created out of order on purpose. Hand-calculated overall scores (lifestyle is 40% of the total):
      //   perfect 100 | drinker differs 98 | sleep one step off 97 | smoker differs 94 | smoker AND sleep 91
      const combo = await seed({ profile: { smoker: true, sleepSchedule: 'early_bird', displayName: 'combo' } });
      const perfect = await seed({ profile: { displayName: 'perfect' } });
      const sleep = await seed({ profile: { sleepSchedule: 'early_bird', displayName: 'sleep' } });
      const drinker = await seed({ profile: { drinker: true, displayName: 'drinker' } });
      const smoker = await seed({ profile: { smoker: true, displayName: 'smoker' } });

      const res = await discoverAs(viewer).expect(200);
      expect(idsOf(res)).toEqual([perfect.userId, drinker.userId, sleep.userId, smoker.userId, combo.userId]);
      expect(scoresOf(res)).toEqual([100, 98, 97, 94, 91]);
    });

    it('is never ascending, whatever order the data was created in', async () => {
      const viewer = await seed();
      const variants = [{ smoker: true }, {}, { cleanlinessLevel: 'spotless' }, { sleepSchedule: 'night_owl' }, { workMode: 'remote' }, { cookingFrequency: 'never' }, { drinker: true }, { budgetMin: 20000, budgetMax: 25000 }];
      for (const v of variants.reverse()) await seed({ profile: v });
      const scores = scoresOf(await discoverAs(viewer).expect(200));
      expect(scores).toHaveLength(variants.length);
      expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    });

    it('equal scores are ordered by the candidate’s profile completeness, highest first', async () => {
      const viewer = await seed();
      const c85 = await seed({ raw: { completionScore: 85 } });
      const c100 = await seed({ raw: { completionScore: 100 } });
      const c90 = await seed({ raw: { completionScore: 90 } });
      const res = await discoverAs(viewer).expect(200);
      expect(scoresOf(res)).toEqual([100, 100, 100]);
      expect(idsOf(res)).toEqual([c100.userId, c90.userId, c85.userId]);
    });

    it('a fully tied result is ordered by user id, so paging is stable', async () => {
      const viewer = await seed();
      // Users get ascending ids; their profiles are created in the OPPOSITE order, so the database's own
      // order is the reverse of the id order and only an explicit tie-break can produce ascending ids.
      const users = [await seed({ profile: null }), await seed({ profile: null }), await seed({ profile: null })];
      for (const u of [...users].reverse()) await addProfile(u.userId);
      const ids = idsOf(await discoverAs(viewer).expect(200));
      expect(ids).toEqual(users.map((u) => u.userId).sort());
    });

    it('is deterministic: the same request returns the same order every time', async () => {
      const viewer = await seed();
      for (let i = 0; i < 6; i += 1) await seed({ profile: { smoker: i % 2 === 0, drinker: i % 3 === 0 } });
      const first = idsOf(await discoverAs(viewer).expect(200));
      const second = idsOf(await discoverAs(viewer).expect(200));
      expect(second).toEqual(first);
    });

    it('scores are symmetric: A sees B at the same score B sees A', async () => {
      const a = await seed({ profile: { roommateGenderPreference: 'any', preferredAgeMin: 18, preferredAgeMax: 100 } });
      const b = await seed({ profile: { smoker: true, sleepSchedule: 'night_owl', budgetMin: 10000, budgetMax: 20000, roommateGenderPreference: 'any', preferredAgeMin: 18, preferredAgeMax: 100 } });
      const ab = (await discoverAs(a).expect(200)).body.data.items[0].matching;
      const ba = (await discoverAs(b).expect(200)).body.data.items[0].matching;
      expect(ab.compatibilityScore).toBe(ba.compatibilityScore);
      expect(ab.compatibilityBreakdown.categories).toEqual(ba.compatibilityBreakdown.categories);
    });
  });

  describe('pagination, filtering and validation', () => {
    it('pages are consecutive slices of one ordered list, with a stable total', async () => {
      const viewer = await seed();
      await seedMany(7, (i) => ({ raw: undefined, completionScore: 100 - i }));
      const all = idsOf(await discoverAs(viewer, { limit: 50 }).expect(200));
      expect(all).toHaveLength(7);

      const p1 = await discoverAs(viewer, { limit: 3, page: 1 }).expect(200);
      const p2 = await discoverAs(viewer, { limit: 3, page: 2 }).expect(200);
      const p3 = await discoverAs(viewer, { limit: 3, page: 3 }).expect(200);
      expect([idsOf(p1).length, idsOf(p2).length, idsOf(p3).length]).toEqual([3, 3, 1]);
      expect([...idsOf(p1), ...idsOf(p2), ...idsOf(p3)]).toEqual(all);
      for (const p of [p1, p2, p3]) expect(p.body.data).toMatchObject({ total: 7, limit: 3 });
      expect([p1, p2, p3].map((p) => p.body.data.page)).toEqual([1, 2, 3]);
    });

    it('a page past the end is empty, not an error', async () => {
      const viewer = await seed();
      await seed();
      const res = await discoverAs(viewer, { page: 5 }).expect(200);
      expect(res.body.data).toMatchObject({ items: [], total: 1, page: 5 });
    });

    it('minScore keeps only candidates at or above it', async () => {
      const viewer = await seed();
      await seed({ profile: { displayName: 'perfect' } });
      await seed({ profile: { smoker: true, sleepSchedule: 'early_bird', displayName: 'lower' } }); // 91
      expect(scoresOf(await discoverAs(viewer, { minScore: 0 }).expect(200))).toEqual([100, 91]);
      expect(scoresOf(await discoverAs(viewer, { minScore: 91 }).expect(200))).toEqual([100, 91]);
      expect(scoresOf(await discoverAs(viewer, { minScore: 92 }).expect(200))).toEqual([100]);
      expect(scoresOf(await discoverAs(viewer, { minScore: 100 }).expect(200))).toEqual([100]);
      await seed({ profile: { smoker: true } }); // 94
      expect((await discoverAs(viewer, { minScore: 99 }).expect(200)).body.data.total).toBe(1);
      expect((await discoverAs(viewer, { minScore: 94 }).expect(200)).body.data.total).toBe(2); // the 100 and the 94, not the 91
    });

    it.each([
      [{ limit: 0 }], [{ limit: 51 }], [{ limit: -3 }], [{ limit: 'abc' }], [{ limit: 2.5 }], [{ limit: '1e3' }],
      [{ page: 0 }], [{ page: -1 }], [{ page: 1001 }], [{ page: 'x' }],
      [{ minScore: -1 }], [{ minScore: 101 }], [{ minScore: 'high' }], [{ minScore: 55.5 }],
      [{ city: 'a' }], [{ city: '<script>alert(1)</script>' }], [{ city: 'x'.repeat(61) }],
    ])('rejects invalid parameters %j', async (query) => {
      const viewer = await seed();
      const res = await discoverAs(viewer, query).expect(422);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('accepts the limits themselves', async () => {
      const viewer = await seed();
      await discoverAs(viewer, { limit: 1, page: 1, minScore: 0 }).expect(200);
      await discoverAs(viewer, { limit: 50, page: 1000, minScore: 100 }).expect(200);
    });

    it('a city override searches somewhere else (case-insensitively), and the score reflects the different city', async () => {
      const viewer = await seed();
      const m1 = await seed({ profile: { city: 'Mumbai', displayName: 'm1' } });
      const m2 = await seed({ profile: { city: 'MUMBAI', displayName: 'm2' } });
      await seed({ profile: { city: 'Pune' } });

      expect((await discoverAs(viewer).expect(200)).body.data.total).toBe(0);
      const res = await discoverAs(viewer, { city: 'mumbai' }).expect(200);
      expect(idsOf(res).sort()).toEqual([m1.userId, m2.userId].sort());
      expect(res.body.data.city).toBe('mumbai');
      expect(scoresOf(res).every((s) => s < 100)).toBe(true); // "looking in different cities" costs points
      expect(res.body.data.items[0].matching.matchingExplanation.concerns).toContain('Looking in different cities');
    });

    it('a partial city name matches nothing: it is compared for equality, never as a pattern', async () => {
      const viewer = await seed();
      await seed({ profile: { city: 'Mumbai' } });
      for (const city of ['Mum', 'M.*', '.*', '^Mumbai$', 'Mumbai|Delhi']) {
        expect((await discoverAs(viewer, { city }).expect(200)).body.data.total).toBe(0);
      }
    });
  });

  describe('scale guards', () => {
    it('scores at most 500 candidates per request, reports that it truncated, and keeps the most complete profiles', async () => {
      const viewer = await seed();
      // 5 low-completion profiles plus 500 higher ones: the pool must be the 500 most complete.
      const lows = await seedMany(5, () => ({ completionScore: 80 }));
      await seedMany(500, (i) => ({ completionScore: 90 + (i % 11) }));

      const seen: string[] = [];
      let truncated = false;
      let total = 0;
      for (let page = 1; page <= 10; page += 1) {
        const res = await discoverAs(viewer, { limit: 50, page }).expect(200);
        seen.push(...idsOf(res));
        truncated = res.body.data.truncated;
        total = res.body.data.total;
      }
      expect(truncated).toBe(true);
      expect(total).toBe(500);
      expect(seen).toHaveLength(500);
      expect(new Set(seen).size).toBe(500);
      for (const low of lows) expect(seen).not.toContain(low);
    });

    it('does not report truncation at exactly the limit', async () => {
      const viewer = await seed();
      await seedMany(500);
      const res = await discoverAs(viewer, { limit: 1 }).expect(200);
      expect(res.body.data).toMatchObject({ total: 500, truncated: false });
    });
  });

  it('bounds the database work itself: the candidate query is limited, not just the response', async () => {
    const viewer = await seed();
    await seedMany(3);
    const limit = jest.spyOn(mongoose.Query.prototype, 'limit');
    await discoverAs(viewer).expect(200);
    const limits = limit.mock.calls.map((c) => c[0]);
    limit.mockRestore();
    expect(limits).toContain(DISCOVERY.POOL_LIMIT + 1); // one extra row, only to detect truncation
  });
});

describe('GET /matches/discover (read-only)', () => {
  it('is read-only with respect to users and profiles', async () => {
    const viewer = await seed();
    await seed();
    await seed({ profile: { smoker: true } });
    const snapshot = async () => JSON.stringify([await UserModel.find({}).sort({ _id: 1 }).lean(), await ProfileModel.find({}).sort({ _id: 1 }).lean()]);
    const before = await snapshot();
    await discoverAs(viewer).expect(200);
    await discoverAs(viewer, { limit: 1, page: 2 }).expect(200);
    expect(await snapshot()).toBe(before);
  });
});
