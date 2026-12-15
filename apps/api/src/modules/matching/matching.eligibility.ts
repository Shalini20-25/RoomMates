import { COMPLETION_THRESHOLD } from '@/modules/profile/profile.constants';
import { AccountStatus } from '@/modules/users/user.model';
import type { IProfile } from '@/modules/profile/profile.model';
import { DAY_MS } from '@/modules/profile/profile.utils';
import type { MatchBlocker } from './matching.contract';
import type { ScoringProfile } from './matching.scoring';

export type IneligibilityReason = 'account_inactive' | 'email_unverified' | 'profile_missing' | 'profile_incomplete' | 'onboarding_incomplete';

export interface EligibilityInput {
  /** null/undefined = no such user (never existed, or soft-deleted: deleted users are hidden by the User model). */
  user?: { status: string; emailVerifiedAt?: Date | null; isDeleted?: boolean } | null;
  profile?: Pick<IProfile, 'isComplete' | 'completionScore'> | null;
}

/**
 * The REQUIRED steps of onboarding (Phase 4): account created, email verified, profile started, profile
 * completed. Phone verification is optional there, so it is optional here. This mirrors
 * `getOnboardingStatus().requiredStepsComplete`, and a parity test keeps the two from drifting apart.
 */
export function isOnboardingComplete({ user, profile }: EligibilityInput): boolean {
  return !!user && user.isDeleted !== true && !!user.emailVerifiedAt && !!profile && profile.isComplete === true;
}

/**
 * The single definition of "may take part in matching", used for the person asking AND for every candidate:
 * an active, undeleted account, a verified email, completed onboarding, and a complete profile at or above the
 * completion threshold.
 */
export function evaluateEligibility(input: EligibilityInput): { eligible: boolean; reasons: IneligibilityReason[] } {
  const { user, profile } = input;
  const reasons: IneligibilityReason[] = [];

  if (!user || user.isDeleted === true || user.status !== AccountStatus.ACTIVE) reasons.push('account_inactive');
  if (user && !user.emailVerifiedAt) reasons.push('email_unverified');
  if (!profile) reasons.push('profile_missing');
  else if (!profile.isComplete || profile.completionScore < COMPLETION_THRESHOLD) reasons.push('profile_incomplete');
  if (!isOnboardingComplete(input)) reasons.push('onboarding_incomplete');

  return { eligible: reasons.length === 0, reasons };
}

/**
 * What a person may be told about why THEY cannot match: a short, actionable next step. Never a score, never
 * which individual fields are missing (the Phase 4 endpoints `/profile/completion` and `/onboarding/status`
 * already serve that to the owner). `onboarding_incomplete` adds nothing the other reasons don't already say.
 */
export function toBlockers(reasons: IneligibilityReason[]): MatchBlocker[] {
  const map: Partial<Record<IneligibilityReason, MatchBlocker>> = {
    email_unverified: 'verify_email', profile_missing: 'create_profile', profile_incomplete: 'complete_profile', account_inactive: 'account_unavailable',
  };
  return [...new Set(reasons.map((r) => map[r]).filter((b): b is MatchBlocker => !!b))];
}

/* ------------------------------------------------------------------ database narrowing */

const yearsBefore = (now: Date, years: number): Date => new Date(Date.UTC(now.getUTCFullYear() - years, now.getUTCMonth(), now.getUTCDate()));

/**
 * The profile-side hard filters, pushed into the database so most non-candidates are never loaded.
 * It is deliberately a SUPERSET where dates are involved (one day of slack on each age bound): the
 * database narrows, and `scorePair` + `evaluateEligibility` make the exact decision afterwards.
 */
export function buildCandidateFilter(viewerUserId: unknown, viewer: ScoringProfile, city: string, now: Date = new Date()): Record<string, unknown> {
  const and: Record<string, unknown>[] = [];

  // What the viewer asked for...
  const wantedGender = viewer.roommateGenderPreference;
  if (wantedGender && wantedGender !== 'any') and.push({ gender: wantedGender });
  if (viewer.preferredAgeMin !== undefined && viewer.preferredAgeMin !== null) {
    and.push({ dateOfBirth: { $lte: new Date(yearsBefore(now, viewer.preferredAgeMin).getTime() + DAY_MS) } });
  }
  if (viewer.preferredAgeMax !== undefined && viewer.preferredAgeMax !== null) {
    and.push({ dateOfBirth: { $gt: new Date(yearsBefore(now, viewer.preferredAgeMax + 1).getTime() - DAY_MS) } });
  }

  // ...and what the candidate asked for. Both sides must be satisfied (an unstated preference matches everyone).
  and.push({ roommateGenderPreference: { $in: [null, 'any', ...(viewer.gender ? [viewer.gender] : [])] } });
  and.push({ preferredAgeMin: { $not: { $gt: viewer.age } } });
  and.push({ preferredAgeMax: { $not: { $lt: viewer.age } } });

  return {
    userId: { $ne: viewerUserId },
    isComplete: true,
    completionScore: { $gte: COMPLETION_THRESHOLD },
    city,
    $and: and,
  };
}

/** Case-insensitive equality for the city filter (an index-free collation match; fine at this scale, see README). */
export const CITY_COLLATION = { locale: 'en', strength: 2 } as const;
