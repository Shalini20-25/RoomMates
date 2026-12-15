import type { IProfile } from '@/modules/profile/profile.model';
import { calculateAge, formatDateOnly } from '@/modules/profile/profile.utils';
import { CATEGORY_WEIGHTS, type CategoryKey } from './matching.constants';
import {
  PUBLIC_FACTOR_KEYS, matchPublicProfileSchema, respond, type MatchPublicProfile, type PublicFactorKey,
} from './matching.contract';
import type { FactorResult, MatchScore } from './matching.scoring';

/**
 * The ONLY fields of a profile that matching reads for output. The same list is used as the database projection,
 * so everything else (names, employer, college, revision, the candidate's own roommate preferences, internal
 * completion fields...) is never even loaded into memory by the matching code path.
 * `roommateGenderPreference`, `preferredAgeMin/Max`, `completionScore` and `isComplete` are loaded ONLY because
 * scoring and eligibility need them; the mapper below never copies them into the output.
 */
export const PROFILE_PROJECTION = [
  'userId', 'displayName', 'profilePhotoUrl', 'dateOfBirth', 'gender', 'city', 'state', 'country', 'bio',
  'sleepSchedule', 'wakeupSchedule', 'cleanlinessLevel', 'smoker', 'drinker', 'petsFriendly', 'vegetarian', 'nonVegetarian', 'vegan', 'cookingFrequency',
  'budgetMin', 'budgetMax', 'preferredLocations', 'moveInDate', 'occupation', 'workMode',
  'roommateGenderPreference', 'preferredAgeMin', 'preferredAgeMax', 'completionScore', 'isComplete',
].join(' ');

const FACTOR_LABELS: Record<PublicFactorKey, string> = {
  sleepSchedule: 'Sleep schedule', wakeupSchedule: 'Wake-up time', cleanliness: 'Cleanliness', smoking: 'Smoking', drinking: 'Drinking',
  pets: 'Pets', diet: 'Food preferences', cooking: 'Cooking', budget: 'Budget', city: 'City', localities: 'Preferred localities',
  moveIn: 'Move-in date', occupation: 'Occupation', workMode: 'Work arrangement',
};

const isPublicFactor = (f: FactorResult): f is FactorResult & { key: PublicFactorKey; category: Exclude<CategoryKey, 'preferences'>; score: number; summary: string } =>
  (PUBLIC_FACTOR_KEYS as readonly string[]).includes(f.key) && f.available && f.score !== null && f.summary !== null;

const importance = (f: FactorResult) => CATEGORY_WEIGHTS[f.category] * f.weight;

/**
 * Compatibility, expressed using ONLY factors computed from fields that are in the public contract.
 * - Hard-preference factors are left out: they decide who can be shown at all, and describing them would
 *   describe attributes the contract does not expose.
 * - Factors that could not be evaluated (a blank field) are left out rather than flagged, and nothing here
 *   reports how complete the other profile is.
 */
export function toPublicCompatibility(score: MatchScore) {
  const factors = score.factors.filter(isPublicFactor);
  const strengths = factors.filter((f) => f.score >= 80).sort((a, b) => importance(b) - importance(a)).slice(0, 5).map((f) => f.summary);
  const concerns = factors.filter((f) => f.score <= 40).sort((a, b) => importance(b) - importance(a)).slice(0, 5).map((f) => f.summary);

  const label = { excellent: 'An excellent match', good: 'A good match', fair: 'A fair match', low: 'A weak match' }[score.rating];
  const parts = [`${label} (${score.overall}/100).`];
  if (strengths.length) parts.push(`Strengths: ${strengths.slice(0, 3).join('; ')}.`);
  if (concerns.length) parts.push(`Things to discuss: ${concerns.slice(0, 3).join('; ')}.`);

  return {
    compatibilityScore: score.overall,
    compatibilityBreakdown: {
      rating: score.rating,
      categories: {
        lifestyle: { score: score.categories.lifestyle.score, weight: CATEGORY_WEIGHTS.lifestyle },
        housing: { score: score.categories.housing.score, weight: CATEGORY_WEIGHTS.housing },
        preferences: { score: score.categories.preferences.score, weight: CATEGORY_WEIGHTS.preferences },
        professional: { score: score.categories.professional.score, weight: CATEGORY_WEIGHTS.professional },
      },
      factors: factors.map((f) => ({ key: f.key, label: FACTOR_LABELS[f.key], category: f.category, score: f.score, weight: f.weight })),
    },
    matchingExplanation: { summary: parts.join(' '), strengths, concerns },
  };
}

export type PublicProfileSource = Pick<
  IProfile,
  | 'userId' | 'displayName' | 'profilePhotoUrl' | 'dateOfBirth' | 'gender' | 'city' | 'state' | 'country' | 'bio'
  | 'sleepSchedule' | 'wakeupSchedule' | 'cleanlinessLevel' | 'smoker' | 'drinker' | 'petsFriendly' | 'vegetarian' | 'nonVegetarian' | 'vegan' | 'cookingFrequency'
  | 'budgetMin' | 'budgetMax' | 'preferredLocations' | 'moveInDate' | 'occupation' | 'workMode'
>;

/**
 * The single, explicit mapping from an internal profile to what other users may see. Every output field is
 * written out by name (nothing is spread or copied wholesale), the age is derived here and the date of birth
 * goes no further, and the result is validated against the strict public contract before it is returned.
 */
export function toMatchPublicProfile(p: PublicProfileSource, score: MatchScore, now: Date = new Date()): MatchPublicProfile {
  return respond(matchPublicProfileSchema, {
    identity: { userId: p.userId.toString(), displayName: p.displayName, profilePhotoUrl: p.profilePhotoUrl },
    demographics: { age: calculateAge(p.dateOfBirth, now), gender: p.gender },
    location: { city: p.city, state: p.state, country: p.country },
    lifestyle: {
      sleepSchedule: p.sleepSchedule, wakeupSchedule: p.wakeupSchedule, cleanlinessLevel: p.cleanlinessLevel,
      smoker: p.smoker, drinker: p.drinker, petsFriendly: p.petsFriendly,
      vegetarian: p.vegetarian, nonVegetarian: p.nonVegetarian, vegan: p.vegan, cookingFrequency: p.cookingFrequency,
    },
    housing: {
      budgetMin: p.budgetMin, budgetMax: p.budgetMax, preferredLocations: p.preferredLocations ?? [],
      moveInDate: p.moveInDate ? formatDateOnly(p.moveInDate) : undefined,
    },
    professional: { occupation: p.occupation, workMode: p.workMode },
    profile: { bio: p.bio },
    matching: toPublicCompatibility(score),
  });
}
