import { z } from 'zod';
import { env } from '@/config/env';
import { OccupationType } from '@/modules/users/user.model';
import { DEFAULT_COUNTRY, PROFILE_LIMITS as L } from './profile.constants';
import {
  CleanlinessLevel, CookingFrequency, Gender, RoommateGenderPreference, SleepSchedule, WakeupSchedule, WorkMode,
} from './profile.model';
import { DAY_MS, calculateAge, cleanText, looksLikeHtml, parseDateOnly, startOfUtcDay } from './profile.utils';

/* ------------------------------------------------------------------ field builders */

const NAME_RE = /^[\p{L}\p{M}][\p{L}\p{M}\p{Zs}.'’-]*$/u;
const PLACE_RE = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N}\p{Zs}.,'’()&/-]*$/u;

/** Cleans (control/bidi/invisible chars, whitespace), then bounds length and rejects HTML. */
const text = (min: number, max: number, opts: { multiline?: boolean; pattern?: RegExp; patternMsg?: string; label: string }) =>
  z
    .string()
    .transform((s) => cleanText(s, { multiline: opts.multiline }))
    .pipe(
      z
        .string()
        .min(min, `${opts.label} is too short`)
        .max(max, `${opts.label} must be at most ${max} characters`)
        .refine((s) => !looksLikeHtml(s), `${opts.label} cannot contain HTML`)
        .refine((s) => !opts.pattern || opts.pattern.test(s), opts.patternMsg ?? `${opts.label} contains unsupported characters`),
    );

const name = (label: string, max: number) => text(1, max, { label, pattern: NAME_RE, patternMsg: `${label} may only contain letters, spaces, apostrophes, dots and hyphens` });
const place = (label: string) => text(2, L.PLACE_MAX, { label, pattern: PLACE_RE });

const dateOnly = (label: string) =>
  z
    .string()
    .transform((s, ctx) => {
      const d = parseDateOnly(s.trim());
      if (!d) {
        ctx.addIssue({ code: 'custom', message: `${label} must be a real date in YYYY-MM-DD format` });
        return z.NEVER;
      }
      return d;
    });

const dateOfBirth = dateOnly('Date of birth').superRefine((dob, ctx) => {
  const age = calculateAge(dob);
  if (dob.getTime() > Date.now()) ctx.addIssue({ code: 'custom', message: 'Date of birth cannot be in the future' });
  else if (age < L.MIN_AGE) ctx.addIssue({ code: 'custom', message: `You must be at least ${L.MIN_AGE} years old` });
  else if (age > L.MAX_AGE) ctx.addIssue({ code: 'custom', message: 'Enter a valid date of birth' });
});

const moveInDate = dateOnly('Move-in date').superRefine((d, ctx) => {
  const today = startOfUtcDay(new Date()).getTime();
  if (d.getTime() < today - L.MOVE_IN_MAX_PAST_DAYS * DAY_MS) {
    ctx.addIssue({ code: 'custom', message: `Move-in date cannot be more than ${L.MOVE_IN_MAX_PAST_DAYS} days in the past` });
  } else if (d.getTime() > today + L.MOVE_IN_MAX_FUTURE_DAYS * DAY_MS) {
    ctx.addIssue({ code: 'custom', message: 'Move-in date is too far in the future' });
  }
});

/** https only, no credentials, host must be on the allowlist (and not merely a lookalike such as host.evil.com). */
const photoUrl = z
  .string()
  .trim()
  .max(L.PHOTO_URL_MAX, 'Photo link is too long')
  .refine((raw) => {
    try {
      const u = new URL(raw);
      return u.protocol === 'https:' && !u.username && !u.password && env.PROFILE_PHOTO_HOSTS.includes(u.hostname.toLowerCase());
    } catch {
      return false;
    }
  }, 'Upload your photo through RoomMates and use the link it gives you');

const budget = z.number().int('Budget must be a whole number').min(0).max(L.BUDGET_MAX, `Budget cannot exceed ₹${L.BUDGET_MAX.toLocaleString('en-IN')}`);
const agePref = z.number().int().min(L.MIN_AGE).max(L.MAX_AGE);

const locations = z
  .array(text(2, L.LOCATION_MAX, { label: 'Location', pattern: PLACE_RE }))
  .max(L.MAX_LOCATIONS, `Choose at most ${L.MAX_LOCATIONS} locations`)
  .transform((list) => {
    const seen = new Set<string>();
    return list.filter((l) => !seen.has(l.toLowerCase()) && !!seen.add(l.toLowerCase()));
  });

/* --------------------------------------------------------------------- cross-field */

type Cross = {
  budgetMin?: number | null; budgetMax?: number | null;
  preferredAgeMin?: number | null; preferredAgeMax?: number | null;
  vegetarian?: boolean | null; nonVegetarian?: boolean | null; vegan?: boolean | null;
};

/**
 * Rules that involve more than one field. Used by the request schemas (for what the client sent) and by
 * the service (for the merged result of a PATCH), so a partial update can't sneak past a stored value.
 */
export function crossFieldErrors(p: Cross): Record<string, string[]> {
  const errors: Record<string, string[]> = {};
  const add = (field: string, msg: string) => (errors[field] ??= []).push(msg);

  if (p.budgetMin != null && p.budgetMax != null && p.budgetMin > p.budgetMax) {
    add('budgetMax', 'Maximum budget must be at least the minimum budget');
  }
  if (p.preferredAgeMin != null && p.preferredAgeMax != null && p.preferredAgeMin > p.preferredAgeMax) {
    add('preferredAgeMax', 'Maximum age must be at least the minimum age');
  }
  if (p.nonVegetarian === true && (p.vegetarian === true || p.vegan === true)) {
    add('nonVegetarian', 'Cannot be both vegetarian/vegan and non-vegetarian');
  }
  if (p.vegan === true && p.vegetarian === false) {
    add('vegetarian', 'Vegan implies vegetarian');
  }
  return errors;
}

const applyCross = <T extends z.ZodType>(schema: T) =>
  schema.superRefine((value, ctx) => {
    for (const [field, messages] of Object.entries(crossFieldErrors(value as Cross))) {
      for (const message of messages) ctx.addIssue({ code: 'custom', path: [field], message });
    }
  });

/* --------------------------------------------------------------------- schemas */

const requiredShape = {
  firstName: name('First name', L.NAME_MAX),
  lastName: name('Last name', L.NAME_MAX),
  dateOfBirth,
};

const optionalShape = {
  displayName: text(1, L.DISPLAY_NAME_MAX, { label: 'Display name', pattern: NAME_RE, patternMsg: 'Display name may only contain letters, spaces, apostrophes, dots and hyphens' }),
  gender: z.enum(Gender),
  city: place('City'),
  state: place('State'),
  country: place('Country'),
  bio: text(1, L.BIO_MAX, { label: 'Bio', multiline: true }),
  profilePhotoUrl: photoUrl,

  sleepSchedule: z.enum(SleepSchedule),
  wakeupSchedule: z.enum(WakeupSchedule),
  cleanlinessLevel: z.enum(CleanlinessLevel),
  smoker: z.boolean(),
  drinker: z.boolean(),
  petsFriendly: z.boolean(),
  vegetarian: z.boolean(),
  nonVegetarian: z.boolean(),
  vegan: z.boolean(),
  cookingFrequency: z.enum(CookingFrequency),

  budgetMin: budget,
  budgetMax: budget,
  preferredLocations: locations,
  moveInDate,

  occupation: z.enum(OccupationType),
  company: text(1, L.COMPANY_MAX, { label: 'Company' }),
  college: text(1, L.COMPANY_MAX, { label: 'College' }),
  workMode: z.enum(WorkMode),

  roommateGenderPreference: z.enum(RoommateGenderPreference),
  preferredAgeMin: agePref,
  preferredAgeMax: agePref,
};

type OptionalShape = typeof optionalShape;
type Optionalised = { [K in keyof OptionalShape]: z.ZodOptional<OptionalShape[K]> };
type Clearable = { [K in keyof OptionalShape]: z.ZodOptional<z.ZodNullable<OptionalShape[K]>> };

const mapShape = <R>(fn: (s: z.ZodType) => z.ZodType): R =>
  Object.fromEntries(Object.entries(optionalShape).map(([k, s]) => [k, fn(s)])) as R;

/**
 * `.strict()` everywhere: an unknown key is a 422, not silently dropped. That makes mass-assignment attempts
 * (userId, completionScore, isComplete, revision, _id ...) loud, and catches client bugs early.
 */
export const createProfileSchema = applyCross(
  z.strictObject({
    ...requiredShape,
    ...mapShape<Optionalised>((s) => s.optional()),
    // Country defaults for the India-first launch; clients elsewhere send their own.
    country: optionalShape.country.default(DEFAULT_COUNTRY),
  }),
);

export const updateProfileSchema = applyCross(
  z
    .strictObject({
      firstName: requiredShape.firstName.optional(),
      lastName: requiredShape.lastName.optional(),
      dateOfBirth: requiredShape.dateOfBirth.optional(),
      // `null` clears an optional field.
      ...mapShape<Clearable>((s) => s.nullable().optional()),
    })
    .refine((v) => Object.keys(v).length > 0, { message: 'Send at least one field to update' }),
);

export type CreateProfileInput = z.infer<typeof createProfileSchema>;
export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;
