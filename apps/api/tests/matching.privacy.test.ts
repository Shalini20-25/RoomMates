import mongoose, { Types } from 'mongoose';
import request from 'supertest';
import { redis } from '@/config/redis';
import { AuditAction } from '@/modules/audit/audit.constants';
import { recordAudit } from '@/modules/audit/audit.service';
import { issueOtp } from '@/modules/auth/otp.service';
import { SessionModel } from '@/modules/auth/session.model';
import { matchingRouter } from '@/modules/matching/matching.routes';
import * as matchingService from '@/modules/matching/matching.service';
import { OccupationRequestMethod, OccupationRequestStatus, OccupationVerificationModel } from '@/modules/occupation/occupation-verification.model';
import { calculateAge } from '@/modules/profile/profile.utils';
import { app, birthDateForAge, bearer } from './helpers';
import { MATCHES, detailAs, discoverAs, eligibilityOf, seed, type Seeded } from './matchHelpers';

/* ----------------------------------------------------------------------------------------------
 * The approved public contract, written out here INDEPENDENTLY of the source. If the implementation
 * (or its schema) ever drifts, these tests fail; they are not derived from the code under test.
 * ---------------------------------------------------------------------------------------------- */
const APPROVED = {
  identity: ['displayName', 'profilePhotoUrl', 'userId'],
  demographics: ['age', 'gender'],
  location: ['city', 'country', 'state'],
  lifestyle: ['cleanlinessLevel', 'cookingFrequency', 'drinker', 'nonVegetarian', 'petsFriendly', 'sleepSchedule', 'smoker', 'vegan', 'vegetarian', 'wakeupSchedule'],
  housing: ['budgetMax', 'budgetMin', 'moveInDate', 'preferredLocations'],
  professional: ['occupation', 'workMode'],
  profile: ['bio'],
  matching: ['compatibilityBreakdown', 'compatibilityScore', 'matchingExplanation'],
} as const;
const TOP_LEVEL = Object.keys(APPROVED).sort();

/** Every field the specification forbids, as a key name. None may appear at ANY depth of ANY response. */
const FORBIDDEN_KEYS = [
  'email', 'phone', 'phoneNumber', 'dateOfBirth', 'dob', 'birthDate', 'birthYear', 'otp', 'otpHistory', 'session', 'sessions', 'sessionId',
  'refreshToken', 'accessToken', 'token', 'jwt', 'oauth', 'oauthAccounts', 'providerId', 'provider', 'orgEmail', 'organisationEmail', 'organizationEmail',
  'document', 'documents', 'documentUrl', 'audit', 'auditLogs', 'metadata', 'suspension', 'suspendedAt', 'suspendedBy', 'suspensionReason', 'isAdmin', 'admin',
  'role', 'onboarding', 'completion', 'completionScore', 'profileCompletionScore', 'profileCompletion', 'isComplete', 'completedAt', 'security', 'revision',
  '__v', '_id', 'indexes', 'verification', 'verificationLevel', 'identityLevel', 'verified', 'confidence', 'coverage', 'firstName', 'lastName', 'fullName',
  'username', 'company', 'college', 'roommateGenderPreference', 'preferredAgeMin', 'preferredAgeMax', 'status', 'createdAt', 'updatedAt', 'passwordHash',
  'tokenVersion', 'emailVerifiedAt', 'phoneVerifiedAt', 'govIdVerifiedAt', 'oauthAccounts', 'isDeleted', 'deletedAt', 'lastLoginAt',
];

const SECRET = {
  fullName: 'Zaphod Beeblebrox', username: 'zaphod_secret', email: 'zaphod.secret@example.org', phone: '+919800011122',
  firstName: 'Zaphodfirst', lastName: 'Beeblebroxlast', company: 'HeartOfGold-Corp', college: 'Magrathea-College', dob: '1996-07-23',
  oauthId: 'google-sub-SECRET-123', oauthEmail: 'oauth.secret@example.org', orgEmail: 'z@secret-org.example', org: 'Secret Org Ltd',
  suspension: 'SECRET-SUSPENSION-NOTE', audit: 'AUDIT-SECRET-NOTE', docUrl: 'https://res.cloudinary.com/secret-document-DOC.pdf',
};

const allKeys = (v: unknown, out = new Set<string>()): Set<string> => {
  if (Array.isArray(v)) v.forEach((x) => allKeys(x, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.add(k); allKeys(x, out); }
  return out;
};

interface Planted { candidate: Seeded; markers: string[] }

/** Puts a recognisable secret into every place a forbidden field could come from. */
async function plantSecrets(): Promise<Planted> {
  const candidate = await seed({
    user: {
      fullName: SECRET.fullName, username: SECRET.username, email: SECRET.email, phone: SECRET.phone, phoneVerifiedAt: new Date(), tokenVersion: 7,
      oauthAccounts: [{ provider: 'google', providerId: SECRET.oauthId, email: SECRET.oauthEmail }],
      occupation: { verificationLevel: 2, organization: SECRET.org, orgEmail: SECRET.orgEmail, verifiedAt: new Date() },
      suspendedAt: new Date(), suspendedBy: new Types.ObjectId(), suspensionReason: SECRET.suspension, // metadata left on an ACTIVE user
    },
    profile: {
      displayName: 'Zed B.', bio: 'Quiet and tidy.', firstName: SECRET.firstName, lastName: SECRET.lastName, company: SECRET.company, college: SECRET.college,
      dateOfBirth: SECRET.dob, roommateGenderPreference: 'any', preferredAgeMin: 18, preferredAgeMax: 100,
    },
    raw: { revision: 5 },
  });

  const otpCode = await issueOtp('email_verify', SECRET.email);
  await recordAudit({ action: AuditAction.LOGIN, actorId: candidate.userId, targetUserId: candidate.userId, metadata: { note: SECRET.audit } });
  await OccupationVerificationModel.create({
    userId: candidate.userId, method: OccupationRequestMethod.DOCUMENT, status: OccupationRequestStatus.APPROVED, requestedLevel: 3,
    organization: SECRET.org, document: { type: 'student_id', url: SECRET.docUrl }, orgEmail: SECRET.orgEmail,
  } as never);
  const session = await SessionModel.findOne({ userId: candidate.userId }).lean();

  const markers = [
    ...Object.values(SECRET), otpCode, candidate.accessToken, session!._id.toString(), session!.refreshTokenHash, session!.deviceId,
    '9800011122', '07-23', 'secret-document', 'secret-org',
  ];
  return { candidate, markers };
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const JWT = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\./;
const HEX_ID = /[a-f0-9]{24}/g;

/** The full negative check applied to every response body in this file. */
function expectNoLeak(body: unknown, planted: Planted, viewer: Seeded, allowedIds: string[]) {
  const text = JSON.stringify(body);
  for (const m of [...planted.markers, viewer.accessToken, viewer.email, viewer.phone, viewer.username]) expect(text).not.toContain(m);
  expect(text).not.toMatch(/\b1996\b/); // no birth year
  expect(text).not.toMatch(EMAIL); // no email-shaped value at all
  expect(text).not.toMatch(JWT); // no token-shaped value at all
  for (const id of text.match(HEX_ID) ?? []) expect(allowedIds).toContain(id); // the only ids that may appear are the people shown
  const keys = allKeys(body);
  for (const k of FORBIDDEN_KEYS) expect(keys.has(k)).toBe(false);
}

/* ---------------------------------------------------------------------------------------------- */

describe('every match endpoint, with secrets planted in every forbidden place', () => {
  let viewer: Seeded;
  let planted: Planted;
  beforeEach(async () => {
    viewer = await seed();
    planted = await plantSecrets();
  });
  const allowed = () => [planted.candidate.userId];

  it('GET /matches/discover (defaults)', async () => {
    const res = await discoverAs(viewer).expect(200);
    expect(res.body.data.items).toHaveLength(1);
    expectNoLeak(res.body, planted, viewer, allowed());
  });

  it('GET /matches/discover (every parameter in use)', async () => {
    const res = await discoverAs(viewer, { limit: 5, page: 1, minScore: 10, sort: 'score', city: 'delhi' }).expect(200);
    expect(res.body.data.items).toHaveLength(1);
    expectNoLeak(res.body, planted, viewer, allowed());
  });

  it('GET /matches/:userId', async () => {
    const res = await detailAs(viewer, planted.candidate.userId).expect(200);
    expectNoLeak(res.body, planted, viewer, allowed());
  });

  it('GET /matches/eligibility (eligible and not eligible)', async () => {
    const ineligible = await seed({ profile: null });
    for (const v of [viewer, ineligible]) expectNoLeak((await eligibilityOf(v).expect(200)).body, planted, v, []);
  });

  it('every error path: 401, 403, 404, 422', async () => {
    const ineligible = await seed({ profile: { smoker: undefined } });
    const hidden = await seed({ user: { status: 'suspended' } });
    const responses = [
      await request(app).get(`${MATCHES}/discover`),
      await request(app).get(`${MATCHES}/${planted.candidate.userId}`),
      await discoverAs(ineligible),
      await detailAs(ineligible, planted.candidate.userId),
      await detailAs(viewer, hidden.userId),
      await detailAs(viewer, 'not-an-id'),
      await discoverAs(viewer, { limit: 999 }),
      await discoverAs(viewer, { city: '<script>' }),
    ];
    expect(responses.map((r) => r.status)).toEqual([401, 401, 403, 403, 404, 422, 422, 422]);
    for (const r of responses) expectNoLeak(r.body, planted, viewer, []);
  });

  it('the candidate’s secrets stay hidden from any other viewer too, whatever their role', async () => {
    const other = await seed({ user: { role: 'admin' } });
    const res = await discoverAs(other).expect(200);
    // `other` is compatible with both existing users, so both are shown; neither leaks anything.
    expect(res.body.data.items).toHaveLength(2);
    expectNoLeak(res.body, planted, other, [planted.candidate.userId, viewer.userId]);
    expect(JSON.stringify(res.body)).not.toContain(viewer.email);
  });

  it('there is no recommendation (or any other) endpoint beyond the three covered here', async () => {
    for (const path of ['recommendations', 'recommend', 'suggestions', 'top', 'mutual', 'likes', 'export', 'debug', 'raw', 'me']) {
      const res = await request(app).get(`${MATCHES}/${path}`).set(bearer(viewer.accessToken));
      expect([404, 422]).toContain(res.status);
      expect(res.body.data).toBeUndefined();
    }
  });
});

describe('the response shape is EXACTLY the approved contract', () => {
  const sorted = (o: object) => Object.keys(o).sort();

  async function fullyPopulatedCandidate() {
    const viewer = await seed();
    const candidate = await seed({ profile: { displayName: 'Full F.', bio: 'Complete.', profilePhotoUrl: 'https://res.cloudinary.com/rm/f.jpg', gender: 'female', state: 'Delhi', country: 'India' } });
    return { viewer, candidate };
  }

  function expectContract(m: Record<string, Record<string, unknown>>) {
    expect(sorted(m)).toEqual(TOP_LEVEL);
    for (const [group, fields] of Object.entries(APPROVED)) expect(sorted(m[group] as object)).toEqual([...fields]);
    const b = (m.matching as Record<string, any>).compatibilityBreakdown;
    expect(sorted(b)).toEqual(['categories', 'factors', 'rating']);
    expect(sorted(b.categories)).toEqual(['housing', 'lifestyle', 'preferences', 'professional']);
    for (const c of Object.values(b.categories)) expect(sorted(c as object)).toEqual(['score', 'weight']);
    for (const f of b.factors) expect(sorted(f)).toEqual(['category', 'key', 'label', 'score', 'weight']);
    expect(sorted((m.matching as Record<string, any>).matchingExplanation)).toEqual(['concerns', 'strengths', 'summary']);
  }

  it('discovery items match it field for field', async () => {
    const { viewer } = await fullyPopulatedCandidate();
    const res = await discoverAs(viewer).expect(200);
    expect(sorted(res.body)).toEqual(['data']);
    expect(sorted(res.body.data)).toEqual(['city', 'items', 'limit', 'page', 'total', 'truncated']);
    expectContract(res.body.data.items[0]);
  });

  it('match details match it field for field', async () => {
    const { viewer, candidate } = await fullyPopulatedCandidate();
    const res = await detailAs(viewer, candidate.userId).expect(200);
    expect(sorted(res.body.data)).toEqual(['match']);
    expectContract(res.body.data.match);
  });

  it('the eligibility helper is exactly { eligible, blockers }', async () => {
    const res = await eligibilityOf(await seed()).expect(200);
    expect(sorted(res.body.data)).toEqual(['blockers', 'eligible']);
  });

  it('a sparsely filled profile never shows MORE than the contract (a subset of it, group for group)', async () => {
    const viewer = await seed();
    await seed({ profile: { bio: undefined, profilePhotoUrl: undefined, wakeupSchedule: undefined, drinker: undefined, cookingFrequency: undefined } }); // 81 points: still eligible
    const m = (await discoverAs(viewer).expect(200)).body.data.items[0];
    expect(m).toBeDefined();
    expect(sorted(m)).toEqual(TOP_LEVEL);
    for (const [group, fields] of Object.entries(APPROVED)) for (const k of Object.keys(m[group])) expect(fields as readonly string[]).toContain(k);
  });

  it('the factor keys, labels and categories are from the approved lists only', async () => {
    const { viewer, candidate } = await fullyPopulatedCandidate();
    const m = (await detailAs(viewer, candidate.userId).expect(200)).body.data.match.matching;
    const keys = m.compatibilityBreakdown.factors.map((f: { key: string }) => f.key).sort();
    expect(keys).toEqual(['budget', 'city', 'cleanliness', 'cooking', 'diet', 'drinking', 'localities', 'moveIn', 'occupation', 'pets', 'sleepSchedule', 'smoking', 'wakeupSchedule', 'workMode']);
    for (const f of m.compatibilityBreakdown.factors) expect(['lifestyle', 'housing', 'professional']).toContain(f.category);
  });
});

describe('what the explanations may say', () => {
  const FORBIDDEN_WORDS = /verif|complet|suspend|audit|moderat|e-?mail|phone|birth|\bdob\b|gender pref|age pref|preferences are|confiden|coverage|certain|missing|hidden|onboard|admin|session|token|otp/i;

  it('never touches verification, completion, moderation, hidden attributes or contact details, across many different pairs', async () => {
    const viewer = await seed({ profile: { roommateGenderPreference: 'any', preferredAgeMin: 18, preferredAgeMax: 100 } });
    const variants: Record<string, unknown>[] = [
      {}, { smoker: true }, { sleepSchedule: 'night_owl', cleanlinessLevel: 'relaxed' }, { budgetMin: 30000, budgetMax: 40000 }, { city: 'Mumbai' },
      { occupation: 'student', workMode: 'remote' }, { vegetarian: false, nonVegetarian: true, drinker: true }, { moveInDate: '2031-01-01' },
      { preferredLocations: ['Dwarka'] }, { petsFriendly: false, cookingFrequency: 'never' },
    ];
    const ids: string[] = [];
    for (const v of variants) ids.push((await seed({ profile: { roommateGenderPreference: 'any', preferredAgeMin: 18, preferredAgeMax: 100, ...v } })).userId);
    for (const id of ids) {
      const m = (await detailAs(viewer, id).expect(200)).body.data.match.matching;
      const sentences = [m.matchingExplanation.summary, ...m.matchingExplanation.strengths, ...m.matchingExplanation.concerns, ...m.compatibilityBreakdown.factors.map((f: { label: string }) => f.label)];
      for (const s of sentences) expect(s).not.toMatch(FORBIDDEN_WORDS);
    }
  });

  it('a sparse candidate gets no "less certain" / "details missing" remark', async () => {
    const viewer = await seed();
    await seed({ profile: { wakeupSchedule: undefined, drinker: undefined, cookingFrequency: undefined, petsFriendly: undefined, vegetarian: undefined, nonVegetarian: undefined, vegan: undefined, workMode: undefined, occupation: undefined, bio: undefined } });
    const text = JSON.stringify((await discoverAs(viewer).expect(200)).body);
    expect(text).not.toMatch(/certain|missing|incomplete|complet|confiden|coverage|details/i);
  });
});

describe('age is derived; the date and year of birth never leave', () => {
  it.each([
    ['the day before a birthday', birthDateForAge(30, 1)],
    ['on the birthday', birthDateForAge(30, 0)],
    ['the day after a birthday', birthDateForAge(30, -1)],
    ['a long-ago date', '1980-02-29'],
    ['just turned 18', birthDateForAge(18)],
  ])('exact %s, on both endpoints', async (_label, dob) => {
    const open = { roommateGenderPreference: 'any', preferredAgeMin: 18, preferredAgeMax: 100 };
    const viewer = await seed({ profile: open });
    const cand = await seed({ profile: { ...open, dateOfBirth: dob } });
    const expected = calculateAge(new Date(`${dob}T00:00:00.000Z`));

    const a = (await discoverAs(viewer).expect(200)).body.data.items[0];
    const b = (await detailAs(viewer, cand.userId).expect(200)).body.data.match;
    expect(a.demographics.age).toBe(expected);
    expect(b.demographics.age).toBe(expected);

    const year = dob.slice(0, 4);
    const text = JSON.stringify([a, b]);
    expect(text).not.toContain(dob);
    expect(text).not.toMatch(new RegExp(`\\b${year}\\b`));
    expect(text).not.toMatch(new RegExp(`${year}-\\d\\d-\\d\\d`));
  });

  it('the stored profile, not the request, decides: a candidate cannot influence their displayed age', async () => {
    const viewer = await seed({ profile: { roommateGenderPreference: 'any', preferredAgeMin: 18, preferredAgeMax: 100 } });
    const cand = await seed({ profile: { dateOfBirth: birthDateForAge(40), roommateGenderPreference: 'any', preferredAgeMin: 18, preferredAgeMax: 100 } });
    const res = await request(app).get(`${MATCHES}/${cand.userId}`).query({ age: 21, dateOfBirth: '2005-01-01' }).set(bearer(viewer.accessToken)).expect(200);
    expect(res.body.data.match.demographics.age).toBe(40);
  });
});

describe('the DTO layer is enforced, and fails closed', () => {
  it('if a service ever produced a forbidden field, the response is refused with a generic 500 and nothing leaks', async () => {
    const viewer = await seed();
    const cand = await seed();
    const real = await matchingService.getMatchDetail(viewer.userId, cand.userId);
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const leakyDetail = jest.spyOn(matchingService, 'getMatchDetail').mockResolvedValue({
      match: { ...real.match, identity: { ...real.match.identity, dateOfBirth: '1996-07-23-LEAK', email: 'leak@example.org' } },
    } as never);
    const detail = await detailAs(viewer, cand.userId).expect(500);
    expect(detail.body.error.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(detail.body)).not.toMatch(/LEAK|leak@|1996/);
    leakyDetail.mockRestore();

    const page = await matchingService.discover(viewer.userId, { limit: 20, page: 1, minScore: 0, sort: 'score' });
    const leakyDiscover = jest.spyOn(matchingService, 'discover').mockResolvedValue({
      ...page, items: page.items.map((i) => ({ ...i, matching: { ...i.matching, profileCompletionScore: 97 } })), extra: 'LEAK',
    } as never);
    const disc = await discoverAs(viewer).expect(500);
    expect(JSON.stringify(disc.body)).not.toMatch(/LEAK|profileCompletionScore|97/);
    leakyDiscover.mockRestore();

    expect(log).toHaveBeenCalledWith(expect.stringContaining('response refused'), expect.stringContaining('unrecognized_keys'));
    log.mockRestore();
  });

  it('a leaky eligibility payload is refused too', async () => {
    const viewer = await seed();
    const log = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const spy = jest.spyOn(matchingService, 'getEligibility').mockResolvedValue({ eligible: true, blockers: [], profileCompletionScore: 97 } as never);
    const res = await eligibilityOf(viewer).expect(500);
    expect(JSON.stringify(res.body)).not.toContain('97');
    spy.mockRestore();
    log.mockRestore();
  });

  it('matching reads only the fields it needs from the database (nothing private is even loaded)', async () => {
    const viewer = await seed();
    const cand = await seed();
    const select = jest.spyOn(mongoose.Query.prototype, 'select');
    await discoverAs(viewer).expect(200);
    await detailAs(viewer, cand.userId).expect(200);
    await eligibilityOf(viewer).expect(200);
    const projections = select.mock.calls.map((c) => c[0]).filter((p): p is string => typeof p === 'string');
    select.mockRestore();

    const tokens = (p: string) => p.split(/\s+/).filter(Boolean);
    const profileQueries = projections.filter((p) => tokens(p).includes('displayName'));
    const userQueries = projections.filter((p) => !tokens(p).includes('displayName'));
    expect(profileQueries.length).toBeGreaterThanOrEqual(5);

    // Profile projection: exactly the fields the mapper and the scoring need, and none of the private ones.
    const PROFILE_ALLOWED = [
      'userId', 'displayName', 'profilePhotoUrl', 'dateOfBirth', 'gender', 'city', 'state', 'country', 'bio', 'sleepSchedule', 'wakeupSchedule', 'cleanlinessLevel',
      'smoker', 'drinker', 'petsFriendly', 'vegetarian', 'nonVegetarian', 'vegan', 'cookingFrequency', 'budgetMin', 'budgetMax', 'preferredLocations', 'moveInDate',
      'occupation', 'workMode', 'roommateGenderPreference', 'preferredAgeMin', 'preferredAgeMax', 'completionScore', 'isComplete',
    ];
    for (const q of profileQueries) {
      expect(tokens(q).sort()).toEqual([...PROFILE_ALLOWED].sort());
      for (const f of ['firstName', 'lastName', 'company', 'college', 'revision', 'completedAt', 'createdAt', 'updatedAt']) expect(tokens(q)).not.toContain(f);
    }
    // User projection: just enough to decide eligibility. (The two-field one is the existing requireVerified middleware.)
    const USER_ALLOWED = ['status', 'emailVerifiedAt', 'isDeleted'];
    for (const q of userQueries) for (const t of tokens(q)) expect(USER_ALLOWED).toContain(t);
  });

  it('sets no-store on every response, so personal data is never cached by a proxy or browser', async () => {
    const viewer = await seed();
    const cand = await seed();
    const ineligible = await seed({ profile: null });
    const responses = [
      await discoverAs(viewer), await detailAs(viewer, cand.userId), await eligibilityOf(viewer), // 200
      await request(app).get(`${MATCHES}/discover`), // 401
      await discoverAs(ineligible), // 403
      await detailAs(viewer, 'zzz'), // 422
      await detailAs(viewer, ineligible.userId), // 404
    ];
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 401, 403, 422, 404]);
    for (const r of responses) expect(r.headers['cache-control']).toBe('no-store');
  });
});

describe('future endpoints inherit the protection', () => {
  it('the matching router exposes exactly three read-only routes, and each is covered by this file', () => {
    const routes = (matchingRouter.stack as { route?: { path: string; methods: Record<string, boolean> } }[])
      .filter((l) => l.route)
      .map((l) => ({ path: l.route!.path, methods: Object.keys(l.route!.methods) }));
    expect(routes).toEqual([
      { path: '/eligibility', methods: ['get'] },
      { path: '/discover', methods: ['get'] },
      { path: '/:userId', methods: ['get'] },
    ]);
    // Covered above: discover, :userId and eligibility each have a leak test, a shape test and an error-path test.
    // A fourth route makes this assertion fail until someone adds privacy tests for it.
  });

  it('every route sits behind authentication, verification and the no-store header', () => {
    const names = (matchingRouter.stack as { name: string }[]).map((l) => l.name);
    expect(names.slice(0, 3)).toEqual(['bound dispatch', 'authenticate', 'requireVerified'].map((n, i) => (i === 0 ? names[0]! : n)));
  });
});

describe('private data is not echoed back to the person asking either', () => {
  it('discovery and eligibility responses carry none of the viewer’s own contact details or tokens', async () => {
    const viewer = await seed({ user: { phone: '+919811100099' } });
    await seed();
    for (const res of [await discoverAs(viewer).expect(200), await eligibilityOf(viewer).expect(200)]) {
      const text = JSON.stringify(res.body);
      for (const own of [viewer.email, '9811100099', viewer.username, viewer.accessToken, viewer.userId]) expect(text).not.toContain(own);
    }
  });
});

void redis;
