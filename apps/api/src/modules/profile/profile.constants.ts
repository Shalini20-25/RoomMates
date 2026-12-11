export const PROFILE_LIMITS = {
  MIN_AGE: 18,
  MAX_AGE: 100,
  NAME_MAX: 50,
  DISPLAY_NAME_MAX: 60,
  PLACE_MAX: 60,
  LOCATION_MAX: 80,
  BIO_MAX: 500,
  COMPANY_MAX: 100,
  PHOTO_URL_MAX: 500,
  MAX_LOCATIONS: 10,
  BUDGET_MAX: 1_000_000, // INR per month; anything above is a typo or abuse
  /** A move-in date may be slightly in the past (already moved), but not months ago. */
  MOVE_IN_MAX_PAST_DAYS: 30,
  MOVE_IN_MAX_FUTURE_DAYS: 730,
} as const;

/** Score needed (together with every essential item) for onboarding step `profile_completed`. */
export const COMPLETION_THRESHOLD = 80;

export const DEFAULT_COUNTRY = 'India';
