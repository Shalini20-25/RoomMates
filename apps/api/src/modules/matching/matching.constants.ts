/**
 * Bump when the scoring algorithm changes in a way that alters scores. Stored on every MatchCandidate
 * row, so old scores can be recognised and recomputed instead of being trusted blindly.
 */
export const SCORE_VERSION = 1;

/** How much each category contributes to the overall score. Sums to 100. */
export const CATEGORY_WEIGHTS = {
  lifestyle: 40,
  housing: 30,
  preferences: 20,
  professional: 10,
} as const;

export type CategoryKey = keyof typeof CATEGORY_WEIGHTS;

/** Each factor's share of its OWN category. Every category sums to exactly 100. */
export const FACTOR_WEIGHTS = {
  lifestyle: { sleepSchedule: 20, wakeupSchedule: 10, cleanliness: 20, smoking: 15, drinking: 8, pets: 7, diet: 12, cooking: 8 },
  housing: { budget: 45, city: 20, localities: 20, moveIn: 15 },
  preferences: { genderPreference: 50, agePreference: 50 },
  professional: { occupation: 50, workMode: 50 },
} as const;

/** A move-in date gap of this many days (or more) scores 0; the score falls linearly from 100 at 0 days. */
export const MOVE_IN_ZERO_AT_DAYS = 120;

/** Budget ranges that do not overlap: score = 60 - 240 x (gap / higher maximum), floored at 0. */
export const BUDGET_NO_OVERLAP_BASE = 60;
export const BUDGET_NO_OVERLAP_SLOPE = 240;
/** Budget ranges that overlap score at least this much, plus up to 30 more for how much of the narrower range is shared. */
export const BUDGET_OVERLAP_BASE = 70;

export const RATING_TIERS = { excellent: 85, good: 70, fair: 50 } as const;

export const DISCOVERY = {
  DEFAULT_LIMIT: 20,
  MAX_LIMIT: 50,
  /**
   * Upper bound on candidates scored per request (after the database has applied every hard filter).
   * Keeps one request's work and memory bounded and stops a single user from walking the whole user base.
   */
  POOL_LIMIT: 500,
} as const;

export const MATCH_RATE_LIMITS = {
  discoverPerHour: 120,
  detailPerHour: 200,
} as const;
