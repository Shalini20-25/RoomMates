import { COMPLETION_THRESHOLD } from './profile.constants';
import type { IProfile } from './profile.model';

export type CompletionSection = 'basic' | 'lifestyle' | 'housing' | 'professional' | 'preferences';

type Fields = Partial<IProfile>;

interface Item {
  key: string;
  section: CompletionSection;
  weight: number;
  /** Matching can't work without it, so the profile isn't "complete" until it is present. */
  essential?: boolean;
  done: (p: Fields) => boolean;
}

const has = (v: unknown): boolean => v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');
const answered = (v: unknown): boolean => typeof v === 'boolean';

/**
 * The scoring table. Weights add up to exactly 100, so a fully filled profile scores 100 and every
 * filled item moves the score. Changing a weight here changes scoring everywhere (API, onboarding, DB).
 */
export const COMPLETION_ITEMS: readonly Item[] = [
  // basic (35)
  { key: 'name', section: 'basic', weight: 5, done: (p) => has(p.firstName) && has(p.lastName) && has(p.displayName) },
  { key: 'dateOfBirth', section: 'basic', weight: 5, done: (p) => has(p.dateOfBirth) },
  { key: 'gender', section: 'basic', weight: 5, essential: true, done: (p) => has(p.gender) },
  { key: 'location', section: 'basic', weight: 10, essential: true, done: (p) => has(p.city) && has(p.state) && has(p.country) },
  { key: 'bio', section: 'basic', weight: 5, done: (p) => has(p.bio) },
  { key: 'profilePhoto', section: 'basic', weight: 5, done: (p) => has(p.profilePhotoUrl) },

  // lifestyle (25)
  { key: 'sleepSchedule', section: 'lifestyle', weight: 4, essential: true, done: (p) => has(p.sleepSchedule) },
  { key: 'wakeupSchedule', section: 'lifestyle', weight: 4, done: (p) => has(p.wakeupSchedule) },
  { key: 'cleanlinessLevel', section: 'lifestyle', weight: 4, essential: true, done: (p) => has(p.cleanlinessLevel) },
  { key: 'smoker', section: 'lifestyle', weight: 3, essential: true, done: (p) => answered(p.smoker) },
  { key: 'drinker', section: 'lifestyle', weight: 3, done: (p) => answered(p.drinker) },
  { key: 'petsFriendly', section: 'lifestyle', weight: 3, done: (p) => answered(p.petsFriendly) },
  { key: 'diet', section: 'lifestyle', weight: 2, done: (p) => answered(p.vegetarian) || answered(p.nonVegetarian) || answered(p.vegan) },
  { key: 'cookingFrequency', section: 'lifestyle', weight: 2, done: (p) => has(p.cookingFrequency) },

  // housing (20)
  { key: 'budget', section: 'housing', weight: 8, essential: true, done: (p) => has(p.budgetMin) && has(p.budgetMax) },
  { key: 'preferredLocations', section: 'housing', weight: 6, done: (p) => (p.preferredLocations?.length ?? 0) > 0 },
  { key: 'moveInDate', section: 'housing', weight: 6, done: (p) => has(p.moveInDate) },

  // professional (10)
  { key: 'occupation', section: 'professional', weight: 4, done: (p) => has(p.occupation) },
  { key: 'workMode', section: 'professional', weight: 3, done: (p) => has(p.workMode) },
  { key: 'organisation', section: 'professional', weight: 3, done: (p) => has(p.company) || has(p.college) },

  // preferences (10)
  { key: 'roommateGenderPreference', section: 'preferences', weight: 4, done: (p) => has(p.roommateGenderPreference) },
  { key: 'preferredAgeRange', section: 'preferences', weight: 6, done: (p) => has(p.preferredAgeMin) && has(p.preferredAgeMax) },
];

export interface CompletionResult {
  score: number;
  threshold: number;
  isComplete: boolean;
  sections: Record<CompletionSection, { score: number; max: number; missing: string[] }>;
  missing: string[];
  missingEssentials: string[];
}

export function computeCompletion(profile: Fields | null | undefined): CompletionResult {
  const p: Fields = profile ?? {};
  const sections: CompletionResult['sections'] = {
    basic: { score: 0, max: 0, missing: [] },
    lifestyle: { score: 0, max: 0, missing: [] },
    housing: { score: 0, max: 0, missing: [] },
    professional: { score: 0, max: 0, missing: [] },
    preferences: { score: 0, max: 0, missing: [] },
  };
  const missing: string[] = [];
  const missingEssentials: string[] = [];
  let score = 0;

  for (const item of COMPLETION_ITEMS) {
    const s = sections[item.section];
    s.max += item.weight;
    if (item.done(p)) {
      s.score += item.weight;
      score += item.weight;
    } else {
      s.missing.push(item.key);
      missing.push(item.key);
      if (item.essential) missingEssentials.push(item.key);
    }
  }

  return {
    score,
    threshold: COMPLETION_THRESHOLD,
    isComplete: score >= COMPLETION_THRESHOLD && missingEssentials.length === 0,
    sections,
    missing,
    missingEssentials,
  };
}
