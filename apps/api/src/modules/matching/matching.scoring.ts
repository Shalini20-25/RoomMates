import { CATEGORY_WEIGHTS, FACTOR_WEIGHTS, MOVE_IN_ZERO_AT_DAYS, BUDGET_NO_OVERLAP_BASE, BUDGET_NO_OVERLAP_SLOPE, BUDGET_OVERLAP_BASE, RATING_TIERS, type CategoryKey } from './matching.constants';
import { calculateAge, DAY_MS } from '@/modules/profile/profile.utils';
import type { IProfile } from '@/modules/profile/profile.model';

/**
 * The scoring input. It carries `age`, never a date of birth, so the scoring code (and anything
 * built from it, such as explanations) cannot leak a DOB even by mistake.
 */
export type ScoringProfile = Pick<
  IProfile,
  | 'gender' | 'city' | 'sleepSchedule' | 'wakeupSchedule' | 'cleanlinessLevel' | 'smoker' | 'drinker' | 'petsFriendly'
  | 'vegetarian' | 'nonVegetarian' | 'vegan' | 'cookingFrequency' | 'budgetMin' | 'budgetMax' | 'moveInDate' | 'occupation'
  | 'workMode' | 'roommateGenderPreference' | 'preferredAgeMin' | 'preferredAgeMax'
> & { age: number; preferredLocations?: string[] };

export function toScoringProfile(p: IProfile, now: Date = new Date()): ScoringProfile {
  return {
    age: calculateAge(p.dateOfBirth, now),
    gender: p.gender, city: p.city,
    sleepSchedule: p.sleepSchedule, wakeupSchedule: p.wakeupSchedule, cleanlinessLevel: p.cleanlinessLevel,
    smoker: p.smoker, drinker: p.drinker, petsFriendly: p.petsFriendly,
    vegetarian: p.vegetarian, nonVegetarian: p.nonVegetarian, vegan: p.vegan, cookingFrequency: p.cookingFrequency,
    budgetMin: p.budgetMin, budgetMax: p.budgetMax, preferredLocations: p.preferredLocations, moveInDate: p.moveInDate,
    occupation: p.occupation, workMode: p.workMode,
    roommateGenderPreference: p.roommateGenderPreference, preferredAgeMin: p.preferredAgeMin, preferredAgeMax: p.preferredAgeMax,
  };
}

/* ------------------------------------------------------------------ factor types */

export type FactorKey =
  | 'sleepSchedule' | 'wakeupSchedule' | 'cleanliness' | 'smoking' | 'drinking' | 'pets' | 'diet' | 'cooking'
  | 'budget' | 'city' | 'localities' | 'moveIn'
  | 'genderPreference' | 'agePreference'
  | 'occupation' | 'workMode';

interface FactorOutcome {
  score: number; // 0-100, unrounded
  summary: string;
}

interface FactorDef {
  key: FactorKey;
  category: CategoryKey;
  weight: number;
  /** Returns null when either person has not given the data, so the factor is skipped rather than guessed. */
  compute(a: ScoringProfile, b: ScoringProfile): FactorOutcome | null;
}

export interface FactorResult {
  key: FactorKey;
  category: CategoryKey;
  /** Share of the category, in percent. */
  weight: number;
  available: boolean;
  score: number | null; // rounded 0-100
  summary: string | null;
}

export interface CategoryResult {
  weight: number;
  /** null when nothing in the category could be evaluated. */
  score: number | null;
  /** Share (0-100) of the category's factor weight that had data on both sides. */
  coverage: number;
}

export type Dealbreaker = 'gender_preference' | 'age_preference';

export interface MatchScore {
  /** 0-100, whole number. 0 whenever a hard preference is violated. */
  overall: number;
  rating: 'excellent' | 'good' | 'fair' | 'low';
  /** 0-100: how much of the total scoring weight was backed by real data on both sides. */
  confidence: number;
  categories: Record<CategoryKey, CategoryResult>;
  factors: FactorResult[];
  dealbreakers: Dealbreaker[];
  strengths: string[];
  concerns: string[];
}

/* ------------------------------------------------------------------ small helpers */

const present = <T>(v: T | null | undefined): v is T => v !== null && v !== undefined;
const norm = (s: string): string => s.trim().toLowerCase();
const rank = <T extends string>(order: readonly T[], v: T): number => order.indexOf(v);
const clamp = (n: number): number => Math.max(0, Math.min(100, n));
const dist = (a: number, b: number): number => Math.abs(a - b);

const byDistance = (table: readonly number[], d: number): number => table[Math.min(d, table.length - 1)] ?? 0;

/* ------------------------------------------------------------------ lifestyle */

const SLEEP = ['early_bird', 'regular', 'night_owl'] as const;
const WAKE = ['early', 'morning', 'late_morning', 'late'] as const;
const CLEAN = ['relaxed', 'moderate', 'tidy', 'spotless'] as const;
const COOK = ['never', 'rarely', 'sometimes', 'often', 'daily'] as const;

const sleepFactor: FactorDef['compute'] = (a, b) => {
  if (!a.sleepSchedule || !b.sleepSchedule) return null;
  const [x, y] = [a.sleepSchedule as string, b.sleepSchedule as string];
  if (x === 'irregular' && y === 'irregular') return { score: 60, summary: 'Both have irregular sleep schedules' };
  if (x === 'irregular' || y === 'irregular') return { score: 40, summary: 'One has an irregular sleep schedule' };
  const d = dist(rank(SLEEP, x as (typeof SLEEP)[number]), rank(SLEEP, y as (typeof SLEEP)[number]));
  if (d === 0) return { score: 100, summary: 'Similar sleep schedules' };
  if (d === 1) return { score: 60, summary: 'Slightly different sleep schedules' };
  return { score: 15, summary: 'Very different sleep schedules' };
};

const wakeFactor: FactorDef['compute'] = (a, b) => {
  if (!a.wakeupSchedule || !b.wakeupSchedule) return null;
  const [x, y] = [a.wakeupSchedule as string, b.wakeupSchedule as string];
  if (x === 'irregular' && y === 'irregular') return { score: 60, summary: 'Both have irregular wake-up times' };
  if (x === 'irregular' || y === 'irregular') return { score: 40, summary: 'One has irregular wake-up times' };
  const d = dist(rank(WAKE, x as (typeof WAKE)[number]), rank(WAKE, y as (typeof WAKE)[number]));
  const score = byDistance([100, 70, 40, 10], d);
  return { score, summary: d === 0 ? 'Similar wake-up times' : d === 1 ? 'Slightly different wake-up times' : 'Very different wake-up times' };
};

const cleanFactor: FactorDef['compute'] = (a, b) => {
  if (!a.cleanlinessLevel || !b.cleanlinessLevel) return null;
  const d = dist(rank(CLEAN, a.cleanlinessLevel), rank(CLEAN, b.cleanlinessLevel));
  const score = byDistance([100, 65, 30, 0], d);
  return { score, summary: d === 0 ? 'Same cleanliness standards' : d === 1 ? 'Slightly different cleanliness standards' : 'Very different cleanliness standards' };
};

const boolFactor = (field: 'smoker' | 'drinker' | 'petsFriendly', bothYes: string, bothNo: string, differ: string, differScore: number): FactorDef['compute'] =>
  (a, b) => {
    const [x, y] = [a[field], b[field]];
    if (typeof x !== 'boolean' || typeof y !== 'boolean') return null;
    if (x === y) return { score: 100, summary: x ? bothYes : bothNo };
    return { score: differScore, summary: differ };
  };

type Diet = 'vegan' | 'vegetarian' | 'non_veg';
function dietOf(p: ScoringProfile): Diet | null {
  if (p.nonVegetarian === true) return 'non_veg';
  if (p.vegan === true) return 'vegan';
  if (p.vegetarian === true) return 'vegetarian';
  if (p.vegetarian === false) return 'non_veg';
  return null;
}

const dietFactor: FactorDef['compute'] = (a, b) => {
  const [x, y] = [dietOf(a), dietOf(b)];
  if (!x || !y) return null;
  if (x === y) return { score: 100, summary: 'Same food preferences' };
  const pair = [x, y].sort().join('+');
  if (pair === 'vegan+vegetarian') return { score: 80, summary: 'Food preferences are close (vegan and vegetarian)' };
  if (pair === 'non_veg+vegetarian') return { score: 50, summary: 'Different food preferences (vegetarian and non-vegetarian)' };
  return { score: 30, summary: 'Different food preferences (vegan and non-vegetarian)' };
};

const cookFactor: FactorDef['compute'] = (a, b) => {
  if (!a.cookingFrequency || !b.cookingFrequency) return null;
  const d = dist(rank(COOK, a.cookingFrequency), rank(COOK, b.cookingFrequency));
  const score = byDistance([100, 80, 55, 30, 10], d);
  return { score, summary: d === 0 ? 'Cook about equally often' : d === 1 ? 'Similar cooking habits' : 'Quite different cooking habits' };
};

/* ------------------------------------------------------------------ housing */

const hasRange = (p: ScoringProfile): p is ScoringProfile & { budgetMin: number; budgetMax: number } => present(p.budgetMin) && present(p.budgetMax);

const budgetFactor: FactorDef['compute'] = (a, b) => {
  if (!hasRange(a) || !hasRange(b)) return null;
  const lo = Math.max(a.budgetMin, b.budgetMin);
  const hi = Math.min(a.budgetMax, b.budgetMax);

  if (lo <= hi) {
    const narrower = Math.min(a.budgetMax - a.budgetMin, b.budgetMax - b.budgetMin);
    // A zero-width range is a single price that sits inside the other range: a full overlap.
    const ratio = narrower === 0 ? 1 : (hi - lo) / narrower;
    const score = BUDGET_OVERLAP_BASE + (100 - BUDGET_OVERLAP_BASE) * ratio;
    return { score, summary: `Budgets overlap (${Math.round(ratio * 100)}% of the narrower range is shared)` };
  }

  const gap = lo - hi;
  const gapRatio = gap / Math.max(a.budgetMax, b.budgetMax, 1);
  const score = Math.max(0, BUDGET_NO_OVERLAP_BASE - BUDGET_NO_OVERLAP_SLOPE * gapRatio);
  return { score, summary: `Budgets do not overlap (about ${Math.round(gapRatio * 100)}% apart)` };
};

const cityFactor: FactorDef['compute'] = (a, b) => {
  if (!a.city || !b.city) return null;
  return norm(a.city) === norm(b.city)
    ? { score: 100, summary: 'Looking in the same city' }
    : { score: 0, summary: 'Looking in different cities' };
};

const localitiesFactor: FactorDef['compute'] = (a, b) => {
  const [x, y] = [a.preferredLocations ?? [], b.preferredLocations ?? []];
  if (x.length === 0 || y.length === 0) return null;
  const sx = new Set(x.map(norm));
  const sy = new Set(y.map(norm));
  const shared = [...sx].filter((l) => sy.has(l)).length;
  const ratio = shared / Math.min(sx.size, sy.size);
  return {
    score: ratio * 100,
    summary: shared === 0 ? 'No preferred localities in common' : `${shared} preferred ${shared === 1 ? 'locality' : 'localities'} in common`,
  };
};

const moveInFactor: FactorDef['compute'] = (a, b) => {
  if (!a.moveInDate || !b.moveInDate) return null;
  const days = Math.abs(a.moveInDate.getTime() - b.moveInDate.getTime()) / DAY_MS;
  const score = Math.max(0, 100 - (days / MOVE_IN_ZERO_AT_DAYS) * 100);
  const d = Math.round(days);
  return { score, summary: d === 0 ? 'Same move-in date' : d <= 14 ? `Move-in dates are ${d} days apart` : `Move-in dates are about ${Math.round(d / 7)} weeks apart` };
};

/* ------------------------------------------------------------------ preferences */

const genderAccepts = (pref: ScoringProfile['roommateGenderPreference'], gender: ScoringProfile['gender']): boolean =>
  !pref || pref === 'any' || (pref as string) === (gender as string | undefined);

const ageAccepts = (min: number | undefined, max: number | undefined, age: number): boolean =>
  (!present(min) || age >= min) && (!present(max) || age <= max);

/** Both directions must be satisfied. Wording is symmetric so it never reveals WHOSE preference failed. */
export const genderPreferencesMet = (a: ScoringProfile, b: ScoringProfile): boolean =>
  genderAccepts(a.roommateGenderPreference, b.gender) && genderAccepts(b.roommateGenderPreference, a.gender);

export const agePreferencesMet = (a: ScoringProfile, b: ScoringProfile): boolean =>
  ageAccepts(a.preferredAgeMin, a.preferredAgeMax, b.age) && ageAccepts(b.preferredAgeMin, b.preferredAgeMax, a.age);

// An unstated preference is "no restriction", so these factors always have data.
const genderPrefFactor: FactorDef['compute'] = (a, b) =>
  genderPreferencesMet(a, b) ? { score: 100, summary: 'Gender preferences are compatible' } : { score: 0, summary: 'Gender preferences are not compatible' };

const agePrefFactor: FactorDef['compute'] = (a, b) =>
  agePreferencesMet(a, b) ? { score: 100, summary: 'Age preferences are compatible' } : { score: 0, summary: 'Age preferences are not compatible' };

/* ------------------------------------------------------------------ professional */

const STUDENT_LIKE = new Set(['student', 'intern', 'graduate']);

const occupationFactor: FactorDef['compute'] = (a, b) => {
  if (!a.occupation || !b.occupation) return null;
  const [x, y] = [a.occupation as string, b.occupation as string];
  if (x === y) return { score: 100, summary: 'Same occupation type' };
  if (x === 'other' || y === 'other') return { score: 50, summary: 'Different occupation types' };
  if (STUDENT_LIKE.has(x) && STUDENT_LIKE.has(y)) return { score: 70, summary: 'Similar stage of life (student, intern or graduate)' };
  const pro = x === 'professional' ? y : x;
  if (pro === 'student') return { score: 35, summary: 'Different stages of life (student and working professional)' };
  return { score: 55, summary: 'Different occupation types, similar stage of life' };
};

const workModeFactor: FactorDef['compute'] = (a, b) => {
  if (!a.workMode || !b.workMode) return null;
  if (a.workMode === b.workMode) return { score: 100, summary: 'Same work arrangement' };
  const pair = [a.workMode, b.workMode].sort().join('+');
  if (pair === 'onsite+remote') return { score: 35, summary: 'One works from home while the other commutes' };
  return { score: 70, summary: 'Compatible work arrangements (hybrid)' };
};

/* ------------------------------------------------------------------ registry */

const F = FACTOR_WEIGHTS;
const FACTORS: readonly FactorDef[] = [
  { key: 'sleepSchedule', category: 'lifestyle', weight: F.lifestyle.sleepSchedule, compute: sleepFactor },
  { key: 'wakeupSchedule', category: 'lifestyle', weight: F.lifestyle.wakeupSchedule, compute: wakeFactor },
  { key: 'cleanliness', category: 'lifestyle', weight: F.lifestyle.cleanliness, compute: cleanFactor },
  { key: 'smoking', category: 'lifestyle', weight: F.lifestyle.smoking, compute: boolFactor('smoker', 'Both smoke', 'Both are non-smokers', 'One smokes and the other does not', 0) },
  { key: 'drinking', category: 'lifestyle', weight: F.lifestyle.drinking, compute: boolFactor('drinker', 'Both drink', 'Neither drinks', 'One drinks and the other does not', 30) },
  { key: 'pets', category: 'lifestyle', weight: F.lifestyle.pets, compute: boolFactor('petsFriendly', 'Both are fine with pets', 'Neither wants pets', 'Different views on pets', 40) },
  { key: 'diet', category: 'lifestyle', weight: F.lifestyle.diet, compute: dietFactor },
  { key: 'cooking', category: 'lifestyle', weight: F.lifestyle.cooking, compute: cookFactor },

  { key: 'budget', category: 'housing', weight: F.housing.budget, compute: budgetFactor },
  { key: 'city', category: 'housing', weight: F.housing.city, compute: cityFactor },
  { key: 'localities', category: 'housing', weight: F.housing.localities, compute: localitiesFactor },
  { key: 'moveIn', category: 'housing', weight: F.housing.moveIn, compute: moveInFactor },

  { key: 'genderPreference', category: 'preferences', weight: F.preferences.genderPreference, compute: genderPrefFactor },
  { key: 'agePreference', category: 'preferences', weight: F.preferences.agePreference, compute: agePrefFactor },

  { key: 'occupation', category: 'professional', weight: F.professional.occupation, compute: occupationFactor },
  { key: 'workMode', category: 'professional', weight: F.professional.workMode, compute: workModeFactor },
];

export const FACTOR_KEYS: readonly FactorKey[] = FACTORS.map((f) => f.key);
const CATEGORIES = Object.keys(CATEGORY_WEIGHTS) as CategoryKey[];

const tier = (overall: number): MatchScore['rating'] =>
  overall >= RATING_TIERS.excellent ? 'excellent' : overall >= RATING_TIERS.good ? 'good' : overall >= RATING_TIERS.fair ? 'fair' : 'low';

/* ------------------------------------------------------------------ the score */

/**
 * Pairwise compatibility, 0-100. Pure and SYMMETRIC: scorePair(a, b) equals scorePair(b, a).
 *
 *  1. Every factor is scored 0-100, or skipped when either person left it blank.
 *  2. A category's score is the weighted average of its available factors (weights renormalised).
 *  3. The overall score is the weighted average of the categories that could be evaluated
 *     (lifestyle 40 / housing 30 / preferences 20 / professional 10), rounded to a whole number.
 *  4. A violated hard preference (gender or age, in either direction) is a dealbreaker: overall = 0.
 *  `confidence` says how much of the total weight was backed by actual data.
 */
export function scorePair(a: ScoringProfile, b: ScoringProfile): MatchScore {
  const factors: FactorResult[] = [];
  const raw = new Map<FactorKey, number>();

  for (const def of FACTORS) {
    const out = def.compute(a, b);
    if (out) raw.set(def.key, clamp(out.score));
    factors.push({
      key: def.key, category: def.category, weight: def.weight, available: !!out,
      score: out ? Math.round(clamp(out.score)) : null,
      summary: out ? out.summary : null,
    });
  }

  const categories = {} as Record<CategoryKey, CategoryResult>;
  const rawCategory = new Map<CategoryKey, number>();
  let weightedSum = 0;
  let presentWeight = 0;
  let coveredWeight = 0;

  for (const c of CATEGORIES) {
    const inCat = FACTORS.filter((f) => f.category === c);
    const totalW = inCat.reduce((n, f) => n + f.weight, 0);
    const avail = inCat.filter((f) => raw.has(f.key));
    const availW = avail.reduce((n, f) => n + f.weight, 0);
    const score = availW > 0 ? avail.reduce((n, f) => n + f.weight * (raw.get(f.key) as number), 0) / availW : null;
    const coverage = (availW / totalW) * 100;

    categories[c] = { weight: CATEGORY_WEIGHTS[c], score: score === null ? null : Math.round(score), coverage: Math.round(coverage) };
    if (score !== null) {
      rawCategory.set(c, score);
      weightedSum += CATEGORY_WEIGHTS[c] * score;
      presentWeight += CATEGORY_WEIGHTS[c];
    }
    coveredWeight += CATEGORY_WEIGHTS[c] * (coverage / 100);
  }

  const dealbreakers: Dealbreaker[] = [];
  if (raw.get('genderPreference') === 0) dealbreakers.push('gender_preference');
  if (raw.get('agePreference') === 0) dealbreakers.push('age_preference');

  const overall = dealbreakers.length > 0 || presentWeight === 0 ? 0 : Math.round(weightedSum / presentWeight);
  const confidence = Math.round(coveredWeight / CATEGORIES.reduce((n, c) => n + CATEGORY_WEIGHTS[c], 0) * 100);

  // Highlights: the factors that matter most (category weight x factor weight) and are clearly good or clearly bad.
  const importance = (f: FactorResult) => CATEGORY_WEIGHTS[f.category] * f.weight;
  const evaluated = factors.filter((f): f is FactorResult & { score: number; summary: string } => f.available && f.score !== null && f.summary !== null);
  const strengths = evaluated.filter((f) => f.score >= 80).sort((x, y) => importance(y) - importance(x)).slice(0, 5).map((f) => f.summary);
  const concerns = evaluated.filter((f) => f.score <= 40).sort((x, y) => importance(y) - importance(x)).slice(0, 5).map((f) => f.summary);

  return { overall, rating: tier(overall), confidence, categories, factors, dealbreakers, strengths, concerns };
}
