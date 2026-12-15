import { CATEGORY_WEIGHTS, DISCOVERY, FACTOR_WEIGHTS, RATING_TIERS } from '@/modules/matching/matching.constants';
import {
  FACTOR_KEYS, agePreferencesMet, genderPreferencesMet, scorePair, toScoringProfile, type FactorKey, type MatchScore, type ScoringProfile,
} from '@/modules/matching/matching.scoring';
import type { IProfile } from '@/modules/profile/profile.model';

/** A fully specified profile whose every factor is evaluable. Override what a test cares about. */
const P = (o: Record<string, unknown> = {}): ScoringProfile =>
  ({
    age: 25, gender: 'female', city: 'Delhi',
    sleepSchedule: 'regular', wakeupSchedule: 'morning', cleanlinessLevel: 'tidy', smoker: false, drinker: false, petsFriendly: true,
    vegetarian: true, nonVegetarian: false, vegan: false, cookingFrequency: 'often',
    budgetMin: 8000, budgetMax: 15000, preferredLocations: ['Saket', 'Lajpat Nagar'], moveInDate: new Date('2030-03-01T00:00:00Z'),
    occupation: 'professional', workMode: 'hybrid',
    ...o,
  }) as unknown as ScoringProfile;

const factorOf = (s: MatchScore, key: FactorKey) => s.factors.find((f) => f.key === key)!;
/** Score of one factor for a pair, in both directions (every factor must be symmetric). */
const both = (key: FactorKey, a: Record<string, unknown>, b: Record<string, unknown>): [number | null, number | null] => [
  factorOf(scorePair(P(a), P(b)), key).score, factorOf(scorePair(P(b), P(a)), key).score,
];
const expectFactor = (key: FactorKey, a: Record<string, unknown>, b: Record<string, unknown>, expected: number | null) => {
  const [ab, ba] = both(key, a, b);
  expect(ab).toBe(expected);
  expect(ba).toBe(expected);
};

describe('configuration', () => {
  it('category weights are lifestyle 40 / housing 30 / preferences 20 / professional 10 and total 100', () => {
    expect(CATEGORY_WEIGHTS).toEqual({ lifestyle: 40, housing: 30, preferences: 20, professional: 10 });
    expect(Object.values(CATEGORY_WEIGHTS).reduce((n, w) => n + w, 0)).toBe(100);
  });

  it.each(Object.entries(FACTOR_WEIGHTS))('the factor weights inside "%s" total exactly 100', (_cat, weights) => {
    expect(Object.values(weights).reduce((n, w) => n + w, 0)).toBe(100);
  });

  it('every factor in the registry matches the declared weights and appears once', () => {
    const s = scorePair(P(), P());
    expect(new Set(FACTOR_KEYS).size).toBe(FACTOR_KEYS.length);
    expect(FACTOR_KEYS).toHaveLength(16);
    for (const f of s.factors) {
      expect((FACTOR_WEIGHTS[f.category] as Record<string, number>)[f.key]).toBe(f.weight);
    }
  });

  it('rating tiers are ordered and discovery limits are sane', () => {
    expect(RATING_TIERS.excellent).toBeGreaterThan(RATING_TIERS.good);
    expect(RATING_TIERS.good).toBeGreaterThan(RATING_TIERS.fair);
    expect(DISCOVERY.DEFAULT_LIMIT).toBeLessThanOrEqual(DISCOVERY.MAX_LIMIT);
  });
});

describe('lifestyle factors', () => {
  it.each([
    ['early_bird', 'early_bird', 100], ['regular', 'regular', 100], ['night_owl', 'night_owl', 100],
    ['early_bird', 'regular', 60], ['regular', 'night_owl', 60],
    ['early_bird', 'night_owl', 15],
    ['irregular', 'irregular', 60], ['irregular', 'regular', 40], ['night_owl', 'irregular', 40],
  ])('sleep schedule %s vs %s = %i', (a, b, expected) => expectFactor('sleepSchedule', { sleepSchedule: a }, { sleepSchedule: b }, expected));

  it.each([
    ['early', 'early', 100], ['early', 'morning', 70], ['early', 'late_morning', 40], ['early', 'late', 10],
    ['morning', 'late', 40], ['late_morning', 'late', 70],
    ['irregular', 'irregular', 60], ['irregular', 'early', 40],
  ])('wake-up %s vs %s = %i', (a, b, expected) => expectFactor('wakeupSchedule', { wakeupSchedule: a }, { wakeupSchedule: b }, expected));

  it.each([
    ['relaxed', 'relaxed', 100], ['tidy', 'tidy', 100], ['relaxed', 'moderate', 65], ['moderate', 'tidy', 65],
    ['relaxed', 'tidy', 30], ['moderate', 'spotless', 30], ['relaxed', 'spotless', 0],
  ])('cleanliness %s vs %s = %i', (a, b, expected) => expectFactor('cleanliness', { cleanlinessLevel: a }, { cleanlinessLevel: b }, expected));

  it.each([
    [true, true, 100], [false, false, 100], [true, false, 0],
  ])('smoking %s vs %s = %i (the heaviest single mismatch)', (a, b, expected) => expectFactor('smoking', { smoker: a }, { smoker: b }, expected));

  it.each([[true, true, 100], [false, false, 100], [true, false, 30]])('drinking %s vs %s = %i', (a, b, e) =>
    expectFactor('drinking', { drinker: a }, { drinker: b }, e));

  it.each([[true, true, 100], [false, false, 100], [true, false, 40]])('pets %s vs %s = %i', (a, b, e) =>
    expectFactor('pets', { petsFriendly: a }, { petsFriendly: b }, e));

  const diet = {
    vegan: { vegan: true, vegetarian: true, nonVegetarian: false },
    vegetarian: { vegan: false, vegetarian: true, nonVegetarian: false },
    nonVeg: { vegan: false, vegetarian: false, nonVegetarian: true },
  };
  it.each([
    ['vegan', 'vegan', 100], ['vegetarian', 'vegetarian', 100], ['nonVeg', 'nonVeg', 100],
    ['vegan', 'vegetarian', 80], ['vegetarian', 'nonVeg', 50], ['vegan', 'nonVeg', 30],
  ] as const)('diet %s vs %s = %i', (a, b, expected) => expectFactor('diet', diet[a], diet[b], expected));

  it('diet is derived sensibly from the flags: explicit "not vegetarian" counts as non-vegetarian; no true flag and no answer is unknown', () => {
    expectFactor('diet', { vegetarian: false, nonVegetarian: undefined, vegan: undefined }, diet.nonVeg, 100);
    expectFactor('diet', { vegetarian: undefined, nonVegetarian: undefined, vegan: undefined }, diet.nonVeg, null);
  });

  it.each([
    ['never', 'never', 100], ['often', 'often', 100], ['never', 'rarely', 80], ['rarely', 'often', 55],
    ['never', 'often', 30], ['never', 'daily', 10],
  ])('cooking %s vs %s = %i', (a, b, expected) => expectFactor('cooking', { cookingFrequency: a }, { cookingFrequency: b }, expected));
});

describe('housing factors', () => {
  const budget = (aMin: number, aMax: number, bMin: number, bMax: number) =>
    both('budget', { budgetMin: aMin, budgetMax: aMax }, { budgetMin: bMin, budgetMax: bMax });

  it.each([
    ['identical ranges', [8000, 15000, 8000, 15000], 100],
    ['one inside the other', [8000, 15000, 10000, 12000], 100],
    ['partial overlap (5000 of the narrower 7000)', [8000, 15000, 10000, 20000], 91],
    ['half of the narrower range shared', [8000, 12000, 10000, 16000], 85],
    ['touching at a single price', [8000, 10000, 10000, 15000], 70],
    ['identical single prices', [10000, 10000, 10000, 10000], 100],
    ['a single price inside a range', [10000, 10000, 8000, 15000], 100],
  ])('overlapping ranges: %s', (_label, [a, b, c, d], expected) => {
    const [ab, ba] = budget(a as number, b as number, c as number, d as number);
    expect(ab).toBe(expected);
    expect(ba).toBe(expected);
  });

  it.each([
    ['a ~13% gap', [5000, 10000, 12000, 15000], 28],
    ['two single prices ~17% apart', [10000, 10000, 12000, 12000], 20],
    ['a ~25% gap is already worthless', [8000, 9000, 12000, 12000], 0],
    ['very far apart', [5000, 6000, 20000, 25000], 0],
  ])('non-overlapping ranges: %s', (_label, [a, b, c, d], expected) => {
    const [ab, ba] = budget(a as number, b as number, c as number, d as number);
    expect(ab).toBe(expected);
    expect(ba).toBe(expected);
  });

  it('is unavailable unless both people gave both bounds', () => {
    expectFactor('budget', { budgetMin: 5000, budgetMax: undefined }, {}, null);
    expectFactor('budget', { budgetMin: undefined, budgetMax: undefined }, {}, null);
  });

  it('city: same city (ignoring case and spacing) = 100, different = 0, missing = unavailable', () => {
    expectFactor('city', { city: 'Delhi' }, { city: '  delhi ' }, 100);
    expectFactor('city', { city: 'Delhi' }, { city: 'Mumbai' }, 0);
    expectFactor('city', { city: undefined }, { city: 'Mumbai' }, null);
  });

  it.each([
    ['identical lists', ['Saket', 'Lajpat Nagar'], ['Saket', 'Lajpat Nagar'], 100],
    ['a subset (compared with the shorter list)', ['Saket'], ['Saket', 'Hauz Khas', 'Green Park'], 100],
    ['one of two shared', ['Saket', 'Lajpat Nagar'], ['Saket', 'Hauz Khas', 'Green Park'], 50],
    ['none shared', ['Saket'], ['Dwarka'], 0],
    ['case and spacing ignored', ['SAKET '], ['saket'], 100],
    ['duplicates collapse', ['Saket', 'saket', 'SAKET'], ['Saket', 'Dwarka'], 100],
  ])('localities: %s', (_label, a, b, expected) => expectFactor('localities', { preferredLocations: a }, { preferredLocations: b }, expected));

  it('localities are unavailable when either list is empty', () => {
    expectFactor('localities', { preferredLocations: [] }, { preferredLocations: ['Saket'] }, null);
    expectFactor('localities', { preferredLocations: undefined }, { preferredLocations: ['Saket'] }, null);
  });

  it.each([
    [0, 100], [15, 88], [30, 75], [60, 50], [90, 25], [120, 0], [400, 0],
  ])('move-in dates %i days apart = %i (linear, zero at 120 days)', (days, expected) => {
    const a = new Date('2030-03-01T00:00:00Z');
    const b = new Date(a.getTime() + days * 86_400_000);
    expectFactor('moveIn', { moveInDate: a }, { moveInDate: b }, expected);
  });

  it('move-in is unavailable if either date is missing', () => {
    expectFactor('moveIn', { moveInDate: undefined }, { moveInDate: new Date() }, null);
  });
});

describe('preference factors (mutual, hard)', () => {
  it.each([
    ['both unstated', {}, {}, true],
    ['"any" on both', { roommateGenderPreference: 'any' }, { roommateGenderPreference: 'any' }, true],
    ['a wants female, b is female', { roommateGenderPreference: 'female' }, { gender: 'female' }, true],
    ['a wants male, b is female', { roommateGenderPreference: 'male' }, { gender: 'female' }, false],
    ['b wants male, a is female', { gender: 'female' }, { roommateGenderPreference: 'male' }, false],
    ['a wants non-binary, b is non-binary', { roommateGenderPreference: 'non_binary' }, { gender: 'non_binary' }, true],
    ['a wants female, b is "other"', { roommateGenderPreference: 'female' }, { gender: 'other' }, false],
    ['"other" only satisfies "any"', { roommateGenderPreference: 'any' }, { gender: 'other' }, true],
    ['both want the other\'s gender', { gender: 'male', roommateGenderPreference: 'female' }, { gender: 'female', roommateGenderPreference: 'male' }, true],
    ['both want their own gender, and differ', { gender: 'male', roommateGenderPreference: 'male' }, { gender: 'female', roommateGenderPreference: 'female' }, false],
  ])('gender: %s', (_label, a, b, ok) => {
    expect(genderPreferencesMet(P(a), P(b))).toBe(ok);
    expect(genderPreferencesMet(P(b), P(a))).toBe(ok); // symmetric
    expectFactor('genderPreference', a, b, ok ? 100 : 0);
  });

  it.each([
    ['unstated', {}, { age: 40 }, true],
    ['inside the range', { preferredAgeMin: 22, preferredAgeMax: 32 }, { age: 27 }, true],
    ['at the lower bound (inclusive)', { preferredAgeMin: 22, preferredAgeMax: 32 }, { age: 22 }, true],
    ['at the upper bound (inclusive)', { preferredAgeMin: 22, preferredAgeMax: 32 }, { age: 32 }, true],
    ['one below', { preferredAgeMin: 22, preferredAgeMax: 32 }, { age: 21 }, false],
    ['one above', { preferredAgeMin: 22, preferredAgeMax: 32 }, { age: 33 }, false],
    ['only a minimum', { preferredAgeMin: 30 }, { age: 29 }, false],
    ['only a maximum', { preferredAgeMax: 30 }, { age: 31 }, false],
    ['open-ended minimum met', { preferredAgeMin: 30 }, { age: 80 }, true],
  ])('age: %s', (_label, prefs, other, ok) => {
    const a = P({ age: 25, ...prefs });
    const b = P(other);
    expect(agePreferencesMet(a, b)).toBe(ok);
    expect(agePreferencesMet(b, a)).toBe(ok);
    expect(factorOf(scorePair(a, b), 'agePreference').score).toBe(ok ? 100 : 0);
  });

  it('the other side\'s preference counts too', () => {
    const a = P({ age: 25 });
    const b = P({ age: 40, preferredAgeMin: 35, preferredAgeMax: 50 });
    expect(agePreferencesMet(a, b)).toBe(false); // b would not take a 25-year-old
    expect(agePreferencesMet(b, a)).toBe(false);
  });

  it('an unstated preference is "no restriction", so those factors are always evaluable', () => {
    const s = scorePair(P({ roommateGenderPreference: undefined }), P({ preferredAgeMin: undefined }));
    expect(factorOf(s, 'genderPreference').available).toBe(true);
    expect(factorOf(s, 'agePreference').available).toBe(true);
  });

  it('the failure message is worded neutrally, never saying whose preference failed', () => {
    const s = scorePair(P({ roommateGenderPreference: 'male' }), P());
    expect(factorOf(s, 'genderPreference').summary).toBe('Gender preferences are not compatible');
  });
});

describe('professional factors', () => {
  it.each([
    ['professional', 'professional', 100], ['student', 'student', 100], ['other', 'other', 100],
    ['student', 'intern', 70], ['intern', 'graduate', 70], ['student', 'graduate', 70],
    ['professional', 'graduate', 55], ['professional', 'intern', 55],
    ['professional', 'student', 35],
    ['other', 'student', 50], ['professional', 'other', 50],
  ])('occupation %s vs %s = %i', (a, b, expected) => expectFactor('occupation', { occupation: a }, { occupation: b }, expected));

  it.each([
    ['onsite', 'onsite', 100], ['remote', 'remote', 100], ['hybrid', 'hybrid', 100],
    ['hybrid', 'onsite', 70], ['hybrid', 'remote', 70], ['onsite', 'remote', 35],
  ])('work mode %s vs %s = %i', (a, b, expected) => expectFactor('workMode', { workMode: a }, { workMode: b }, expected));
});

describe('missing data', () => {
  it('a factor either person left blank is skipped, not guessed', () => {
    const s = scorePair(P({ wakeupSchedule: undefined }), P());
    expect(factorOf(s, 'wakeupSchedule')).toMatchObject({ available: false, score: null, summary: null });
  });

  it('a category is the weighted average of only its available factors', () => {
    // Only sleep (weight 20) is evaluable in lifestyle: the category score is exactly the sleep score.
    const sparse = { wakeupSchedule: undefined, cleanlinessLevel: undefined, smoker: undefined, drinker: undefined, petsFriendly: undefined, vegetarian: undefined, nonVegetarian: undefined, vegan: undefined, cookingFrequency: undefined };
    const s = scorePair(P({ ...sparse, sleepSchedule: 'early_bird' }), P({ ...sparse, sleepSchedule: 'regular' }));
    expect(s.categories.lifestyle).toEqual({ weight: 40, score: 60, coverage: 20 });
  });

  it('a category with no evaluable factor has a null score and 0 coverage, and is left out of the overall', () => {
    const none = { occupation: undefined, workMode: undefined };
    const withPro = scorePair(P(), P());
    const noPro = scorePair(P(none), P(none));
    expect(noPro.categories.professional).toEqual({ weight: 10, score: null, coverage: 0 });
    // Everything else is a perfect 100, so dropping a perfect category keeps the overall at 100.
    expect(withPro.overall).toBe(100);
    expect(noPro.overall).toBe(100);
  });

  it('missing a category is renormalised over the others, not counted as zero', () => {
    const a = P({ sleepSchedule: 'early_bird' });
    const b = P({ sleepSchedule: 'night_owl' }); // 15: pulls lifestyle down
    const none = { occupation: undefined, workMode: undefined };
    const full = scorePair(a, b);
    const noPro = scorePair({ ...a, ...none }, { ...b, ...none });
    expect(noPro.overall).toBeLessThan(full.overall); // the dropped category was a perfect 100, so the lifestyle dip weighs more
    const lifestyle = noPro.categories.lifestyle.score as number;
    expect(noPro.overall).toBe(Math.round((40 * lifestyle + 30 * 100 + 20 * 100) / 90));
  });

  it('confidence is the share of total weight that had data on both sides', () => {
    expect(scorePair(P(), P()).confidence).toBe(100);
    const none = { occupation: undefined, workMode: undefined };
    expect(scorePair(P(none), P(none)).confidence).toBe(90); // professional (10) had no data
    const sparse = { wakeupSchedule: undefined, drinker: undefined, cookingFrequency: undefined }; // 10 + 8 + 8 = 26% of lifestyle
    expect(scorePair(P(sparse), P(sparse)).confidence).toBe(90); // 40 x 0.74 + 60 = 89.6
  });

  it('with no evidence beyond hard preferences, confidence says so (20) instead of pretending', () => {
    const empty = { gender: undefined, city: undefined, sleepSchedule: undefined, wakeupSchedule: undefined, cleanlinessLevel: undefined, smoker: undefined, drinker: undefined, petsFriendly: undefined, vegetarian: undefined, nonVegetarian: undefined, vegan: undefined, cookingFrequency: undefined, budgetMin: undefined, budgetMax: undefined, preferredLocations: undefined, moveInDate: undefined, occupation: undefined, workMode: undefined };
    const s = scorePair(P(empty), P(empty));
    expect(s.confidence).toBe(20);
    expect(s.factors.filter((f) => f.available).map((f) => f.key)).toEqual(['genderPreference', 'agePreference']);
  });
});

describe('worked example (every number below is hand-calculated)', () => {
  // Lifestyle: sleep regular/night_owl 60, wake morning/late_morning 70, clean tidy/moderate 65, smoke 100,
  //   drink false/true 30, pets 100, diet vegetarian/non-veg 50, cooking often/sometimes 80
  //   = (20x60 + 10x70 + 20x65 + 15x100 + 8x30 + 7x100 + 12x50 + 8x80) / 100 = 68.8
  // Housing: budget 8-15k vs 10-20k = 70 + 30 x (5000/7000) = 91.43; city 100; localities 1/2 shared = 50; move-in 30 days = 75
  //   = (45x91.4286 + 20x100 + 20x50 + 15x75) / 100 = 82.39
  // Preferences: both unrestricted = 100.   Professional: same occupation 100, hybrid/remote 70 = 85
  // Overall = (40x68.8 + 30x82.3929 + 20x100 + 10x85) / 100 = 80.74 -> 81
  const a = P();
  const b = P({
    sleepSchedule: 'night_owl', wakeupSchedule: 'late_morning', cleanlinessLevel: 'moderate', drinker: true,
    vegetarian: false, nonVegetarian: true, cookingFrequency: 'sometimes',
    budgetMin: 10000, budgetMax: 20000, preferredLocations: ['Saket', 'Hauz Khas', 'Green Park'],
    moveInDate: new Date('2030-03-31T00:00:00Z'), workMode: 'remote',
  });

  it('produces the expected factor scores', () => {
    const s = scorePair(a, b);
    const scores = Object.fromEntries(s.factors.map((f) => [f.key, f.score]));
    expect(scores).toEqual({
      sleepSchedule: 60, wakeupSchedule: 70, cleanliness: 65, smoking: 100, drinking: 30, pets: 100, diet: 50, cooking: 80,
      budget: 91, city: 100, localities: 50, moveIn: 75,
      genderPreference: 100, agePreference: 100,
      occupation: 100, workMode: 70,
    });
  });

  it('produces the expected category and overall scores', () => {
    const s = scorePair(a, b);
    expect(Object.fromEntries(Object.entries(s.categories).map(([k, v]) => [k, v.score]))).toEqual({ lifestyle: 69, housing: 82, preferences: 100, professional: 85 });
    expect(s.overall).toBe(81);
    expect(s.rating).toBe('good');
    expect(s.confidence).toBe(100);
    expect(s.dealbreakers).toEqual([]);
  });

  it('the same score in either direction', () => {
    expect(scorePair(b, a).overall).toBe(81);
  });

  it('highlights the strongest and weakest factors, most important first', () => {
    const s = scorePair(a, b);
    expect(s.strengths).toEqual([
      'Budgets overlap (71% of the narrower range is shared)',
      'Gender preferences are compatible',
      'Age preferences are compatible',
      'Both are non-smokers',
      'Looking in the same city',
    ]);
    expect(s.concerns).toEqual(['One drinks and the other does not']);
  });
});

describe('dealbreakers', () => {
  it('a violated gender preference forces the overall to 0, however good everything else is', () => {
    const s = scorePair(P({ roommateGenderPreference: 'male' }), P());
    expect(s.dealbreakers).toEqual(['gender_preference']);
    expect(s.overall).toBe(0);
    expect(s.rating).toBe('low');
    expect(s.categories.lifestyle.score).toBe(100); // the breakdown is still honest
    expect(s.categories.preferences.score).toBe(50);
  });

  it('a violated age preference is a dealbreaker too, and both can fire together', () => {
    expect(scorePair(P({ preferredAgeMin: 30 }), P()).dealbreakers).toEqual(['age_preference']);
    expect(scorePair(P({ preferredAgeMin: 30, roommateGenderPreference: 'male' }), P()).dealbreakers).toEqual(['gender_preference', 'age_preference']);
    expect(scorePair(P({ preferredAgeMin: 30, roommateGenderPreference: 'male' }), P()).categories.preferences.score).toBe(0);
  });

  it('is detected from either side', () => {
    expect(scorePair(P(), P({ roommateGenderPreference: 'male' })).overall).toBe(0);
    expect(scorePair(P(), P({ preferredAgeMax: 20 })).overall).toBe(0);
  });
});

describe('properties over many random pairs', () => {
  /** Small deterministic PRNG so a failure reproduces. */
  const rng = (seed: number) => () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const pick = <T>(r: () => number, list: readonly T[]): T => list[Math.floor(r() * list.length)] as T;
  const maybe = <T>(r: () => number, v: T, p = 0.8): T | undefined => (r() < p ? v : undefined);

  function randomProfile(r: () => number): ScoringProfile {
    const lo = 3000 + Math.floor(r() * 20) * 1000;
    return {
      age: 18 + Math.floor(r() * 40),
      gender: pick(r, ['male', 'female', 'non_binary', 'other']),
      city: pick(r, ['Delhi', 'Mumbai', ' delhi ']),
      sleepSchedule: maybe(r, pick(r, ['early_bird', 'regular', 'night_owl', 'irregular'])),
      wakeupSchedule: maybe(r, pick(r, ['early', 'morning', 'late_morning', 'late', 'irregular'])),
      cleanlinessLevel: maybe(r, pick(r, ['relaxed', 'moderate', 'tidy', 'spotless'])),
      smoker: maybe(r, r() < 0.3), drinker: maybe(r, r() < 0.4), petsFriendly: maybe(r, r() < 0.5),
      vegetarian: maybe(r, r() < 0.5), nonVegetarian: maybe(r, r() < 0.4), vegan: maybe(r, r() < 0.15),
      cookingFrequency: maybe(r, pick(r, ['never', 'rarely', 'sometimes', 'often', 'daily'])),
      budgetMin: maybe(r, lo), budgetMax: maybe(r, lo + Math.floor(r() * 12) * 1000),
      preferredLocations: maybe(r, ['A', 'B', 'C', 'D', 'E'].filter(() => r() < 0.5)),
      moveInDate: maybe(r, new Date(Date.UTC(2030, 0, 1 + Math.floor(r() * 200)))),
      occupation: maybe(r, pick(r, ['student', 'professional', 'intern', 'graduate', 'other'])),
      workMode: maybe(r, pick(r, ['onsite', 'hybrid', 'remote'])),
      roommateGenderPreference: maybe(r, pick(r, ['male', 'female', 'non_binary', 'any']), 0.4),
      preferredAgeMin: maybe(r, 18 + Math.floor(r() * 15), 0.3),
      preferredAgeMax: maybe(r, 35 + Math.floor(r() * 25), 0.3),
    } as unknown as ScoringProfile;
  }

  const r = rng(20260101);
  const pairs = Array.from({ length: 600 }, () => [randomProfile(r), randomProfile(r)] as const);

  it('is symmetric: scorePair(a, b) equals scorePair(b, a) in every number it reports (600 pairs)', () => {
    for (const [a, b] of pairs) {
      const x = scorePair(a, b);
      const y = scorePair(b, a);
      expect(x.overall).toBe(y.overall);
      expect(x.confidence).toBe(y.confidence);
      expect(x.dealbreakers).toEqual(y.dealbreakers);
      expect(x.factors.map((f) => f.score)).toEqual(y.factors.map((f) => f.score));
      expect(x.categories).toEqual(y.categories);
    }
  });

  it('every score is a whole number in range, and the rating always agrees with the overall (600 pairs)', () => {
    for (const [a, b] of pairs) {
      const s = scorePair(a, b);
      expect(Number.isInteger(s.overall) && s.overall >= 0 && s.overall <= 100).toBe(true);
      expect(Number.isInteger(s.confidence) && s.confidence >= 0 && s.confidence <= 100).toBe(true);
      for (const f of s.factors) {
        if (f.available) expect(Number.isInteger(f.score) && (f.score as number) >= 0 && (f.score as number) <= 100).toBe(true);
        else expect(f.score).toBeNull();
      }
      const expected = s.overall >= RATING_TIERS.excellent ? 'excellent' : s.overall >= RATING_TIERS.good ? 'good' : s.overall >= RATING_TIERS.fair ? 'fair' : 'low';
      expect(s.rating).toBe(expected);
      if (s.dealbreakers.length) expect(s.overall).toBe(0);
    }
  });

  it('a profile compared with an identical copy of itself (preferences satisfied) scores a perfect 100', () => {
    for (const [a] of pairs.slice(0, 200)) {
      // "irregular" is only partly compatible even with itself (60, by design), so use a regular pattern here.
      const self = {
        ...a, roommateGenderPreference: undefined, preferredAgeMin: undefined, preferredAgeMax: undefined,
        sleepSchedule: a.sleepSchedule === 'irregular' ? 'regular' : a.sleepSchedule,
        wakeupSchedule: a.wakeupSchedule === 'irregular' ? 'morning' : a.wakeupSchedule,
      } as ScoringProfile;
      expect(scorePair(self, { ...self }).overall).toBe(100);
    }
  });

  it('two irregular sleepers are only partly compatible, even with each other', () => {
    const s = scorePair(P({ sleepSchedule: 'irregular', wakeupSchedule: 'irregular' }), P({ sleepSchedule: 'irregular', wakeupSchedule: 'irregular' }));
    expect(factorOf(s, 'sleepSchedule').score).toBe(60);
    expect(factorOf(s, 'wakeupSchedule').score).toBe(60);
    expect(s.overall).toBeLessThan(100);
  });

  it('is monotonic: making an already-compared thing match never lowers the score (no dealbreakers involved)', () => {
    const fields = ['sleepSchedule', 'wakeupSchedule', 'cleanlinessLevel', 'smoker', 'drinker', 'petsFriendly', 'cookingFrequency', 'city', 'occupation', 'workMode'] as const;
    let checked = 0;
    for (const [a, b0] of pairs) {
      const b = { ...b0, roommateGenderPreference: undefined, preferredAgeMin: undefined, preferredAgeMax: undefined };
      const a2 = { ...a, roommateGenderPreference: undefined, preferredAgeMin: undefined, preferredAgeMax: undefined };
      const before = scorePair(a2, b).overall;
      for (const f of fields) {
        // Only factors that were ALREADY evaluable: filling in a blank adds new evidence, which may legitimately pull the score down.
        if (a2[f] === undefined || b[f] === undefined) continue;
        const aligned = { ...b, [f]: a2[f] } as ScoringProfile;
        expect(scorePair(a2, aligned).overall).toBeGreaterThanOrEqual(before);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(1000);
  });

  it('adding data can lower a score: a newly evaluable, below-average factor is new evidence, not a penalty for being blank', () => {
    const noSleep = { sleepSchedule: undefined };
    const blank = scorePair(P(noSleep), P({ sleepSchedule: 'night_owl' }));
    const known = scorePair(P({ sleepSchedule: 'early_bird' }), P({ sleepSchedule: 'night_owl' }));
    expect(factorOf(blank, 'sleepSchedule').available).toBe(false);
    expect(known.overall).toBeLessThan(blank.overall);
    expect(known.confidence).toBeGreaterThan(blank.confidence);
  });
});

describe('explanations', () => {
  it('summaries contain no personal data (no ages, emails, names, ids)', () => {
    const s = scorePair(P({ age: 29 }), P({ age: 31 }));
    const text = JSON.stringify(s.factors.map((f) => f.summary)) + s.strengths.join() + s.concerns.join();
    expect(text).not.toMatch(/@|\b29\b|\b31\b|[a-f0-9]{24}/);
  });

  it('shows at most five strengths and five concerns', () => {
    const s = scorePair(P(), P());
    expect(s.strengths.length).toBeLessThanOrEqual(5);
    const bad = scorePair(P({ sleepSchedule: 'early_bird', cleanlinessLevel: 'relaxed', smoker: true, drinker: true, petsFriendly: true, cookingFrequency: 'never', workMode: 'onsite', city: 'Delhi' }),
      P({ sleepSchedule: 'night_owl', cleanlinessLevel: 'spotless', smoker: false, drinker: false, petsFriendly: false, cookingFrequency: 'daily', workMode: 'remote', city: 'Mumbai' }));
    expect(bad.concerns).toHaveLength(5);
    expect(bad.overall).toBeLessThan(70); // many clashes, but budget, diet and preferences still agree
  });
});

describe('toScoringProfile', () => {
  const profile = {
    userId: 'x', firstName: 'Secret', lastName: 'Name', displayName: 'S N.', dateOfBirth: new Date(Date.UTC(2000, 5, 15)), gender: 'female', city: 'Delhi', state: 'Delhi',
    company: 'Secret Co', college: 'Secret U', bio: 'private bio', profilePhotoUrl: 'https://x', smoker: false, preferredLocations: ['Saket'],
    completionScore: 100, isComplete: true, revision: 3,
  } as unknown as IProfile;

  it('carries age, never the date of birth, names, company or any other identifying data', () => {
    const sp = toScoringProfile(profile, new Date(Date.UTC(2026, 5, 14)));
    expect(sp.age).toBe(25); // the day before the 26th birthday
    expect(toScoringProfile(profile, new Date(Date.UTC(2026, 5, 15))).age).toBe(26);
    const keys = Object.keys(sp);
    for (const forbidden of ['dateOfBirth', 'firstName', 'lastName', 'displayName', 'company', 'college', 'bio', 'profilePhotoUrl', 'userId', 'state', 'completionScore', 'revision']) {
      expect(keys).not.toContain(forbidden);
    }
    expect(JSON.stringify(sp)).not.toMatch(/Secret|2000/);
  });
});
