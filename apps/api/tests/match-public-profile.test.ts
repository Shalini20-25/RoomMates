import { Types } from 'mongoose';
import { PUBLIC_FACTOR_KEYS, matchPublicProfileSchema, respond } from '@/modules/matching/matching.contract';
import { PROFILE_PROJECTION, toMatchPublicProfile, toPublicCompatibility } from '@/modules/matching/match-public-profile.dto';
import { scorePair, toScoringProfile, type ScoringProfile } from '@/modules/matching/matching.scoring';
import type { IProfile } from '@/modules/profile/profile.model';
import { profileDoc } from './matchHelpers';

const NOW = new Date(Date.UTC(2026, 5, 14));

/** A profile document carrying EVERYTHING, including every field the public contract forbids. */
const fullDoc = (o: Record<string, unknown> = {}): IProfile =>
  ({
    _id: new Types.ObjectId(), userId: new Types.ObjectId(), revision: 7, completedAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
    completionScore: 93, isComplete: true, firstName: 'Secretfirst', lastName: 'Secretlast', company: 'Secret Company', college: 'Secret College',
    ...profileDoc({ dateOfBirth: '2000-06-15', displayName: 'Dana D.', bio: 'Hello there.', profilePhotoUrl: 'https://res.cloudinary.com/rm/d.jpg', ...o }),
  }) as unknown as IProfile;

const sp = (p: IProfile) => toScoringProfile(p, NOW);
const dto = (p: IProfile, other: IProfile = fullDoc()) => toMatchPublicProfile(p, scorePair(sp(other), sp(p)), NOW);

const allKeys = (v: unknown, out = new Set<string>()): Set<string> => {
  if (Array.isArray(v)) v.forEach((x) => allKeys(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.add(k); allKeys(x, out); }
  return out;
};

describe('toMatchPublicProfile: the explicit mapping', () => {
  it('maps every public field, in its contract group, from the right source field', () => {
    const p = fullDoc({ gender: 'female', city: 'Delhi', state: 'Delhi', country: 'India', smoker: false, drinker: true, petsFriendly: true, vegetarian: true, nonVegetarian: false, vegan: false });
    const out = dto(p);
    expect(out.identity).toEqual({ userId: p.userId.toString(), displayName: 'Dana D.', profilePhotoUrl: 'https://res.cloudinary.com/rm/d.jpg' });
    expect(out.demographics).toEqual({ age: 25, gender: 'female' });
    expect(out.location).toEqual({ city: 'Delhi', state: 'Delhi', country: 'India' });
    expect(out.lifestyle).toEqual({
      sleepSchedule: 'regular', wakeupSchedule: 'morning', cleanlinessLevel: 'tidy', smoker: false, drinker: true, petsFriendly: true,
      vegetarian: true, nonVegetarian: false, vegan: false, cookingFrequency: 'often',
    });
    expect(out.housing).toEqual({ budgetMin: 8000, budgetMax: 15000, preferredLocations: ['Lajpat Nagar', 'Saket'], moveInDate: '2030-03-01' });
    expect(out.professional).toEqual({ occupation: 'professional', workMode: 'hybrid' });
    expect(out.profile).toEqual({ bio: 'Hello there.' });
    expect(Object.keys(out).sort()).toEqual(['demographics', 'housing', 'identity', 'lifestyle', 'location', 'matching', 'professional', 'profile']);
  });

  it('copies nothing the contract does not list, even when the source object carries it', () => {
    const p = fullDoc();
    const text = JSON.stringify(dto(p));
    for (const secret of ['Secretfirst', 'Secretlast', 'Secret Company', 'Secret College', '2000-06-15']) expect(text).not.toContain(secret);
    const keys = allKeys(dto(p));
    for (const k of ['_id', 'revision', 'completionScore', 'isComplete', 'completedAt', 'createdAt', 'updatedAt', 'firstName', 'lastName', 'company', 'college', 'dateOfBirth', 'roommateGenderPreference', 'preferredAgeMin', 'preferredAgeMax']) {
      expect(keys.has(k)).toBe(false);
    }
  });

  it('does not modify the source document', () => {
    const p = fullDoc();
    const before = JSON.stringify(p);
    dto(p);
    expect(JSON.stringify(p)).toBe(before);
  });

  it('derives age from the birth date at the given moment, and never emits the date or the year', () => {
    const born = (iso: string) => dto(fullDoc({ dateOfBirth: iso }));
    expect(born('2000-06-15').demographics.age).toBe(25); // the day before the 26th birthday (NOW = 14 June)
    expect(toMatchPublicProfile(fullDoc({ dateOfBirth: '2000-06-15' }), scorePair(sp(fullDoc()), sp(fullDoc())), new Date(Date.UTC(2026, 5, 15))).demographics.age).toBe(26);
    expect(born('2000-06-14').demographics.age).toBe(26);
    expect(born('2000-06-16').demographics.age).toBe(25);
    const text = JSON.stringify(born('1987-03-09'));
    expect(text).not.toContain('1987');
    expect(text).not.toContain('03-09');
  });

  it('a leap-day birthday is aged correctly', () => {
    const p = fullDoc({ dateOfBirth: '2000-02-29' });
    expect(toMatchPublicProfile(p, scorePair(sp(p), sp(p)), new Date(Date.UTC(2025, 1, 28))).demographics.age).toBe(24);
    expect(toMatchPublicProfile(p, scorePair(sp(p), sp(p)), new Date(Date.UTC(2025, 2, 1))).demographics.age).toBe(25);
  });

  it('leaves blank optional fields out, keeps every group, and defaults the localities list', () => {
    const p = fullDoc({ bio: undefined, profilePhotoUrl: undefined, wakeupSchedule: undefined, drinker: undefined, moveInDate: undefined, workMode: undefined, preferredLocations: undefined });
    const out = JSON.parse(JSON.stringify(dto(p)));
    expect(out.identity).not.toHaveProperty('profilePhotoUrl');
    expect(out.profile).toEqual({});
    expect(out.lifestyle).not.toHaveProperty('wakeupSchedule');
    expect(out.housing).toEqual({ budgetMin: 8000, budgetMax: 15000, preferredLocations: [] });
    expect(out.professional).toEqual({ occupation: 'professional' });
  });

  it('the database projection lists only fields the mapper or scoring needs', () => {
    const fields = PROFILE_PROJECTION.split(' ');
    for (const forbidden of ['firstName', 'lastName', 'company', 'college', 'revision', 'completedAt', 'createdAt', 'updatedAt', '_id']) expect(fields).not.toContain(forbidden);
    expect(new Set(fields).size).toBe(fields.length);
  });
});

describe('the contract is strict at every level', () => {
  const valid = JSON.parse(JSON.stringify(dto(fullDoc()))) as Record<string, Record<string, unknown>>;

  it('accepts a correctly mapped profile', () => {
    expect(matchPublicProfileSchema.safeParse(valid).success).toBe(true);
  });

  it.each([
    ['top level', []],
    ['identity', ['identity']],
    ['demographics', ['demographics']],
    ['location', ['location']],
    ['lifestyle', ['lifestyle']],
    ['housing', ['housing']],
    ['professional', ['professional']],
    ['profile', ['profile']],
    ['matching', ['matching']],
    ['compatibilityBreakdown', ['matching', 'compatibilityBreakdown']],
    ['categories', ['matching', 'compatibilityBreakdown', 'categories']],
    ['a category', ['matching', 'compatibilityBreakdown', 'categories', 'lifestyle']],
    ['matchingExplanation', ['matching', 'matchingExplanation']],
  ])('rejects an unknown key added at %s', (_label, path) => {
    for (const extra of ['dateOfBirth', 'email', 'phone', 'profileCompletionScore', 'isAdmin', 'anything']) {
      const copy = JSON.parse(JSON.stringify(valid));
      let node = copy;
      for (const step of path) node = node[step];
      node[extra] = 'x';
      expect(matchPublicProfileSchema.safeParse(copy).success).toBe(false);
    }
  });

  it('rejects an unknown key inside a factor', () => {
    const copy = JSON.parse(JSON.stringify(valid));
    copy.matching.compatibilityBreakdown.factors[0].confidence = 90;
    expect(matchPublicProfileSchema.safeParse(copy).success).toBe(false);
  });

  it('rejects a factor that is not on the public list (e.g. the hard preferences)', () => {
    for (const key of ['genderPreference', 'agePreference', 'completion', 'verification']) {
      const copy = JSON.parse(JSON.stringify(valid));
      copy.matching.compatibilityBreakdown.factors[0].key = key;
      expect(matchPublicProfileSchema.safeParse(copy).success).toBe(false);
    }
  });

  it('rejects out-of-range values', () => {
    for (const mutate of [
      (c: any) => { c.matching.compatibilityScore = 101; },
      (c: any) => { c.matching.compatibilityScore = 55.5; },
      (c: any) => { c.demographics.age = 5; },
      (c: any) => { c.identity.userId = 'not-an-id'; },
      (c: any) => { c.housing.moveInDate = '2030-03-01T00:00:00Z'; },
      (c: any) => { c.lifestyle.sleepSchedule = 'whenever'; },
    ]) {
      const copy = JSON.parse(JSON.stringify(valid));
      mutate(copy);
      expect(matchPublicProfileSchema.safeParse(copy).success).toBe(false);
    }
  });

  it('respond() refuses a payload with an extra field, logs only paths and codes, and never echoes the value', () => {
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const leaky = { ...valid, identity: { ...valid.identity, dateOfBirth: '1996-07-23-SECRET' } };
    expect(() => respond(matchPublicProfileSchema, leaky)).toThrow(/public contract/);
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toContain('unrecognized_keys@identity');
    expect(logged).not.toContain('1996-07-23-SECRET');
    log.mockRestore();
  });

  it('exposes exactly the approved factor keys', () => {
    expect([...PUBLIC_FACTOR_KEYS].sort()).toEqual([
      'budget', 'city', 'cleanliness', 'cooking', 'diet', 'drinking', 'localities', 'moveIn', 'occupation', 'pets', 'sleepSchedule', 'smoking', 'wakeupSchedule', 'workMode',
    ]);
  });
});

describe('toPublicCompatibility: breakdown and explanation', () => {
  const a = { age: 25, gender: 'female', city: 'Delhi', sleepSchedule: 'regular', wakeupSchedule: 'morning', cleanlinessLevel: 'tidy', smoker: false, drinker: false, petsFriendly: true, vegetarian: true, nonVegetarian: false, vegan: false, cookingFrequency: 'often', budgetMin: 8000, budgetMax: 15000, preferredLocations: ['Saket', 'Lajpat Nagar'], moveInDate: new Date('2030-03-01T00:00:00Z'), occupation: 'professional', workMode: 'hybrid' } as unknown as ScoringProfile;
  const b = { ...a, sleepSchedule: 'night_owl', wakeupSchedule: 'late_morning', cleanlinessLevel: 'moderate', drinker: true, vegetarian: false, nonVegetarian: true, cookingFrequency: 'sometimes', budgetMin: 10000, budgetMax: 20000, preferredLocations: ['Saket', 'Hauz Khas', 'Green Park'], moveInDate: new Date('2030-03-31T00:00:00Z'), workMode: 'remote' } as unknown as ScoringProfile;

  it('the worked example: score, categories, factors, and words', () => {
    const out = toPublicCompatibility(scorePair(a, b));
    expect(out.compatibilityScore).toBe(81);
    expect(out.compatibilityBreakdown.rating).toBe('good');
    expect(out.compatibilityBreakdown.categories).toEqual({
      lifestyle: { score: 69, weight: 40 }, housing: { score: 82, weight: 30 }, preferences: { score: 100, weight: 20 }, professional: { score: 85, weight: 10 },
    });
    expect(Object.fromEntries(out.compatibilityBreakdown.factors.map((f) => [f.key, f.score]))).toEqual({
      sleepSchedule: 60, wakeupSchedule: 70, cleanliness: 65, smoking: 100, drinking: 30, pets: 100, diet: 50, cooking: 80,
      budget: 91, city: 100, localities: 50, moveIn: 75, occupation: 100, workMode: 70,
    });
    expect(out.matchingExplanation.strengths).toEqual([
      'Budgets overlap (71% of the narrower range is shared)', 'Both are non-smokers', 'Looking in the same city', 'Same occupation type', 'Similar cooking habits',
    ]);
    expect(out.matchingExplanation.concerns).toEqual(['One drinks and the other does not']);
    expect(out.matchingExplanation.summary).toBe(
      'A good match (81/100). Strengths: Budgets overlap (71% of the narrower range is shared); Both are non-smokers; Looking in the same city. Things to discuss: One drinks and the other does not.',
    );
  });

  it('the factor weights add up to the category weights they belong to', () => {
    const out = toPublicCompatibility(scorePair(a, b));
    for (const [cat, total] of [['lifestyle', 100], ['housing', 100], ['professional', 100]] as const) {
      expect(out.compatibilityBreakdown.factors.filter((f) => f.category === cat).reduce((n, f) => n + f.weight, 0)).toBe(total);
    }
  });

  it('never mentions the hard preferences, in the factors or in any sentence', () => {
    const out = toPublicCompatibility(scorePair(a, b));
    expect(out.compatibilityBreakdown.factors.map((f) => f.key)).not.toContain('genderPreference');
    expect(out.compatibilityBreakdown.factors.map((f) => f.key)).not.toContain('agePreference');
    const words = JSON.stringify(out.matchingExplanation);
    expect(words).not.toMatch(/gender pref|age pref|preferences are/i);
    expect(out.compatibilityBreakdown.categories.preferences).toEqual({ score: 100, weight: 20 }); // a number only
  });

  it('omits factors that could not be evaluated, rather than flagging them', () => {
    const blank = { ...b, wakeupSchedule: undefined, drinker: undefined, cookingFrequency: undefined } as unknown as ScoringProfile;
    const out = toPublicCompatibility(scorePair(a, blank));
    expect(out.compatibilityBreakdown.factors).toHaveLength(11);
    for (const k of ['wakeupSchedule', 'drinking', 'cooking']) expect(out.compatibilityBreakdown.factors.map((f) => f.key)).not.toContain(k);
    expect(JSON.stringify(out)).not.toMatch(/available|coverage|confidence/);
  });

  it('says nothing about how complete the other profile is, however sparse it is', () => {
    const sparse = { age: 30, city: 'Delhi', gender: 'male', sleepSchedule: 'regular', smoker: false, budgetMin: 9000, budgetMax: 14000, cleanlinessLevel: 'tidy' } as unknown as ScoringProfile;
    const out = toPublicCompatibility(scorePair(a, sparse));
    expect(JSON.stringify(out)).not.toMatch(/less certain|missing|incomplete|complet|confiden|coverage|details/i);
  });

  it('shows at most five strengths and five concerns, and three of each in the summary', () => {
    const bad = { ...b, sleepSchedule: 'early_bird', cleanlinessLevel: 'spotless', smoker: true, drinker: true, petsFriendly: false, cookingFrequency: 'daily', workMode: 'remote', city: 'Mumbai' } as unknown as ScoringProfile;
    const out = toPublicCompatibility(scorePair({ ...a, workMode: 'onsite', cookingFrequency: 'never', cleanlinessLevel: 'relaxed', sleepSchedule: 'night_owl' } as unknown as ScoringProfile, bad));
    expect(out.matchingExplanation.concerns).toHaveLength(5);
    expect(out.matchingExplanation.summary.match(/;/g)?.length ?? 0).toBeLessThanOrEqual(4);
  });
});

describe('what the output may depend on (property test over random pairs)', () => {
  const rng = (seed: number) => () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
  const r = rng(424242);
  const pick = <T>(l: readonly T[]): T => l[Math.floor(r() * l.length)] as T;
  const maybe = <T>(v: T, p = 0.8): T | undefined => (r() < p ? v : undefined);

  const randomDoc = (): IProfile =>
    fullDoc({
      gender: pick(['male', 'female', 'non_binary']), city: pick(['Delhi', 'Mumbai']),
      sleepSchedule: maybe(pick(['early_bird', 'regular', 'night_owl', 'irregular'])), wakeupSchedule: maybe(pick(['early', 'morning', 'late_morning', 'late'])),
      cleanlinessLevel: maybe(pick(['relaxed', 'moderate', 'tidy', 'spotless'])), smoker: maybe(r() < 0.3), drinker: maybe(r() < 0.4), petsFriendly: maybe(r() < 0.5),
      vegetarian: maybe(r() < 0.5), nonVegetarian: maybe(r() < 0.4), vegan: maybe(r() < 0.1), cookingFrequency: maybe(pick(['never', 'rarely', 'sometimes', 'often', 'daily'])),
      budgetMin: 5000 + Math.floor(r() * 10) * 1000, budgetMax: 16000 + Math.floor(r() * 10) * 1000,
      preferredLocations: maybe(['A', 'B', 'C', 'D'].filter(() => r() < 0.5)), moveInDate: maybe(new Date(Date.UTC(2030, 0, 1 + Math.floor(r() * 200)))),
      occupation: maybe(pick(['student', 'professional', 'intern', 'graduate', 'other'])), workMode: maybe(pick(['onsite', 'hybrid', 'remote'])),
      roommateGenderPreference: undefined, preferredAgeMin: undefined, preferredAgeMax: undefined,
    });
  const pairs = Array.from({ length: 400 }, () => [randomDoc(), randomDoc()] as const);

  // Every sentence the engine can say about a pair. Anything else appearing in an explanation fails the test.
  const ALLOWED: RegExp[] = [
    /^Similar sleep schedules$/, /^Slightly different sleep schedules$/, /^Very different sleep schedules$/, /^Both have irregular sleep schedules$/, /^One has an irregular sleep schedule$/,
    /^Similar wake-up times$/, /^Slightly different wake-up times$/, /^Very different wake-up times$/, /^Both have irregular wake-up times$/, /^One has irregular wake-up times$/,
    /^Same cleanliness standards$/, /^Slightly different cleanliness standards$/, /^Very different cleanliness standards$/,
    /^Both smoke$/, /^Both are non-smokers$/, /^One smokes and the other does not$/,
    /^Both drink$/, /^Neither drinks$/, /^One drinks and the other does not$/,
    /^Both are fine with pets$/, /^Neither wants pets$/, /^Different views on pets$/,
    /^Same food preferences$/, /^Food preferences are close \(vegan and vegetarian\)$/, /^Different food preferences \((vegetarian and non-vegetarian|vegan and non-vegetarian)\)$/,
    /^Cook about equally often$/, /^Similar cooking habits$/, /^Quite different cooking habits$/,
    /^Budgets overlap \(\d+% of the narrower range is shared\)$/, /^Budgets do not overlap \(about \d+% apart\)$/,
    /^Looking in the same city$/, /^Looking in different cities$/,
    /^No preferred localities in common$/, /^\d+ preferred (locality|localities) in common$/,
    /^Same move-in date$/, /^Move-in dates are \d+ days apart$/, /^Move-in dates are about \d+ weeks apart$/,
    /^Same occupation type$/, /^Different occupation types$/, /^Similar stage of life \(student, intern or graduate\)$/,
    /^Different stages of life \(student and working professional\)$/, /^Different occupation types, similar stage of life$/,
    /^Same work arrangement$/, /^One works from home while the other commutes$/, /^Compatible work arrangements \(hybrid\)$/,
  ];

  it('uses only public factors, and every sentence is one of the approved phrasings (400 pairs)', () => {
    for (const [x, y] of pairs) {
      const out = toPublicCompatibility(scorePair(sp(x), sp(y)));
      for (const f of out.compatibilityBreakdown.factors) expect(PUBLIC_FACTOR_KEYS as readonly string[]).toContain(f.key);
      for (const sentence of [...out.matchingExplanation.strengths, ...out.matchingExplanation.concerns]) {
        expect(ALLOWED.some((re) => re.test(sentence))).toBe(true);
      }
      expect(out.matchingExplanation.summary).toMatch(/^(An excellent|A good|A fair|A weak) match \(\d+\/100\)\./);
    }
  });

  it('the public score equals the engine score, and the categories agree with it', () => {
    for (const [x, y] of pairs.slice(0, 150)) {
      const s = scorePair(sp(x), sp(y));
      const out = toPublicCompatibility(s);
      expect(out.compatibilityScore).toBe(s.overall);
      for (const c of ['lifestyle', 'housing', 'preferences', 'professional'] as const) expect(out.compatibilityBreakdown.categories[c].score).toBe(s.categories[c].score);
    }
  });

  it('the output depends on public fields only: changing every private field changes nothing', () => {
    for (const [x, y] of pairs.slice(0, 100)) {
      const baseline = JSON.stringify(toMatchPublicProfile(y, scorePair(sp(x), sp(y)), NOW));
      const altered = { ...y, firstName: 'Z', lastName: 'Z', company: 'Other Co', college: 'Other U', completionScore: 81, revision: 99, isComplete: true, completedAt: new Date(0) } as IProfile;
      expect(JSON.stringify(toMatchPublicProfile(altered, scorePair(sp(x), sp(altered)), NOW))).toBe(baseline);
    }
  });

  it('a satisfied preference never changes what is shown (only whether the person is shown)', () => {
    for (const [x, y] of pairs.slice(0, 100)) {
      const open = { ...y, roommateGenderPreference: 'any', preferredAgeMin: 18, preferredAgeMax: 100 } as IProfile;
      const narrower = { ...y, roommateGenderPreference: x.gender, preferredAgeMin: 20, preferredAgeMax: 60 } as IProfile;
      expect(JSON.stringify(toMatchPublicProfile(narrower, scorePair(sp(x), sp(narrower)), NOW))).toBe(JSON.stringify(toMatchPublicProfile(open, scorePair(sp(x), sp(open)), NOW)));
    }
  });
});
