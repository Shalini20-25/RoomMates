import request from 'supertest';
import type { Response } from 'supertest';
import { Types } from 'mongoose';
import { computeCompletion } from '@/modules/profile/profile.completion';
import { ProfileModel, type IProfile } from '@/modules/profile/profile.model';
import { issueSession } from '@/modules/auth/token.service';
import { UserModel } from '@/modules/users/user.model';
import { app, bearer, fullProfile, userData } from './helpers';

export const MATCHES = '/api/v1/matches';

export interface Seeded {
  userId: string;
  accessToken: string;
  email: string;
  phone: string;
  username: string;
}

const asDate = (v: unknown): Date | undefined => (typeof v === 'string' ? new Date(`${v}T00:00:00.000Z`) : (v as Date | undefined));

/** A profile document built from the same `fullProfile()` the API tests use (so scores line up), with dates as Dates. */
export function profileDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const body = fullProfile({ moveInDate: '2030-03-01', ...overrides });
  return { ...body, dateOfBirth: asDate(body.dateOfBirth), moveInDate: asDate(body.moveInDate) };
}

export interface SeedOptions {
  /** Overrides for the profile fields. `null` = the user has no profile at all. */
  profile?: Record<string, unknown> | null;
  /** Overrides for the User document (e.g. `{ status: 'suspended' }`, `{ emailVerifiedAt: undefined }`). */
  user?: Record<string, unknown>;
  /** Applied last, straight onto the stored profile (e.g. `{ completionScore: 70 }`, `{ isComplete: false }`). */
  raw?: Record<string, unknown>;
}

/**
 * Writes a user (verified by default) and a complete profile straight to the database, and mints a real session.
 * Direct writes keep these tests fast and let them construct states the API would never allow.
 */
export async function seed(opts: SeedOptions = {}): Promise<Seeded> {
  const d = userData();
  const user = await UserModel.create({
    fullName: `Seeded ${d.username}`, username: d.username, email: d.email, phone: d.phone, emailVerifiedAt: new Date(), ...opts.user,
  });
  const tokens = await issueSession(user, { ip: '127.0.0.1', userAgent: 'jest', deviceId: `seed-${d.username}-00000000` }, false);

  if (opts.profile !== null) {
    const doc = profileDoc(opts.profile ?? {});
    const c = computeCompletion(doc as Partial<IProfile>);
    await ProfileModel.create({
      ...doc, userId: user._id, completionScore: c.score, isComplete: c.isComplete, completedAt: c.isComplete ? new Date() : undefined, ...opts.raw,
    });
  }
  return { userId: user._id.toString(), accessToken: tokens.accessToken, email: d.email, phone: d.phone, username: d.username };
}

/** Many candidates at once (one insert each for users and profiles). Returns their ids in creation order. */
export async function seedMany(count: number, profileFor: (i: number) => Record<string, unknown> = () => ({})): Promise<string[]> {
  const users = await UserModel.insertMany(
    Array.from({ length: count }, () => {
      const d = userData();
      return { fullName: `Bulk ${d.username}`, username: d.username, email: d.email, phone: d.phone, emailVerifiedAt: new Date() };
    }),
  );
  const docs = users.map((u, i) => {
    const doc = profileDoc({ displayName: `Bulk ${i}`, ...profileFor(i) });
    const c = computeCompletion(doc as Partial<IProfile>);
    return { ...doc, userId: u._id, completionScore: (doc.completionScore as number | undefined) ?? c.score, isComplete: c.isComplete, completedAt: new Date() };
  });
  await ProfileModel.insertMany(docs);
  return users.map((u) => u._id.toString());
}

export const discoverAs = (u: Pick<Seeded, 'accessToken'>, query: Record<string, unknown> = {}) =>
  request(app).get(`${MATCHES}/discover`).query(query).set(bearer(u.accessToken));

export const detailAs = (u: Pick<Seeded, 'accessToken'>, userId: string) => request(app).get(`${MATCHES}/${userId}`).set(bearer(u.accessToken));

export const eligibilityOf = (u: Pick<Seeded, 'accessToken'>) => request(app).get(`${MATCHES}/eligibility`).set(bearer(u.accessToken));

interface Item { identity: { userId: string }; matching: { compatibilityScore: number } }
export const idsOf = (res: Response): string[] => (res.body.data.items as Item[]).map((i) => i.identity.userId);
export const scoresOf = (res: Response): number[] => (res.body.data.items as Item[]).map((i) => i.matching.compatibilityScore);

export const newId = (): string => new Types.ObjectId().toString();

/** Adds a profile to an existing (profile-less) seeded user, e.g. to control creation order. */
export async function addProfile(userId: string, overrides: Record<string, unknown> = {}) {
  const doc = profileDoc(overrides);
  const c = computeCompletion(doc as Partial<IProfile>);
  return ProfileModel.create({ ...doc, userId: new Types.ObjectId(userId), completionScore: c.score, isComplete: c.isComplete, completedAt: new Date() });
}
