import { z } from 'zod';
import { CleanlinessLevel, CookingFrequency, Gender, SleepSchedule, WakeupSchedule, WorkMode } from '@/modules/profile/profile.model';
import { OccupationType } from '@/modules/users/user.model';

/**
 * THE PUBLIC MATCH CONTRACT: the only shape any matching endpoint may send.
 *
 * Every schema here is a `strictObject`, so an unknown key is an ERROR, not something that is silently passed
 * along. Every matching response is parsed through these schemas immediately before it is sent (`respond`),
 * which makes the privacy rule fail CLOSED: if a mapper ever starts producing a field that is not listed below
 * (a database field, a debugging aid, a "just this once" addition), the request fails with a generic 500 and
 * nothing leaves the server.
 *
 * Adding a field to the public contract is therefore a deliberate, reviewable edit to THIS file, and the
 * contract tests (which keep their own independent copy of the approved list) must be updated with it.
 * New matching endpoints inherit the protection by building their output through `toMatchPublicProfile`
 * and sending it through `respond` with a strict response schema.
 */

const userId = z.string().regex(/^[a-f0-9]{24}$/);
const score = z.number().int().min(0).max(100);
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Factors that may be shown. Hard preferences are deliberately absent: they decide who is visible, they are not shown. */
export const PUBLIC_FACTOR_KEYS = [
  'sleepSchedule', 'wakeupSchedule', 'cleanliness', 'smoking', 'drinking', 'pets', 'diet', 'cooking',
  'budget', 'city', 'localities', 'moveIn', 'occupation', 'workMode',
] as const;
export type PublicFactorKey = (typeof PUBLIC_FACTOR_KEYS)[number];

const categoryResult = z.strictObject({ score: score.nullable(), weight: z.number().int().min(0).max(100) });

export const compatibilityBreakdownSchema = z.strictObject({
  rating: z.enum(['excellent', 'good', 'fair', 'low']),
  categories: z.strictObject({ lifestyle: categoryResult, housing: categoryResult, preferences: categoryResult, professional: categoryResult }),
  factors: z.array(
    z.strictObject({
      key: z.enum(PUBLIC_FACTOR_KEYS),
      label: z.string(),
      category: z.enum(['lifestyle', 'housing', 'professional']),
      score,
      weight: z.number().int().min(0).max(100),
    }),
  ),
});

export const matchingExplanationSchema = z.strictObject({
  summary: z.string(),
  strengths: z.array(z.string()),
  concerns: z.array(z.string()),
});

export const matchPublicProfileSchema = z.strictObject({
  identity: z.strictObject({ userId, displayName: z.string(), profilePhotoUrl: z.string().optional() }),
  demographics: z.strictObject({ age: z.number().int().min(18).max(120), gender: z.enum(Gender).optional() }),
  location: z.strictObject({ city: z.string().optional(), state: z.string().optional(), country: z.string().optional() }),
  lifestyle: z.strictObject({
    sleepSchedule: z.enum(SleepSchedule).optional(),
    wakeupSchedule: z.enum(WakeupSchedule).optional(),
    cleanlinessLevel: z.enum(CleanlinessLevel).optional(),
    smoker: z.boolean().optional(),
    drinker: z.boolean().optional(),
    petsFriendly: z.boolean().optional(),
    vegetarian: z.boolean().optional(),
    nonVegetarian: z.boolean().optional(),
    vegan: z.boolean().optional(),
    cookingFrequency: z.enum(CookingFrequency).optional(),
  }),
  housing: z.strictObject({
    budgetMin: z.number().int().optional(),
    budgetMax: z.number().int().optional(),
    preferredLocations: z.array(z.string()),
    moveInDate: date.optional(),
  }),
  professional: z.strictObject({ occupation: z.enum(OccupationType).optional(), workMode: z.enum(WorkMode).optional() }),
  profile: z.strictObject({ bio: z.string().optional() }),
  matching: z.strictObject({
    compatibilityScore: score,
    compatibilityBreakdown: compatibilityBreakdownSchema,
    matchingExplanation: matchingExplanationSchema,
  }),
});
export type MatchPublicProfile = z.infer<typeof matchPublicProfileSchema>;

/* ------------------------------------------------------------------ response envelopes */

export const discoverResponseSchema = z.strictObject({
  items: z.array(matchPublicProfileSchema),
  page: z.number().int(),
  limit: z.number().int(),
  total: z.number().int(),
  truncated: z.boolean(),
  city: z.string(),
});

export const matchDetailResponseSchema = z.strictObject({ match: matchPublicProfileSchema });

export const MATCH_BLOCKERS = ['verify_email', 'create_profile', 'complete_profile', 'account_unavailable'] as const;
export type MatchBlocker = (typeof MATCH_BLOCKERS)[number];
export const eligibilityResponseSchema = z.strictObject({ eligible: z.boolean(), blockers: z.array(z.enum(MATCH_BLOCKERS)) });

/**
 * The last step before anything is sent. Parses the payload through its strict schema and returns ONLY what
 * the schema describes. A violation is logged (field paths and error codes, never values) and refused.
 */
export function respond<T extends z.ZodType>(schema: T, payload: unknown): z.infer<T> {
  const result = schema.safeParse(payload);
  if (!result.success) {
    console.error('[matching] response refused: it violated the public contract:', result.error.issues.map((i) => `${i.code}@${i.path.join('.') || '<root>'}`).join(', '));
    throw new Error('Match response violated the public contract');
  }
  return result.data;
}
