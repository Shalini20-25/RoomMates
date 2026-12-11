import { Schema, model, Types } from 'mongoose';
import { OccupationType } from '@/modules/users/user.model';
import { PROFILE_LIMITS } from './profile.constants';

export enum Gender {
  MALE = 'male',
  FEMALE = 'female',
  NON_BINARY = 'non_binary',
  OTHER = 'other',
}

export enum SleepSchedule {
  EARLY_BIRD = 'early_bird', // asleep before ~10pm
  REGULAR = 'regular', // ~10pm to midnight
  NIGHT_OWL = 'night_owl', // after midnight
  IRREGULAR = 'irregular', // shifts / varies
}

export enum WakeupSchedule {
  EARLY = 'early', // before ~6am
  MORNING = 'morning', // ~6 to 8am
  LATE_MORNING = 'late_morning', // ~8 to 10am
  LATE = 'late', // after ~10am
  IRREGULAR = 'irregular',
}

export enum CleanlinessLevel {
  RELAXED = 'relaxed',
  MODERATE = 'moderate',
  TIDY = 'tidy',
  SPOTLESS = 'spotless',
}

export enum CookingFrequency {
  NEVER = 'never',
  RARELY = 'rarely',
  SOMETIMES = 'sometimes',
  OFTEN = 'often',
  DAILY = 'daily',
}

export enum WorkMode {
  ONSITE = 'onsite',
  HYBRID = 'hybrid',
  REMOTE = 'remote',
}

export enum RoommateGenderPreference {
  MALE = 'male',
  FEMALE = 'female',
  NON_BINARY = 'non_binary',
  ANY = 'any',
}

/**
 * Roommate-discovery data. Deliberately separate from User (authentication identity):
 * one User -> at most one Profile, linked by `userId`. Contains no credentials, email or phone.
 */
export interface IProfile {
  _id: Types.ObjectId;
  userId: Types.ObjectId;

  // Basic
  firstName: string;
  lastName: string;
  displayName: string;
  dateOfBirth: Date; // sensitive: returned only to the owner; everyone else gets `age`
  gender?: Gender;
  city?: string;
  state?: string;
  country?: string;
  bio?: string;
  profilePhotoUrl?: string;

  // Lifestyle
  sleepSchedule?: SleepSchedule;
  wakeupSchedule?: WakeupSchedule;
  cleanlinessLevel?: CleanlinessLevel;
  smoker?: boolean;
  drinker?: boolean;
  petsFriendly?: boolean;
  vegetarian?: boolean;
  nonVegetarian?: boolean;
  vegan?: boolean;
  cookingFrequency?: CookingFrequency;

  // Housing
  budgetMin?: number;
  budgetMax?: number;
  preferredLocations: string[];
  moveInDate?: Date;

  // Professional (self-described; the *verified* occupation lives on User.occupation)
  occupation?: OccupationType;
  company?: string;
  college?: string;
  workMode?: WorkMode;

  // Preferences
  roommateGenderPreference?: RoommateGenderPreference;
  preferredAgeMin?: number;
  preferredAgeMax?: number;

  // Derived, persisted on every write so discovery can query/sort without recomputing.
  completionScore: number;
  isComplete: boolean;
  completedAt?: Date;

  /** Optimistic-concurrency counter: an update only applies if the revision it read is still current. */
  revision: number;

  createdAt: Date;
  updatedAt: Date;
}

const L = PROFILE_LIMITS;

const profileSchema = new Schema<IProfile>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },

    firstName: { type: String, required: true, trim: true, maxlength: L.NAME_MAX },
    lastName: { type: String, required: true, trim: true, maxlength: L.NAME_MAX },
    displayName: { type: String, required: true, trim: true, maxlength: L.DISPLAY_NAME_MAX },
    dateOfBirth: { type: Date, required: true },
    gender: { type: String, enum: Object.values(Gender) },
    city: { type: String, trim: true, maxlength: L.PLACE_MAX },
    state: { type: String, trim: true, maxlength: L.PLACE_MAX },
    country: { type: String, trim: true, maxlength: L.PLACE_MAX },
    bio: { type: String, maxlength: L.BIO_MAX },
    profilePhotoUrl: { type: String, maxlength: L.PHOTO_URL_MAX },

    sleepSchedule: { type: String, enum: Object.values(SleepSchedule) },
    wakeupSchedule: { type: String, enum: Object.values(WakeupSchedule) },
    cleanlinessLevel: { type: String, enum: Object.values(CleanlinessLevel) },
    smoker: Boolean,
    drinker: Boolean,
    petsFriendly: Boolean,
    vegetarian: Boolean,
    nonVegetarian: Boolean,
    vegan: Boolean,
    cookingFrequency: { type: String, enum: Object.values(CookingFrequency) },

    budgetMin: { type: Number, min: 0, max: L.BUDGET_MAX },
    budgetMax: { type: Number, min: 0, max: L.BUDGET_MAX },
    preferredLocations: {
      type: [{ type: String, trim: true, maxlength: L.LOCATION_MAX }],
      default: [],
      validate: { validator: (v: string[]) => v.length <= L.MAX_LOCATIONS, message: `At most ${L.MAX_LOCATIONS} locations` },
    },
    moveInDate: Date,

    occupation: { type: String, enum: Object.values(OccupationType) },
    company: { type: String, trim: true, maxlength: L.COMPANY_MAX },
    college: { type: String, trim: true, maxlength: L.COMPANY_MAX },
    workMode: { type: String, enum: Object.values(WorkMode) },

    roommateGenderPreference: { type: String, enum: Object.values(RoommateGenderPreference) },
    preferredAgeMin: { type: Number, min: L.MIN_AGE, max: L.MAX_AGE },
    preferredAgeMax: { type: Number, min: L.MIN_AGE, max: L.MAX_AGE },

    completionScore: { type: Number, min: 0, max: 100, default: 0 },
    isComplete: { type: Boolean, default: false },
    completedAt: Date,

    revision: { type: Number, default: 0 },
  },
  { timestamps: true, versionKey: false },
);

// One profile per user, enforced by the database (the service also checks, for a friendly error).
profileSchema.index({ userId: 1 }, { unique: true });
// Shapes the future discovery/matching queries: complete profiles in a city, then budget overlap.
profileSchema.index({ isComplete: 1, city: 1, state: 1 });
profileSchema.index({ budgetMin: 1, budgetMax: 1 });

export const ProfileModel = model<IProfile>('Profile', profileSchema);
