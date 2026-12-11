import { ProfileModel } from '@/modules/profile/profile.model';
import { birthDateForAge, dateOnly, fullProfile, minimalProfile, patchProfile, postProfile, registerVerifiedUser } from './helpers';

/** Every table below: POST the bad value, expect 422 on that field, and prove nothing was stored. */
async function rejectsOnCreate(body: Record<string, unknown>, field: string) {
  const u = await registerVerifiedUser();
  const res = await postProfile(u, body).expect(422);
  expect(res.body.error.code).toBe('VALIDATION_ERROR');
  expect(Object.keys(res.body.error.details.fields).join(' ')).toContain(field);
  expect(await ProfileModel.countDocuments({})).toBe(0);
}

describe('required fields', () => {
  it.each(['firstName', 'lastName', 'dateOfBirth'])('rejects a create without %s', async (field) => {
    const body: Record<string, unknown> = minimalProfile();
    delete body[field];
    await rejectsOnCreate(body, field);
  });

  it('rejects an empty body and non-object bodies', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u, {}).expect(422);
    await u.device.post('/api/v1/profile').set('Authorization', `Bearer ${u.accessToken}`).send([]).expect(422);
  });
});

describe('date of birth / minimum age', () => {
  it.each([
    ['17 years and 364 days old (turns 18 tomorrow)', birthDateForAge(18, 1)],
    ['17 years old', birthDateForAge(17)],
    ['a child', birthDateForAge(10)],
    ['born today', dateOnly(0)],
    ['born tomorrow (future)', dateOnly(1)],
    ['born in 2999', '2999-01-01'],
    ['over 100 years old', birthDateForAge(101)],
  ])('rejects %s', async (_label, dateOfBirth) => {
    await rejectsOnCreate(minimalProfile({ dateOfBirth }), 'dateOfBirth');
  });

  it.each([
    ['wrong format', '15/06/2000'],
    ['impossible date', '2000-02-30'],
    ['month 13', '2000-13-01'],
    ['time included', '2000-06-15T00:00:00Z'],
    ['empty string', ''],
    ['whitespace garbage', 'not a date'],
  ])('rejects a malformed date: %s', async (_label, dateOfBirth) => {
    await rejectsOnCreate(minimalProfile({ dateOfBirth }), 'dateOfBirth');
  });

  it.each([
    ['a number', 946684800000],
    ['an object', { $gt: '' }],
    ['null', null],
    ['an array', ['2000-01-01']],
  ])('rejects a non-string date of birth: %s', async (_label, dateOfBirth) => {
    await rejectsOnCreate(minimalProfile({ dateOfBirth }), 'dateOfBirth');
  });

  it('accepts exactly 18 and exactly 100', async () => {
    await postProfile(await registerVerifiedUser(), minimalProfile({ dateOfBirth: birthDateForAge(18) })).expect(201);
    await postProfile(await registerVerifiedUser(), minimalProfile({ dateOfBirth: birthDateForAge(100) })).expect(201);
  });

  it('applies the same rule when updating', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u).expect(201);
    const res = await patchProfile(u, { dateOfBirth: birthDateForAge(17) }).expect(422);
    expect(res.body.error.details.fields.dateOfBirth[0]).toMatch(/at least 18/);
    expect((await ProfileModel.findOne({ userId: u.userId }))?.dateOfBirth.toISOString().slice(0, 10)).toBe(fullProfile().dateOfBirth);
  });
});

describe('names', () => {
  it.each([
    ['empty', ''],
    ['only whitespace', '   '],
    ['digits', '12345'],
    ['starts with punctuation', '-Riya'],
    ['an HTML tag', '<b>Riya</b>'],
    ['a script tag', '<script>alert(1)</script>'],
    ['an emoji', 'Riya😀'],
    ['too long (51)', 'a'.repeat(51)],
    ['a number', 7],
    ['an object', { $ne: null }],
    ['an array', ['Riya']],
  ])('rejects a first name that is %s', async (_label, firstName) => {
    await rejectsOnCreate(minimalProfile({ firstName }), 'firstName');
  });

  it('accepts a 50 character name', async () => {
    await postProfile(await registerVerifiedUser(), minimalProfile({ firstName: 'a'.repeat(50) })).expect(201);
  });

  it('validates the display name too', async () => {
    await rejectsOnCreate(minimalProfile({ displayName: '<img src=x onerror=alert(1)>' }), 'displayName');
    await rejectsOnCreate(minimalProfile({ displayName: 'x'.repeat(61) }), 'displayName');
  });
});

describe('bio', () => {
  it('accepts exactly 500 characters', async () => {
    await postProfile(await registerVerifiedUser(), minimalProfile({ bio: 'a'.repeat(500) })).expect(201);
  });

  it('rejects 501 characters', async () => {
    await rejectsOnCreate(minimalProfile({ bio: 'a'.repeat(501) }), 'bio');
  });

  it('counts length after cleaning, so invisible padding cannot be used to smuggle extra text', async () => {
    await postProfile(await registerVerifiedUser(), minimalProfile({ bio: `${'a'.repeat(500)}\u200B\u200B\u200B   ` })).expect(201);
  });

  it.each([
    ['a script tag', 'hello <script>alert(1)</script>'],
    ['an img onerror', 'x <img src=x onerror=alert(1)>'],
    ['spaced tag', 'x < script >bad'],
    ['an HTML comment', 'x <!-- hidden -->'],
    ['a closing tag', 'oops </div>'],
  ])('rejects %s', async (_label, bio) => {
    await rejectsOnCreate(minimalProfile({ bio }), 'bio');
  });

  it('allows ordinary punctuation, including a bare < or >', async () => {
    const res = await postProfile(await registerVerifiedUser(), minimalProfile({ bio: 'Coffee > tea, and 3 < 4. I like it & you? "quotes" are fine.' })).expect(201);
    expect(res.body.data.profile.bio).toContain('Coffee > tea');
  });

  it('rejects an empty bio on create/update (use null to clear)', async () => {
    await rejectsOnCreate(minimalProfile({ bio: '' }), 'bio');
    await rejectsOnCreate(minimalProfile({ bio: '   ' }), 'bio');
  });
});

describe('enums and booleans', () => {
  it.each([
    ['gender', 'robot'],
    ['sleepSchedule', 'always'],
    ['wakeupSchedule', 'noon-ish'],
    ['cleanlinessLevel', 'filthy'],
    ['cookingFrequency', 'hourly'],
    ['workMode', 'office'],
    ['occupation', 'astronaut'],
    ['roommateGenderPreference', 'everyone'],
  ])('rejects an unknown %s', async (field, value) => {
    await rejectsOnCreate(minimalProfile({ [field]: value }), field);
  });

  it.each([
    ['gender', 'MALE'],
    ['workMode', 'Remote'],
    ['sleepSchedule', ' regular'],
  ])('enums are exact and case-sensitive: %s=%s', async (field, value) => {
    await rejectsOnCreate(minimalProfile({ [field]: value }), field);
  });

  it.each(['smoker', 'drinker', 'petsFriendly', 'vegetarian', 'nonVegetarian', 'vegan'])('%s must be a real boolean, not a string or number', async (field) => {
    await rejectsOnCreate(minimalProfile({ [field]: 'yes' }), field);
    await rejectsOnCreate(minimalProfile({ [field]: 1 }), field);
    await rejectsOnCreate(minimalProfile({ [field]: 'true' }), field);
  });

  it('accepts every allowed value', async () => {
    const options: Record<string, string[]> = {
      gender: ['male', 'female', 'non_binary', 'other'],
      sleepSchedule: ['early_bird', 'regular', 'night_owl', 'irregular'],
      wakeupSchedule: ['early', 'morning', 'late_morning', 'late', 'irregular'],
      cleanlinessLevel: ['relaxed', 'moderate', 'tidy', 'spotless'],
      cookingFrequency: ['never', 'rarely', 'sometimes', 'often', 'daily'],
      workMode: ['onsite', 'hybrid', 'remote'],
      occupation: ['student', 'professional', 'intern', 'graduate', 'other'],
      roommateGenderPreference: ['male', 'female', 'non_binary', 'any'],
    };
    const u = await registerVerifiedUser();
    await postProfile(u, minimalProfile()).expect(201);
    for (const [field, values] of Object.entries(options)) {
      for (const value of values) await patchProfile(u, { [field]: value }).expect(200);
    }
  });
});

describe('diet consistency', () => {
  it('rejects non-vegetarian together with vegetarian or vegan', async () => {
    await rejectsOnCreate(minimalProfile({ vegetarian: true, nonVegetarian: true }), 'nonVegetarian');
    await rejectsOnCreate(minimalProfile({ vegan: true, nonVegetarian: true }), 'nonVegetarian');
  });

  it('rejects vegan with an explicit vegetarian:false', async () => {
    await rejectsOnCreate(minimalProfile({ vegan: true, vegetarian: false }), 'vegetarian');
  });
});

describe('budget', () => {
  it.each([
    ['negative minimum', { budgetMin: -1 }, 'budgetMin'],
    ['negative maximum', { budgetMax: -500 }, 'budgetMax'],
    ['fractional', { budgetMin: 5000.5 }, 'budgetMin'],
    ['a string', { budgetMax: '15000' }, 'budgetMax'],
    ['above the cap', { budgetMax: 1_000_001 }, 'budgetMax'],
    ['Infinity-ish', { budgetMax: 1e21 }, 'budgetMax'],
    ['an object', { budgetMin: { $gt: 0 } }, 'budgetMin'],
    ['min above max', { budgetMin: 20000, budgetMax: 10000 }, 'budgetMax'],
  ])('rejects %s', async (_label, fields, field) => {
    await rejectsOnCreate(minimalProfile(fields), field);
  });

  it('accepts min == max, zero, the cap, and a single bound', async () => {
    await postProfile(await registerVerifiedUser(), minimalProfile({ budgetMin: 9000, budgetMax: 9000 })).expect(201);
    await postProfile(await registerVerifiedUser(), minimalProfile({ budgetMin: 0, budgetMax: 1_000_000 })).expect(201);
    await postProfile(await registerVerifiedUser(), minimalProfile({ budgetMax: 12000 })).expect(201);
  });
});

describe('age preferences', () => {
  it.each([
    ['below 18', { preferredAgeMin: 17 }, 'preferredAgeMin'],
    ['above 100', { preferredAgeMax: 101 }, 'preferredAgeMax'],
    ['fractional', { preferredAgeMin: 22.5 }, 'preferredAgeMin'],
    ['min above max', { preferredAgeMin: 40, preferredAgeMax: 30 }, 'preferredAgeMax'],
  ])('rejects %s', async (_label, fields, field) => {
    await rejectsOnCreate(minimalProfile(fields), field);
  });
});

describe('move-in date', () => {
  it.each([
    ['31 days ago', dateOnly(-31)],
    ['a year ago', dateOnly(-365)],
    ['more than two years away', dateOnly(731)],
    ['2999', '2999-01-01'],
    ['bad format', '01-06-2026'],
    ['impossible date', '2026-02-31'],
  ])('rejects %s', async (_label, moveInDate) => {
    await rejectsOnCreate(minimalProfile({ moveInDate }), 'moveInDate');
  });

  it('accepts a recent past date, today, the near future and the two-year limit', async () => {
    for (const d of [dateOnly(-30), dateOnly(-5), dateOnly(0), dateOnly(45), dateOnly(730)]) {
      await postProfile(await registerVerifiedUser(), minimalProfile({ moveInDate: d })).expect(201);
    }
  });
});

describe('preferred locations', () => {
  it.each([
    ['more than 10', Array.from({ length: 11 }, (_v, i) => `Locality ${i}`)],
    ['too-short entries', ['a']],
    ['HTML in an entry', ['<script>x</script>']],
    ['not an array', 'Saket'],
    ['non-string entries', [1, 2]],
    ['an object', { $in: ['x'] }],
    ['a 81 char entry', ['a'.repeat(81)]],
  ])('rejects %s', async (_label, preferredLocations) => {
    await rejectsOnCreate(minimalProfile({ preferredLocations }), 'preferredLocations');
  });

  it('accepts exactly 10 and an empty list', async () => {
    await postProfile(await registerVerifiedUser(), minimalProfile({ preferredLocations: Array.from({ length: 10 }, (_v, i) => `Locality ${i}`) })).expect(201);
    await postProfile(await registerVerifiedUser(), minimalProfile({ preferredLocations: [] })).expect(201);
  });
});

describe('profile photo URL', () => {
  it.each([
    ['http (not https)', 'http://res.cloudinary.com/x.jpg'],
    ['another host', 'https://evil.example.com/x.jpg'],
    ['a lookalike host', 'https://res.cloudinary.com.evil.example/x.jpg'],
    ['a subdomain trick', 'https://evil.com/res.cloudinary.com/x.jpg'],
    ['embedded credentials', 'https://user:pass@res.cloudinary.com/x.jpg'],
    ['a javascript: URL', 'javascript:alert(1)'],
    ['a data: URL', 'data:image/png;base64,AAAA'],
    ['a protocol-relative URL', '//res.cloudinary.com/x.jpg'],
    ['not a URL', 'just text'],
    ['too long', `https://res.cloudinary.com/${'a'.repeat(500)}.jpg`],
  ])('rejects %s', async (_label, profilePhotoUrl) => {
    await rejectsOnCreate(minimalProfile({ profilePhotoUrl }), 'profilePhotoUrl');
  });

  it('accepts an https link on the allowlisted host', async () => {
    const res = await postProfile(await registerVerifiedUser(), minimalProfile({ profilePhotoUrl: 'https://RES.cloudinary.com/rm/a.jpg' })).expect(201);
    expect(res.body.data.profile.profilePhotoUrl).toBe('https://RES.cloudinary.com/rm/a.jpg');
  });
});

describe('unknown and forbidden fields (mass assignment)', () => {
  it.each([
    ['userId', '64b64b64b64b64b64b64b64b'],
    ['_id', '64b64b64b64b64b64b64b64b'],
    ['id', 'abc'],
    ['completionScore', 100],
    ['isComplete', true],
    ['completedAt', '2020-01-01'],
    ['revision', 99],
    ['createdAt', '2000-01-01'],
    ['role', 'admin'],
    ['email', 'x@y.com'],
    ['emailVerifiedAt', '2020-01-01'],
    ['occupationVerificationLevel', 3],
    ['somethingMadeUp', 'x'],
  ])('rejects the unknown/forbidden field %s', async (field, value) => {
    const u = await registerVerifiedUser();
    const res = await postProfile(u, minimalProfile({ [field]: value })).expect(422);
    expect(JSON.stringify(res.body.error.details)).toContain(field);
    expect(await ProfileModel.countDocuments({})).toBe(0);
  });

  it('rejects a __proto__ / constructor pollution attempt', async () => {
    const u = await registerVerifiedUser();
    await u.device.post('/api/v1/profile').set('Authorization', `Bearer ${u.accessToken}`).set('Content-Type', 'application/json')
      .send('{"firstName":"Riya","lastName":"S","dateOfBirth":"1999-01-01","__proto__":{"isAdmin":true}}').expect(422);
    await u.device.post('/api/v1/profile').set('Authorization', `Bearer ${u.accessToken}`).send(minimalProfile({ constructor: { prototype: { x: 1 } } })).expect(422);
    expect(({} as Record<string, unknown>).isAdmin).toBeUndefined();
  });
});
