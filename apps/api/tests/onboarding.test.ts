import request from 'supertest';
import { issueSession } from '@/modules/auth/token.service';
import { UserModel } from '@/modules/users/user.model';
import {
  BASE, ONBOARDING, PROFILE, app, bearer, clearOtpCooldowns, fullProfile, lastSmsCode, minimalProfile, patchProfile, postProfile, registerVerifiedUser,
  userData, type RegisteredUser,
} from './helpers';

type Step = { key: string; completed: boolean; completedAt?: string; required: boolean };
const status = async (u: Pick<RegisteredUser, 'device' | 'accessToken'>) =>
  (await u.device.get(`${ONBOARDING}/status`).set(bearer(u.accessToken)).expect(200)).body.data as {
    steps: Step[]; nextStep: string | null; percentComplete: number; requiredStepsComplete: boolean; allStepsComplete: boolean; profileCompletionScore: number;
  };
const done = (s: { steps: Step[] }) => Object.fromEntries(s.steps.map((x) => [x.key, x.completed]));

async function verifyPhone(u: RegisteredUser) {
  await clearOtpCooldowns();
  await u.device.post(`${BASE}/phone/send-otp`).set(bearer(u.accessToken)).send({}).expect(200);
  await u.device.post(`${BASE}/phone/verify`).set(bearer(u.accessToken)).send({ code: lastSmsCode() }).expect(200);
}

describe('GET /onboarding/status', () => {
  it('a freshly verified user: account + email done, everything else pending', async () => {
    const u = await registerVerifiedUser();
    const s = await status(u);
    expect(s.steps.map((x) => x.key)).toEqual(['account_created', 'email_verified', 'phone_verified', 'profile_started', 'profile_completed']);
    expect(done(s)).toEqual({ account_created: true, email_verified: true, phone_verified: false, profile_started: false, profile_completed: false });
    expect(s).toMatchObject({ nextStep: 'profile_started', percentComplete: 40, requiredStepsComplete: false, allStepsComplete: false, profileCompletionScore: 0 });
  });

  it('marks which steps are required (phone is encouraged, not mandatory)', async () => {
    const s = await status(await registerVerifiedUser());
    expect(Object.fromEntries(s.steps.map((x) => [x.key, x.required]))).toEqual({
      account_created: true, email_verified: true, phone_verified: false, profile_started: true, profile_completed: true,
    });
  });

  it('phone verification ticks the phone step', async () => {
    const u = await registerVerifiedUser();
    await verifyPhone(u);
    const s = await status(u);
    expect(done(s).phone_verified).toBe(true);
    expect(s.percentComplete).toBe(60);
    expect(s.steps.find((x) => x.key === 'phone_verified')?.completedAt).toBeTruthy();
  });

  it('creating a profile starts it; completing it finishes the step', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u, minimalProfile()).expect(201);
    let s = await status(u);
    expect(done(s)).toMatchObject({ profile_started: true, profile_completed: false });
    expect(s).toMatchObject({ nextStep: 'profile_completed', profileCompletionScore: 10, percentComplete: 60 });

    const { firstName, lastName, dateOfBirth, ...rest } = fullProfile();
    expect([firstName, lastName, dateOfBirth]).toHaveLength(3);
    await patchProfile(u, rest).expect(200);
    s = await status(u);
    expect(done(s)).toMatchObject({ profile_started: true, profile_completed: true });
    expect(s).toMatchObject({ profileCompletionScore: 100, requiredStepsComplete: true, allStepsComplete: false, nextStep: 'phone_verified', percentComplete: 80 });
  });

  it('the whole journey: 100% only once the optional phone step is done too', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u).expect(201);
    await verifyPhone(u);
    const s = await status(u);
    expect(s).toMatchObject({ requiredStepsComplete: true, allStepsComplete: true, nextStep: null, percentComplete: 100 });
    expect(s.steps.every((x) => x.completed && x.completedAt)).toBe(true);
  });

  it('onboarding can be complete without a phone number', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u).expect(201);
    const s = await status(u);
    expect(s.requiredStepsComplete).toBe(true);
    expect(s.allStepsComplete).toBe(false);
  });

  it('a profile that is started but below the bar is not "completed"', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u, fullProfile({ budgetMin: undefined, budgetMax: undefined })).expect(201); // 92 points but an essential is missing
    const s = await status(u);
    expect(s.profileCompletionScore).toBe(92);
    expect(done(s).profile_completed).toBe(false);
    expect(s.nextStep).toBe('profile_completed');
  });

  it('is derived live: deleting the profile moves the user back, and un-completing a profile un-ticks the step', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u).expect(201);
    expect(done(await status(u)).profile_completed).toBe(true);

    await patchProfile(u, { smoker: null }).expect(200); // an essential item
    expect(done(await status(u)).profile_completed).toBe(false);
    await patchProfile(u, { smoker: true }).expect(200);
    expect(done(await status(u)).profile_completed).toBe(true);

    await u.device.delete(PROFILE).set(bearer(u.accessToken)).expect(200);
    const s = await status(u);
    expect(done(s)).toMatchObject({ profile_started: false, profile_completed: false, email_verified: true });
    expect(s.nextStep).toBe('profile_started');
    expect(s.profileCompletionScore).toBe(0);
  });

  it('reports each user’s own state only', async () => {
    const a = await registerVerifiedUser();
    const b = await registerVerifiedUser();
    await postProfile(a).expect(201);
    expect(done(await status(a)).profile_started).toBe(true);
    expect(done(await status(b)).profile_started).toBe(false);
  });

  it('includes the real timestamps', async () => {
    const u = await registerVerifiedUser();
    await postProfile(u).expect(201);
    const s = await status(u);
    const at = (k: string) => new Date(s.steps.find((x) => x.key === k)!.completedAt!).getTime();
    expect(at('account_created')).toBeLessThanOrEqual(at('email_verified') + 1);
    expect(at('profile_started')).toBeGreaterThanOrEqual(at('email_verified'));
  });

  describe('access', () => {
    it('requires authentication', async () => {
      await request(app).get(`${ONBOARDING}/status`).expect(401);
      await request(app).get(`${ONBOARDING}/status`).set(bearer('not-a-token')).expect(401);
    });

    it('is available before the email is verified, and says that is the next step (profile routes stay closed)', async () => {
      const d = userData();
      const user = await UserModel.create({ fullName: d.fullName, username: d.username, email: d.email });
      const tokens = await issueSession(user, { ip: '127.0.0.1', userAgent: 'jest', deviceId: 'onboarding-unverified-0000' }, false);

      const s = (await request(app).get(`${ONBOARDING}/status`).set(bearer(tokens.accessToken)).expect(200)).body.data;
      expect(done(s)).toMatchObject({ account_created: true, email_verified: false, profile_started: false });
      expect(s.nextStep).toBe('email_verified');

      const blocked = await request(app).post(PROFILE).set(bearer(tokens.accessToken)).send(minimalProfile()).expect(403);
      expect(blocked.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    });

    it('rejects other methods', async () => {
      const u = await registerVerifiedUser();
      await u.device.post(`${ONBOARDING}/status`).set(bearer(u.accessToken)).send({}).expect(404);
      await u.device.put(`${ONBOARDING}/status`).set(bearer(u.accessToken)).send({}).expect(404);
    });
  });
});
