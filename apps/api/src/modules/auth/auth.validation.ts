import { z } from 'zod';
import { Role, USERNAME_REGEX } from '@/modules/users/user.model';
import { RESERVED_USERNAMES } from './auth.constants';

const email = z.string().trim().toLowerCase().email('Enter a valid email').max(254);

const username = z
  .string()
  .trim()
  .toLowerCase()
  .regex(USERNAME_REGEX, 'Username must be 3-20 characters: letters, numbers, underscore')
  .refine((u) => !(RESERVED_USERNAMES as readonly string[]).includes(u), 'This username is not available');

/** Accepts "+919876543210", "98765 43210" (assumed India), "+1 415-555-0100". Output is E.164. */
export function normalizePhone(raw: string): string {
  const cleaned = raw.replace(/[\s()-]/g, '');
  if (/^[6-9]\d{9}$/.test(cleaned)) return `+91${cleaned}`;
  if (/^91[6-9]\d{9}$/.test(cleaned)) return `+${cleaned}`;
  return cleaned;
}

const phone = z
  .string()
  .trim()
  .transform(normalizePhone)
  .refine((p) => /^\+[1-9]\d{7,14}$/.test(p), 'Enter a valid phone number');

const password = z
  .string()
  .min(8, 'At least 8 characters')
  .max(128, 'At most 128 characters')
  .regex(/[a-z]/, 'Include a lowercase letter')
  .regex(/[A-Z]/, 'Include an uppercase letter')
  .regex(/\d/, 'Include a number');

const otp = z.string().trim().regex(/^\d{6}$/, 'Code must be 6 digits');

const passwordsMatch = <T extends { confirmPassword: string }>(pwField: keyof T) =>
  (v: T) => v[pwField] === v.confirmPassword;

export const signupSchema = z
  .object({
    fullName: z.string().trim().min(2, 'Enter your full name').max(80),
    username,
    email,
    phone,
    password,
    confirmPassword: z.string(),
    role: z.enum([Role.SEEKER, Role.OWNER]).default(Role.SEEKER), // ADMIN can never self-register
  })
  .refine(passwordsMatch<{ password: string; confirmPassword: string }>('password'), {
    path: ['confirmPassword'],
    message: 'Passwords do not match',
  });

export const verifyEmailSchema = z.object({ email, code: otp });
export const resendEmailOtpSchema = z.object({ email });

export const loginSchema = z.object({
  identifier: z.string().trim().toLowerCase().min(3).max(254), // email or username
  password: z.string().min(1).max(128),
  rememberMe: z.boolean().default(false),
});

export const sendPhoneOtpSchema = z.object({ phone: phone.optional() });
export const verifyPhoneOtpSchema = z.object({ code: otp });

export const logoutAllSchema = z.object({ keepCurrent: z.boolean().default(false) });

export const forgotPasswordSchema = z.object({ email });

export const resetPasswordSchema = z
  .object({ email, code: otp, newPassword: password, confirmPassword: z.string() })
  .refine(passwordsMatch<{ newPassword: string; confirmPassword: string }>('newPassword'), {
    path: ['confirmPassword'],
    message: 'Passwords do not match',
  });

export const changePasswordSchema = z
  .object({ currentPassword: z.string().min(1).max(128), newPassword: password, confirmPassword: z.string() })
  .refine(passwordsMatch<{ newPassword: string; confirmPassword: string }>('newPassword'), {
    path: ['confirmPassword'],
    message: 'Passwords do not match',
  });

export const sessionIdParamSchema = z.object({ id: z.string().regex(/^[a-f0-9]{24}$/, 'Invalid session id') });

export type SignupInput = z.infer<typeof signupSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
