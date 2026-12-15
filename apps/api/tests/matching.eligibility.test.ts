import request from 'supertest';
import { isOnboardingComplete, evaluateEligibility, toBlockers } from '@/modules/matching/matching.eligibility';
import { ProfileModel } from '@/modules/profile/profile.model';
import { UserModel } from '@/modules/users/user.model';
import { ONBOARDING, PROFILE, app, bearer, fullProfile, minimalProfile, patchProfile, postProfile, registerVerifiedUser } from './helpers';
import { MATCHES, detailAs, discoverAs, eligibilityOf, newId, seed } from './matchHelpers';

const ok = { status: 'active', emailVerifiedAt: new Date() };
const done = { isComplete: true, completionScore: 100 };

describe('evaluateEligibility (pure)', () => {
  it('an active, verified user with completed onboarding and a complete profile is eligible', () => {
    expect(evaluateEligibility({ user: ok, profile: done })).toEqual({ eligible: true, reasons: [] });
  });

  it.each([
    ['no user at all (e.g. soft-deleted)', { user: null, profile: done }, ['account_inactive', 'onboarding_incomplete']],
    ['a suspended user', { user: { ...ok, status: 'suspended' }, profile: done }, ['account_inactive']],
    ['a user flagged deleted', { user: { ...ok, isDeleted: true }, profile: done }, ['account_inactive', 'onboarding_incomplete']],
    ['an unverified email', { user: { status: 'active', emailVerifiedAt: undefined }, profile: done }, ['email_unverified', 'onboarding_incomplete']],
    ['an email verification of null', { user: { status: 'active', emailVerifiedAt: null }, profile: done }, ['email_unverified', 'onboarding_incomplete']],
    ['no profile', { user: ok, profile: null }, ['profile_missing', 'onboarding_incomplete']],
    ['a profile not marked complete', { user: ok, profile: { isComplete: false, completionScore: 95 } }, ['profile_incomplete', 'onboarding_incomplete']],
    ['a complete profile below the score threshold', { user: ok, profile: { isComplete: true, completionScore: 79 } }, ['profile_incomplete']],
  ])('%s is not eligible', (_label, input, reasons) => {
    const r = evaluateEligibility(input as never);
    expect(r.eligible).toBe(false);
    expect(r.reasons).toEqual(reasons);
  });

  it('the threshold is inclusive: exactly 80 is enough', () => {
    expect(evaluateEligibility({ user: ok, profile: { isComplete: true, completionScore: 80 } }).eligible).toBe(true);
  });

  it('reports every reason at once', () => {
    const r = evaluateEligibility({ user: { status: 'suspended', emailVerifiedAt: undefined }, profile: { isComplete: false, completionScore: 10 } });
    expect(r.reasons).toEqual(['account_inactive', 'email_unverified', 'profile_incomplete', 'onboarding_incomplete']);
  });
});

describe('isOnboardingComplete (the required onboarding steps)', () => {
  it.each([
    ['everything done', { user: ok, profile: done }, true],
    ['phone not verified (that step is optional)', { user: { ...ok }, profile: done }, true],
    ['no email verification', { user: { status: 'active' }, profile: done }, false],
    ['no profile started', { user: ok, profile: null }, false],
    ['a profile that is not complete', { user: ok, profile: { isComplete: false, completionScore: 99 } }, false],
    ['no account', { user: null, profile: done }, false],
    ['a deleted account', { user: { ...ok, isDeleted: true }, profile: done }, false],
  ])('%s -> %s', (_label, input, expected) => {
    expect(isOnboardingComplete(input as never)).toBe(expected);
  });

  it('a suspended account has still *completed* onboarding (suspension is a separate rule)', () => {
    expect(isOnboardingComplete({ user: { ...ok, status: 'suspended' }, profile: done })).toBe(true);
  });
});

describe('toBlockers: the only thing a person is told about why they cannot match', () => {
  it.each([
    [['email_unverified', 'onboarding_incomplete'], ['verify_email']],
    [['profile_missing', 'onboarding_incomplete'], ['create_profile']],
    [['profile_incomplete', 'onboarding_incomplete'], ['complete_profile']],
    [['profile_incomplete'], ['complete_profile']],
    [['account_inactive'], ['account_unavailable']],
    [['onboarding_incomplete'], []],
    [['account_inactive', 'email_unverified', 'profile_incomplete', 'onboarding_incomplete'], ['account_unavailable', 'verify_email', 'complete_profile']],
    [[], []],
  ] as const)('%j -> %j', (reasons, blockers) => {
    expect(toBlockers([...reasons])).toEqual(blockers);
  });
});

describe('matching eligibility agrees with Phase 4 onboarding (parity)', () => {
  const states: [string, Parameters<typeof seed>[0]][] = [
    ['complete', {}],
    ['no profile', { profile: null }],
    ['an essential field missing', { profile: { smoker: undefined } }],
    ['a profile flagged incomplete', { raw: { isComplete: false } }],
    ['an unverified email', { user: { emailVerifiedAt: undefined } }],
    ['a complete profile with a low stored score', { raw: { completionScore: 70 } }],
    ['no phone verification', {}],
  ];

  it.each(states)('required onboarding steps: %s', async (_label, opts) => {
    const u = await seed(opts);
    const status = (await request(app).get(`${ONBOARDING}/status`).set(bearer(u.accessToken)).expect(200)).body.data;
    const user = await UserModel.findById(u.userId).lean();
    const profile = await ProfileModel.findOne({ userId: u.userId }).lean();
    expect(isOnboardingComplete({ user, profile })).toBe(status.requiredStepsComplete);
  });
});

describe('GET /matches/eligibility', () => {
  it('an eligible viewer: just a yes', async () => {
    const res = await eligibilityOf(await seed()).expect(200);
    expect(res.body.data).toEqual({ eligible: true, blockers: [] });
  });

  it.each([
    ['no profile', { profile: null }, ['create_profile']],
    ['an essential field missing (a high score alone is not enough)', { profile: { budgetMin: undefined, budgetMax: undefined } }, ['complete_profile']],
    ['a profile stored below the threshold', { raw: { completionScore: 70 } }, ['complete_profile']],
    ['a profile flagged incomplete', { raw: { isComplete: false } }, ['complete_profile']],
  ] as [string, Parameters<typeof seed>[0], string[]][])('a viewer with %s gets a next step, and only that', async (_label, opts, blockers) => {
    const res = await eligibilityOf(await seed(opts)).expect(200);
    expect(res.body.data).toEqual({ eligible: false, blockers });
  });

  it('never reveals scores, missing fields or thresholds', async () => {
    for (const opts of [{ profile: null }, { profile: { smoker: undefined } }, { raw: { completionScore: 70 } }, {}] as Parameters<typeof seed>[0][]) {
      const text = JSON.stringify((await eligibilityOf(await seed(opts)).expect(200)).body);
      expect(text).not.toMatch(/score|threshold|missing|essential|budget|smoker|percent|\d{2,}/i);
    }
  });

  it('requires a verified email and an active account (checked before matching rules)', async () => {
    const a = await eligibilityOf(await seed({ user: { emailVerifiedAt: undefined } })).expect(403);
    expect(a.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    const b = await eligibilityOf(await seed({ user: { status: 'suspended' } })).expect(403);
    expect(b.body.error.code).toBe('ACCOUNT_SUSPENDED');
  });

  it('requires authentication', async () => {
    await request(app).get(`${MATCHES}/eligibility`).expect(401);
  });
});

describe('a viewer who is not eligible cannot match at all', () => {
  const cases: [string, () => ReturnType<typeof seed>, string[]][] = [
    ['has no profile', () => seed({ profile: null }), ['create_profile']],
    ['has an incomplete profile', () => seed({ profile: { smoker: undefined } }), ['complete_profile']],
    ['has a profile below the score threshold', () => seed({ raw: { completionScore: 79 } }), ['complete_profile']],
    ['has a profile flagged incomplete', () => seed({ raw: { isComplete: false } }), ['complete_profile']],
  ];

  it.each(cases)('discover is refused when the viewer %s', async (_label, make, blockers) => {
    const viewer = await make();
    await seed(); // there IS a perfectly good candidate
    const res = await discoverAs(viewer).expect(403);
    expect(res.body.error.code).toBe('MATCHING_NOT_ELIGIBLE');
    expect(res.body.error.details).toEqual({ blockers });
    expect(res.body.data).toBeUndefined();
  });

  it.each(cases)('and so are match details when the viewer %s', async (_label, make) => {
    const viewer = await make();
    const other = await seed();
    const res = await detailAs(viewer, other.userId).expect(403);
    expect(res.body.error.code).toBe('MATCHING_NOT_ELIGIBLE');
  });

  it('the refusal says what to do next, but nothing about scores, fields, or anyone else', async () => {
    const viewer = await seed({ profile: { budgetMin: undefined, budgetMax: undefined } });
    const other = await seed({ profile: { displayName: 'Somebody Else' } });
    const text = JSON.stringify((await discoverAs(viewer).expect(403)).body);
    expect(text).not.toContain(other.userId);
    expect(text).not.toContain('Somebody Else');
    expect(text).not.toMatch(/budget|score|essential|threshold|\d{2,}/i);
  });
});

describe('eligibility follows the real profile lifecycle (Phase 4 integration)', () => {
  it('becomes eligible exactly when the profile is completed through the API, and stops when it is deleted', async () => {
    const u = await registerVerifiedUser();
    const status = async () => (await request(app).get(`${MATCHES}/eligibility`).set(bearer(u.accessToken)).expect(200)).body.data;

    expect(await status()).toEqual({ eligible: false, blockers: ['create_profile'] });

    await postProfile(u, minimalProfile()).expect(201);
    expect(await status()).toEqual({ eligible: false, blockers: ['complete_profile'] });

    const { firstName, lastName, dateOfBirth, ...rest } = fullProfile();
    expect([firstName, lastName, dateOfBirth]).toHaveLength(3);
    await patchProfile(u, rest).expect(200);
    expect(await status()).toEqual({ eligible: true, blockers: [] });
    await request(app).get(`${MATCHES}/discover`).set(bearer(u.accessToken)).expect(200);

    await patchProfile(u, { smoker: null }).expect(200);
    expect((await status()).eligible).toBe(false);
    await request(app).get(`${MATCHES}/discover`).set(bearer(u.accessToken)).expect(403);

    await patchProfile(u, { smoker: false }).expect(200);
    expect((await status()).eligible).toBe(true);

    await u.device.delete(PROFILE).set(bearer(u.accessToken)).expect(200);
    expect(await status()).toEqual({ eligible: false, blockers: ['create_profile'] });
  });

  it('a candidate drops out of discovery the moment their profile is no longer complete, and returns when it is fixed again', async () => {
    const viewer = await seed();
    const cand = await seed();
    expect((await discoverAs(viewer).expect(200)).body.data.total).toBe(1);

    await ProfileModel.updateOne({ userId: cand.userId }, { $unset: { smoker: 1 }, $set: { isComplete: false, completionScore: 97 } });
    expect((await discoverAs(viewer).expect(200)).body.data.total).toBe(0);
    await detailAs(viewer, cand.userId).expect(404);

    await ProfileModel.updateOne({ userId: cand.userId }, { $set: { smoker: false, isComplete: true, completionScore: 100 } });
    expect((await discoverAs(viewer).expect(200)).body.data.total).toBe(1);
  });

  it('suspension and verification changes take effect on the next request', async () => {
    const viewer = await seed();
    const cand = await seed();
    await UserModel.updateOne({ _id: cand.userId }, { status: 'suspended' });
    expect((await discoverAs(viewer).expect(200)).body.data.total).toBe(0);
    await UserModel.updateOne({ _id: cand.userId }, { status: 'active' });
    expect((await discoverAs(viewer).expect(200)).body.data.total).toBe(1);
    await UserModel.updateOne({ _id: cand.userId }, { $unset: { emailVerifiedAt: 1 } });
    expect((await discoverAs(viewer).expect(200)).body.data.total).toBe(0);
  });

  it('an unknown id is simply not a candidate', async () => {
    await detailAs(await seed(), newId()).expect(404);
  });
});
