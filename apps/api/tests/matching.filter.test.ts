import { COMPLETION_THRESHOLD } from '@/modules/profile/profile.constants';
import { buildCandidateFilter } from '@/modules/matching/matching.eligibility';
import { agePreferencesMet, genderPreferencesMet, type ScoringProfile } from '@/modules/matching/matching.scoring';
import { calculateAge, DAY_MS } from '@/modules/profile/profile.utils';

const NOW = new Date(Date.UTC(2026, 5, 15));
const VIEWER_ID = '64b64b64b64b64b64b64b64b';
const viewer = (o: Record<string, unknown> = {}) =>
  ({ age: 25, gender: 'female', roommateGenderPreference: 'female', preferredAgeMin: 22, preferredAgeMax: 32, ...o }) as unknown as ScoringProfile;

type Clause = Record<string, unknown>;
const clauses = (f: Record<string, unknown>): Clause[] => f.$and as Clause[];

describe('the database-side narrowing (buildCandidateFilter)', () => {
  it('always requires a complete profile at or above the threshold, the caller’s city, and excludes the caller', () => {
    const f = buildCandidateFilter(VIEWER_ID, viewer(), 'Delhi', NOW);
    expect(f.isComplete).toBe(true);
    expect(f.completionScore).toEqual({ $gte: COMPLETION_THRESHOLD });
    expect(f.city).toBe('Delhi');
    expect(f.userId).toEqual({ $ne: VIEWER_ID });
  });

  it('the viewer’s gender preference becomes a gender condition, except for "any" or none', () => {
    expect(clauses(buildCandidateFilter(VIEWER_ID, viewer(), 'D', NOW))).toContainEqual({ gender: 'female' });
    for (const pref of ['any', undefined]) {
      const c = clauses(buildCandidateFilter(VIEWER_ID, viewer({ roommateGenderPreference: pref }), 'D', NOW));
      expect(c.some((x) => 'gender' in x)).toBe(false);
    }
  });

  it('the candidate’s own gender and age preferences must accept the viewer', () => {
    const c = clauses(buildCandidateFilter(VIEWER_ID, viewer(), 'D', NOW));
    expect(c).toContainEqual({ roommateGenderPreference: { $in: [null, 'any', 'female'] } });
    expect(c).toContainEqual({ preferredAgeMin: { $not: { $gt: 25 } } });
    expect(c).toContainEqual({ preferredAgeMax: { $not: { $lt: 25 } } });
    // a viewer without a stated gender can only satisfy "no preference" / "any"
    expect(clauses(buildCandidateFilter(VIEWER_ID, viewer({ gender: undefined }), 'D', NOW))).toContainEqual({ roommateGenderPreference: { $in: [null, 'any'] } });
  });

  it('the viewer’s age range becomes date-of-birth bounds with exactly one day of slack', () => {
    const c = clauses(buildCandidateFilter(VIEWER_ID, viewer(), 'D', NOW));
    // 22 years before 2026-06-15 is 2004-06-15; "at least 22" allows births up to then (+1 day of slack).
    expect(c).toContainEqual({ dateOfBirth: { $lte: new Date(Date.UTC(2004, 5, 15) + DAY_MS) } });
    // "at most 32" means not yet 33: born after 1993-06-15 (-1 day of slack).
    expect(c).toContainEqual({ dateOfBirth: { $gt: new Date(Date.UTC(1993, 5, 15) - DAY_MS) } });
  });

  it('adds no date bounds when the viewer states no age range', () => {
    const c = clauses(buildCandidateFilter(VIEWER_ID, viewer({ preferredAgeMin: undefined, preferredAgeMax: undefined }), 'D', NOW));
    expect(c.some((x) => 'dateOfBirth' in x)).toBe(false);
  });

  it('one-sided ranges add one bound', () => {
    const lo = clauses(buildCandidateFilter(VIEWER_ID, viewer({ preferredAgeMax: undefined }), 'D', NOW)).filter((x) => 'dateOfBirth' in x);
    const hi = clauses(buildCandidateFilter(VIEWER_ID, viewer({ preferredAgeMin: undefined }), 'D', NOW)).filter((x) => 'dateOfBirth' in x);
    expect(lo).toHaveLength(1);
    expect(hi).toHaveLength(1);
  });

  it('never touches fields that are private or irrelevant to matching', () => {
    expect(JSON.stringify(buildCandidateFilter(VIEWER_ID, viewer(), 'D', NOW))).not.toMatch(/email|phone|passwordHash|company|college|firstName|lastName/);
  });
});

/**
 * The database filter must be a SUPERSET of the exact rules: it may let through someone the code later rejects
 * (the code makes the final call), but it must never drop someone the exact rules would accept.
 * A tiny evaluator for exactly the operators the filter uses lets us check that over thousands of random cases.
 */
describe('the filter never excludes anyone the exact rules would accept (property test)', () => {
  type Doc = { gender?: string; dateOfBirth: Date; roommateGenderPreference?: string; preferredAgeMin?: number; preferredAgeMax?: number };

  function matches(clause: Clause, doc: Doc): boolean {
    return Object.entries(clause).every(([field, cond]) => {
      const v = (doc as Record<string, unknown>)[field];
      if (cond === null || typeof cond !== 'object' || cond instanceof Date) return v === cond;
      const c = cond as Record<string, unknown>;
      if ('$lte' in c) return (v as Date).getTime() <= (c.$lte as Date).getTime();
      if ('$gt' in c) return (v as Date).getTime() > (c.$gt as Date).getTime();
      if ('$in' in c) return (c.$in as unknown[]).some((x) => (x === null ? v === undefined || v === null : x === v));
      if ('$not' in c) {
        const inner = c.$not as Record<string, number>;
        if (v === undefined || v === null) return true;
        if ('$gt' in inner) return !((v as number) > inner.$gt!);
        if ('$lt' in inner) return !((v as number) < inner.$lt!);
      }
      throw new Error(`unsupported condition ${JSON.stringify(cond)}`);
    });
  }

  const rng = (seed: number) => () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);

  it('holds for 4000 random viewer/candidate pairs, with birthdays clustered around the age boundaries', () => {
    const r = rng(777);
    const pick = <T>(l: readonly T[]): T => l[Math.floor(r() * l.length)] as T;
    const opt = <T>(v: T, p = 0.6): T | undefined => (r() < p ? v : undefined);
    let accepted = 0;

    for (let i = 0; i < 4000; i += 1) {
      const now = new Date(Date.UTC(2026, Math.floor(r() * 12), 1 + Math.floor(r() * 28))); // includes leap-adjacent dates elsewhere
      const vAge = 18 + Math.floor(r() * 40);
      const v = {
        age: vAge, gender: pick(['male', 'female', 'non_binary', 'other']),
        roommateGenderPreference: opt(pick(['male', 'female', 'non_binary', 'any'])),
        preferredAgeMin: opt(18 + Math.floor(r() * 15)), preferredAgeMax: opt(30 + Math.floor(r() * 25)),
      } as unknown as ScoringProfile;

      // Birth dates within a few days of the exact boundary for the viewer's wanted ages, plus fully random ones.
      const boundaryAge = r() < 0.5 ? (v.preferredAgeMin ?? 25) : (v.preferredAgeMax ?? 30) + 1;
      const base = new Date(Date.UTC(now.getUTCFullYear() - boundaryAge, now.getUTCMonth(), now.getUTCDate()));
      const dob = r() < 0.7 ? new Date(base.getTime() + (Math.floor(r() * 9) - 4) * DAY_MS) : new Date(now.getTime() - (18 + r() * 45) * 365.25 * DAY_MS);
      const doc: Doc = {
        gender: pick(['male', 'female', 'non_binary', 'other']), dateOfBirth: dob,
        roommateGenderPreference: opt(pick(['male', 'female', 'non_binary', 'any'])),
        preferredAgeMin: opt(18 + Math.floor(r() * 15)), preferredAgeMax: opt(vAge - 3 + Math.floor(r() * 12)),
      };
      const cand = { ...doc, age: calculateAge(dob, now) } as unknown as ScoringProfile;

      const exact = genderPreferencesMet(v, cand) && agePreferencesMet(v, cand);
      if (exact) {
        accepted += 1;
        const filter = buildCandidateFilter(VIEWER_ID, v, 'D', now);
        for (const clause of clauses(filter)) expect(matches(clause, doc)).toBe(true);
      }
    }
    expect(accepted).toBeGreaterThan(300); // the property was exercised, not vacuous
  });
});

/* ------------------------------------------------------------------ the exact in-code decision */
import { Types } from 'mongoose';
import { compareScored, evaluateCandidate, type LeanUser, type Scored } from '@/modules/matching/matching.service';
import { scorePair, toScoringProfile } from '@/modules/matching/matching.scoring';
import type { IProfile } from '@/modules/profile/profile.model';
import { birthDateForAge } from './helpers';
import { profileDoc } from './matchHelpers';

const profile = (o: Record<string, unknown> = {}): IProfile =>
  ({ _id: new Types.ObjectId(), userId: new Types.ObjectId(), ...profileDoc(o), completionScore: 100, isComplete: true, ...(o.__raw as object) }) as unknown as IProfile;
const user = (p: IProfile, o: Partial<LeanUser> = {}): LeanUser =>
  ({ _id: p.userId, status: 'active', emailVerifiedAt: new Date(), ...o }) as unknown as LeanUser;

describe('evaluateCandidate: the exact decision, independent of the database narrowing', () => {
  const me = profile();

  it('accepts a compatible, eligible candidate and returns their score', () => {
    const c = profile();
    const r = evaluateCandidate(me, c, user(c));
    expect(r).not.toBeNull();
    expect(r?.score.overall).toBe(100);
  });

  it('rejects the viewer themselves', () => {
    expect(evaluateCandidate(me, me, user(me))).toBeNull();
    expect(evaluateCandidate(me, { ...me, _id: new Types.ObjectId() } as IProfile, user(me))).toBeNull(); // same user id, different document
  });

  it.each([
    ['no user record', undefined],
    ['a suspended user', { status: 'suspended' }],
    ['a user without a verified email', { emailVerifiedAt: undefined }],
    ['a user flagged deleted', { isDeleted: true }],
  ])('rejects %s', (_label, userOverride) => {
    const c = profile();
    expect(evaluateCandidate(me, c, userOverride === undefined ? undefined : user(c, userOverride as Partial<LeanUser>))).toBeNull();
  });

  it.each([
    ['an incomplete profile', { isComplete: false }],
    ['a profile below the threshold', { completionScore: 79 }],
  ])('rejects %s', (_label, raw) => {
    const c = { ...profile(), ...raw } as IProfile;
    expect(evaluateCandidate(me, c, user(c))).toBeNull();
  });

  it.each([
    ['a gender the viewer does not want', { gender: 'male' }],
    ['a candidate who does not want the viewer’s gender', { roommateGenderPreference: 'male' }],
    ['an age the viewer does not want', { dateOfBirth: birthDateForAge(45) }],
    ['a candidate whose age range excludes the viewer', { preferredAgeMin: 30, preferredAgeMax: 40 }],
  ] as [string, Record<string, unknown>][])('rejects %s', (_label, override) => {
    const dob = override.dateOfBirth as string | undefined;
    const c = { ...profile(), ...(dob ? { dateOfBirth: new Date(`${dob}T00:00:00Z`) } : override) } as IProfile;
    expect(evaluateCandidate(me, c, user(c))).toBeNull();
  });

  it('applies the same score the pure function gives', () => {
    const c = { ...profile(), smoker: true } as IProfile;
    expect(evaluateCandidate(me, c, user(c))?.score.overall).toBe(scorePair(toScoringProfile(me), toScoringProfile(c)).overall);
  });
});

describe('compareScored: the ordering rule', () => {
  const entry = (overall: number, completion: number, id: string): Scored => {
    const p = { userId: new Types.ObjectId(id), completionScore: completion } as unknown as IProfile;
    return { profile: p, user: {} as LeanUser, score: { overall } as Scored['score'] };
  };
  const ids = ['000000000000000000000001', '000000000000000000000002', '000000000000000000000003'];

  it('higher overall score first', () => {
    expect(compareScored(entry(90, 80, ids[0]!), entry(80, 100, ids[1]!))).toBeLessThan(0);
    expect(compareScored(entry(80, 100, ids[0]!), entry(90, 80, ids[1]!))).toBeGreaterThan(0);
  });

  it('then higher completion', () => {
    expect(compareScored(entry(90, 95, ids[2]!), entry(90, 85, ids[0]!))).toBeLessThan(0);
  });

  it('then lower id, for a total and stable order', () => {
    expect(compareScored(entry(90, 90, ids[0]!), entry(90, 90, ids[1]!))).toBeLessThan(0);
    expect(compareScored(entry(90, 90, ids[1]!), entry(90, 90, ids[0]!))).toBeGreaterThan(0);
    expect(compareScored(entry(90, 90, ids[1]!), entry(90, 90, ids[1]!))).toBe(0);
  });

  it('sorts a shuffled list into the documented order', () => {
    const list = [entry(80, 90, ids[2]!), entry(90, 80, ids[1]!), entry(90, 80, ids[0]!), entry(90, 95, ids[2]!), entry(80, 90, ids[0]!)];
    const sorted = [...list].sort(compareScored).map((e) => `${e.score.overall}/${e.profile.completionScore}/${e.profile.userId.toString().slice(-1)}`);
    expect(sorted).toEqual(['90/95/3', '90/80/1', '90/80/2', '80/90/1', '80/90/3']);
  });
});
