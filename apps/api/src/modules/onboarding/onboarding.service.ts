import { ApiError } from '@/utils/ApiError';
import { ProfileModel } from '@/modules/profile/profile.model';
import { UserModel } from '@/modules/users/user.model';

export type OnboardingStepKey = 'account_created' | 'email_verified' | 'phone_verified' | 'profile_started' | 'profile_completed';

export interface OnboardingStep {
  key: OnboardingStepKey;
  completed: boolean;
  completedAt?: Date;
  /** Required steps gate "onboarding complete". Phone verification is encouraged (higher trust level) but optional. */
  required: boolean;
}

/**
 * Derived on every call from the real state of the User and Profile, never stored, so it cannot drift
 * (e.g. deleting the profile immediately moves the user back to `profile_started`).
 */
export async function getOnboardingStatus(userId: string) {
  const [user, profile] = await Promise.all([
    UserModel.findById(userId).select('createdAt emailVerifiedAt phoneVerifiedAt').lean(),
    ProfileModel.findOne({ userId }).select('createdAt isComplete completedAt completionScore').lean(),
  ]);
  if (!user) throw ApiError.unauthorized('ACCOUNT_NOT_FOUND', 'Account no longer exists');

  const steps: OnboardingStep[] = [
    { key: 'account_created', required: true, completed: true, completedAt: user.createdAt },
    { key: 'email_verified', required: true, completed: !!user.emailVerifiedAt, completedAt: user.emailVerifiedAt },
    { key: 'phone_verified', required: false, completed: !!user.phoneVerifiedAt, completedAt: user.phoneVerifiedAt },
    { key: 'profile_started', required: true, completed: !!profile, completedAt: profile?.createdAt },
    { key: 'profile_completed', required: true, completed: !!profile?.isComplete, completedAt: profile?.isComplete ? profile.completedAt : undefined },
  ];

  const nextStep = (steps.find((s) => s.required && !s.completed) ?? steps.find((s) => !s.completed))?.key ?? null;
  const done = steps.filter((s) => s.completed).length;

  return {
    steps,
    nextStep,
    percentComplete: Math.round((done / steps.length) * 100),
    requiredStepsComplete: steps.filter((s) => s.required).every((s) => s.completed),
    allStepsComplete: done === steps.length,
    profileCompletionScore: profile?.completionScore ?? 0,
  };
}
