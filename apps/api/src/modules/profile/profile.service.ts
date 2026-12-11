import { Types } from 'mongoose';
import { eventBus, type EventMeta } from '@/core/events';
import { ApiError } from '@/utils/ApiError';
import { AuditAction } from '@/modules/audit/audit.constants';
import { recordAudit } from '@/modules/audit/audit.service';
import { computeCompletion } from './profile.completion';
import { ProfileModel, type IProfile } from './profile.model';
import { calculateAge, formatDateOnly } from './profile.utils';
import { crossFieldErrors, type CreateProfileInput, type UpdateProfileInput } from './profile.validation';

/* --------------------------------------------------------------------- view */

/**
 * What the owner sees. `dateOfBirth` is included because this is the owner's own data; any future
 * endpoint that shows a profile to *other* users must expose `age` only.
 */
export function toProfileView(p: IProfile) {
  const completion = computeCompletion(p);
  return {
    id: p._id.toString(),
    firstName: p.firstName,
    lastName: p.lastName,
    displayName: p.displayName,
    dateOfBirth: formatDateOnly(p.dateOfBirth),
    age: calculateAge(p.dateOfBirth),
    gender: p.gender,
    city: p.city,
    state: p.state,
    country: p.country,
    bio: p.bio,
    profilePhotoUrl: p.profilePhotoUrl,

    sleepSchedule: p.sleepSchedule,
    wakeupSchedule: p.wakeupSchedule,
    cleanlinessLevel: p.cleanlinessLevel,
    smoker: p.smoker,
    drinker: p.drinker,
    petsFriendly: p.petsFriendly,
    vegetarian: p.vegetarian,
    nonVegetarian: p.nonVegetarian,
    vegan: p.vegan,
    cookingFrequency: p.cookingFrequency,

    budgetMin: p.budgetMin,
    budgetMax: p.budgetMax,
    preferredLocations: p.preferredLocations,
    moveInDate: p.moveInDate ? formatDateOnly(p.moveInDate) : undefined,

    occupation: p.occupation,
    company: p.company,
    college: p.college,
    workMode: p.workMode,

    roommateGenderPreference: p.roommateGenderPreference,
    preferredAgeMin: p.preferredAgeMin,
    preferredAgeMax: p.preferredAgeMax,

    completion: { score: completion.score, isComplete: completion.isComplete, threshold: completion.threshold },
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

/* ------------------------------------------------------------------ helpers */

const oid = (id: string) => new Types.ObjectId(id);
const isDuplicateKey = (err: unknown) => (err as { code?: number })?.code === 11000;

const validationError = (fields: Record<string, string[]>) => new ApiError(422, 'VALIDATION_ERROR', 'Invalid request data', { fields });

const defaultDisplayName = (first: string, last: string) => `${first} ${last.charAt(0).toUpperCase()}.`;

/** Vegan implies vegetarian: fill it in so stored data never says "vegan but not vegetarian-unknown". */
function normaliseDiet<T extends { vegan?: boolean | null; vegetarian?: boolean | null }>(p: T): T {
  if (p.vegan === true && (p.vegetarian === undefined || p.vegetarian === null)) return { ...p, vegetarian: true };
  return p;
}

const sameValue = (a: unknown, b: unknown): boolean => {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => v === b[i]);
  return a === b;
};

const plain = (p: IProfile): Record<string, unknown> => ({ ...(p as unknown as { toObject?: () => object }).toObject?.() ?? p });

async function loadOwn(userId: string): Promise<IProfile> {
  // The query is keyed only by the authenticated user's id: there is no profile id in any route, so
  // nobody can ask for someone else's profile.
  const profile = await ProfileModel.findOne({ userId: oid(userId) });
  if (!profile) throw ApiError.notFound('PROFILE_NOT_FOUND', 'You have not created a profile yet');
  return profile;
}

/* ------------------------------------------------------------------- create */

export async function createProfile(userId: string, input: CreateProfileInput, meta: EventMeta) {
  if (await ProfileModel.exists({ userId: oid(userId) })) {
    throw ApiError.conflict('PROFILE_EXISTS', 'You already have a profile. Update it instead.');
  }

  const data = normaliseDiet({ ...input, displayName: input.displayName ?? defaultDisplayName(input.firstName, input.lastName) });
  const errors = crossFieldErrors(data);
  if (Object.keys(errors).length) throw validationError(errors);

  const completion = computeCompletion(data as Partial<IProfile>);
  let profile;
  try {
    profile = await ProfileModel.create({
      ...data,
      userId: oid(userId), // always from the session, never from the body
      completionScore: completion.score,
      isComplete: completion.isComplete,
      completedAt: completion.isComplete ? new Date() : undefined,
    });
  } catch (err) {
    if (isDuplicateKey(err)) throw ApiError.conflict('PROFILE_EXISTS', 'You already have a profile. Update it instead.');
    throw err;
  }

  const profileId = profile._id.toString();
  eventBus.emit('profile.created', { userId, profileId, ...meta });
  await recordAudit({ action: AuditAction.PROFILE_CREATED, actorId: userId, targetUserId: userId, meta, metadata: { profileId, completionScore: completion.score } });
  if (completion.isComplete) await announceCompleted(userId, profileId, completion.score, meta);

  return toProfileView(profile);
}

async function announceCompleted(userId: string, profileId: string, score: number, meta: EventMeta) {
  eventBus.emit('profile.completed', { userId, profileId, score, ...meta });
  await recordAudit({ action: AuditAction.PROFILE_COMPLETED, actorId: userId, targetUserId: userId, meta, metadata: { profileId, completionScore: score } });
}

/* --------------------------------------------------------------------- read */

export async function getMyProfile(userId: string) {
  return toProfileView(await loadOwn(userId));
}

/** Works before a profile exists (score 0, everything missing), which is what the onboarding UI needs. */
export async function getCompletion(userId: string) {
  const profile = await ProfileModel.findOne({ userId: oid(userId) }).lean<IProfile>();
  return { hasProfile: !!profile, ...computeCompletion(profile) };
}

/* ------------------------------------------------------------------- update */

export async function updateProfile(userId: string, patch: UpdateProfileInput, meta: EventMeta) {
  const existing = await loadOwn(userId);
  const current = plain(existing);

  const set: Record<string, unknown> = {};
  const unset: Record<string, 1> = {};
  const changedFields: string[] = [];

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) {
      if (current[key] !== undefined) {
        unset[key] = 1;
        changedFields.push(key);
      }
    } else if (!sameValue(current[key], value)) {
      set[key] = value;
      changedFields.push(key);
    }
  }

  // Nothing actually changes: succeed without touching the document, the revision or the audit log.
  if (changedFields.length === 0) return toProfileView(existing);

  // Merge the change onto what is stored, then check the rules that span several fields.
  const merged: Record<string, unknown> = { ...current, ...set };
  for (const key of Object.keys(unset)) delete merged[key];
  const diet = normaliseDiet(merged as { vegan?: boolean | null; vegetarian?: boolean | null });
  if (diet.vegetarian !== merged.vegetarian) {
    set.vegetarian = diet.vegetarian;
    merged.vegetarian = diet.vegetarian;
  }
  const errors = crossFieldErrors(merged);
  if (Object.keys(errors).length) throw validationError(errors);

  const completion = computeCompletion(merged as Partial<IProfile>);
  const becameComplete = completion.isComplete && !existing.completedAt;
  const noLongerComplete = !completion.isComplete && !!existing.completedAt;

  set.completionScore = completion.score;
  set.isComplete = completion.isComplete;
  if (becameComplete) set.completedAt = new Date();
  if (noLongerComplete) unset.completedAt = 1;

  const update: Record<string, unknown> = { $set: set, $inc: { revision: 1 } };
  if (Object.keys(unset).length) update.$unset = unset;

  // Optimistic concurrency: applies only if nobody changed the profile since we read it. Without this,
  // two simultaneous PATCHes could each pass the cross-field checks against stale data and together
  // produce a state (e.g. min budget > max budget) that neither request alone would allow.
  const updated = await ProfileModel.findOneAndUpdate(
    { _id: existing._id, userId: oid(userId), revision: existing.revision },
    update,
    { returnDocument: 'after', runValidators: true },
  );
  if (!updated) throw ApiError.conflict('PROFILE_CONFLICT', 'Your profile was changed by another request. Please retry.');

  const profileId = updated._id.toString();
  eventBus.emit('profile.updated', { userId, profileId, changedFields, ...meta });
  // Field NAMES only: values (date of birth, bio, location) never go to the audit log.
  await recordAudit({
    action: AuditAction.PROFILE_UPDATED,
    actorId: userId,
    targetUserId: userId,
    meta,
    metadata: { profileId, changedFields, completionBefore: existing.completionScore, completionAfter: completion.score },
  });
  if (becameComplete) await announceCompleted(userId, profileId, completion.score, meta);

  return toProfileView(updated);
}

/* ------------------------------------------------------------------- delete */

/**
 * Deletes ONLY the profile document. The User (login, sessions, verification, occupation, OAuth links) is
 * untouched, and the user can create a new profile at any time. It is a hard delete: it is the user's
 * personal data and they asked for it to go. The audit log keeps a record that it happened, not its content.
 */
export async function deleteProfile(userId: string, meta: EventMeta): Promise<void> {
  const deleted = await ProfileModel.findOneAndDelete({ userId: oid(userId) });
  if (!deleted) throw ApiError.notFound('PROFILE_NOT_FOUND', 'You have not created a profile yet');

  const profileId = deleted._id.toString();
  eventBus.emit('profile.deleted', { userId, profileId, ...meta });
  await recordAudit({
    action: AuditAction.PROFILE_DELETED,
    actorId: userId,
    targetUserId: userId,
    meta,
    metadata: { profileId, completionScore: deleted.completionScore, revision: deleted.revision },
  });
}
