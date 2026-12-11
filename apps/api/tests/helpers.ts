import request from 'supertest';
import type { Response } from 'supertest';
import { createApp } from '@/app';
import { AuditLogModel, type IAuditLog } from '@/modules/audit/audit-log.model';
import { flushAudit } from '@/modules/audit/audit.service';
import { issueSession } from '@/modules/auth/token.service';
import { Role, UserModel } from '@/modules/users/user.model';
import { redis } from '@/config/redis';
import { emailProvider } from '@/providers/email/email.provider';
import { smsProvider } from '@/providers/sms/sms.provider';

export const app = createApp();
export const BASE = '/api/v1/auth';

export const mocks = {
  verifyEmail: jest.mocked(emailProvider.sendVerificationOtp),
  resetEmail: jest.mocked(emailProvider.sendPasswordResetOtp),
  newDeviceEmail: jest.mocked(emailProvider.sendNewDeviceAlert),
  sms: jest.mocked(smsProvider.sendOtp),
};

/** A cookie-aware client: one agent == one "browser/device". */
export const newDevice = () => request.agent(app);
export type Device = ReturnType<typeof newDevice>;

let counter = 0;
export function userData(overrides: Record<string, unknown> = {}) {
  counter += 1;
  const n = String(counter).padStart(4, '0');
  return {
    fullName: 'Test User',
    username: `tester_${n}`,
    email: `tester${n}@example.com`,
    phone: `+91987650${n}`,
    password: 'Passw0rdOK',
    confirmPassword: 'Passw0rdOK',
    ...overrides,
  };
}

/** Last OTP handed to a provider mock. Email mocks: (to, name, code, ttl). SMS mock: (phone, code). */
export function lastEmailCode(fn: jest.Mock): string {
  const call = fn.mock.calls.at(-1);
  if (!call) throw new Error('No email was sent');
  return call[2] as string;
}
export function lastSmsCode(): string {
  const call = mocks.sms.mock.calls.at(-1);
  if (!call) throw new Error('No SMS was sent');
  return call[1];
}

/** Some deliveries are fire-and-forget (to avoid timing leaks); poll until the mock is called. */
export async function waitForCalls(fn: jest.Mock, count = 1, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (fn.mock.calls.length < count) {
    if (Date.now() - start > timeoutMs) throw new Error(`Expected ${count} call(s), got ${fn.mock.calls.length}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** OTP resend cooldowns would otherwise force tests to wait 60 seconds. */
export async function clearOtpCooldowns(): Promise<void> {
  const keys = await redis.keys('otp:cd:*');
  if (keys.length) await redis.del(...keys);
}

export const cookiesOf = (res: Response): string[] => (res.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
export const cookieLine = (res: Response, name: string): string | undefined => cookiesOf(res).find((c) => c.startsWith(`${name}=`));
export const cookieValue = (res: Response, name: string): string | undefined =>
  cookieLine(res, name)?.split(';')[0]?.slice(name.length + 1);

export const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

export interface RegisteredUser {
  device: Device;
  data: ReturnType<typeof userData>;
  accessToken: string;
  userId: string;
  sessionId: string;
}

/** Signup + email OTP verification in one go; returns a logged-in device. */
export async function registerVerifiedUser(overrides: Record<string, unknown> = {}, device: Device = newDevice()): Promise<RegisteredUser> {
  const data = userData(overrides);
  await device.post(`${BASE}/signup`).send(data).expect(201);
  const code = lastEmailCode(mocks.verifyEmail);
  const res = await device.post(`${BASE}/verify-email`).send({ email: data.email, code }).expect(200);
  return { device, data, accessToken: res.body.data.accessToken, userId: res.body.data.user.id, sessionId: res.body.data.sessionId };
}

/** Logs the same credentials in on a different device (fresh cookie jar). */
export async function loginOnNewDevice(u: Pick<RegisteredUser, 'data'>, rememberMe = false) {
  const device = newDevice();
  const res = await device.post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password, rememberMe }).expect(200);
  return { device, accessToken: res.body.data.accessToken as string, sessionId: res.body.data.sessionId as string };
}

/** Audit writes are asynchronous; flush before asserting. */
export async function auditRows(filter: Record<string, unknown> = {}): Promise<IAuditLog[]> {
  await flushAudit();
  return AuditLogModel.find(filter).sort({ createdAt: 1 }).lean<IAuditLog[]>();
}

export interface TestAdmin {
  userId: string;
  accessToken: string;
  sessionId: string;
  email: string;
}

/** Admins can't self-register, so tests create them directly and mint a real session for them. */
export async function createAdmin(overrides: Record<string, unknown> = {}): Promise<TestAdmin> {
  const d = userData();
  const user = await UserModel.create({
    fullName: 'Admin User',
    username: d.username,
    email: d.email,
    phone: d.phone,
    role: Role.ADMIN,
    emailVerifiedAt: new Date(),
    ...overrides,
  });
  const tokens = await issueSession(user, { ip: '127.0.0.1', userAgent: 'jest-admin', deviceId: `admin-device-${d.username}-000000` }, false);
  return { userId: user._id.toString(), accessToken: tokens.accessToken, sessionId: tokens.sessionId, email: d.email };
}

/* ---------------------------------------------------------------- profile helpers */

export const PROFILE = '/api/v1/profile';
export const ONBOARDING = '/api/v1/onboarding';

/** `YYYY-MM-DD`, `offsetDays` from today (UTC). */
export const dateOnly = (offsetDays = 0): string => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

/** The date that makes someone exactly `years` old today (+ `extraDays` to land just before/after the birthday). */
export const birthDateForAge = (years: number, extraDays = 0): string => {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - years);
  d.setUTCDate(d.getUTCDate() + extraDays);
  return d.toISOString().slice(0, 10);
};

export const minimalProfile = (o: Record<string, unknown> = {}) => ({
  firstName: 'Riya',
  lastName: 'Sharma',
  dateOfBirth: birthDateForAge(25),
  ...o,
});

/** A fully filled profile: scores exactly 100. */
export const fullProfile = (o: Record<string, unknown> = {}) => ({
  ...minimalProfile(),
  displayName: 'Riya S.',
  gender: 'female',
  city: 'Delhi',
  state: 'Delhi',
  country: 'India',
  bio: 'Product designer who loves quiet evenings and good coffee.',
  profilePhotoUrl: 'https://res.cloudinary.com/roommates/image/upload/v1/riya.jpg',
  sleepSchedule: 'regular',
  wakeupSchedule: 'morning',
  cleanlinessLevel: 'tidy',
  smoker: false,
  drinker: false,
  petsFriendly: true,
  vegetarian: true,
  nonVegetarian: false,
  vegan: false,
  cookingFrequency: 'often',
  budgetMin: 8000,
  budgetMax: 15000,
  preferredLocations: ['Lajpat Nagar', 'Saket'],
  moveInDate: dateOnly(30),
  occupation: 'professional',
  company: 'Acme Corp',
  workMode: 'hybrid',
  roommateGenderPreference: 'female',
  preferredAgeMin: 22,
  preferredAgeMax: 32,
  ...o,
});

export const postProfile = (u: Pick<RegisteredUser, 'device' | 'accessToken'>, body: Record<string, unknown> = fullProfile()) =>
  u.device.post(PROFILE).set(bearer(u.accessToken)).send(body);

export const patchProfile = (u: Pick<RegisteredUser, 'device' | 'accessToken'>, body: Record<string, unknown>) =>
  u.device.patch(PROFILE).set(bearer(u.accessToken)).send(body);

export const getProfile = (u: Pick<RegisteredUser, 'device' | 'accessToken'>) => u.device.get(`${PROFILE}/me`).set(bearer(u.accessToken));
