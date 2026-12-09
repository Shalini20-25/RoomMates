import request from 'supertest';
import { redis } from '@/config/redis';
import { eventBus } from '@/core/events';
import { SessionModel } from '@/modules/auth/session.model';
import { softDeleteAccount } from '@/modules/users/account.service';
import { AccountStatus, UserModel } from '@/modules/users/user.model';
import {
  BASE, app, bearer, clearOtpCooldowns, cookieLine, lastEmailCode, loginOnNewDevice, mocks, newDevice, registerVerifiedUser, userData, waitForCalls,
} from './helpers';

const DAY = 24 * 60 * 60;
const maxAge = (line: string | undefined) => Number(/Max-Age=(\d+)/i.exec(line ?? '')?.[1]);

describe('POST /auth/login', () => {
  it('logs in with email, and with username in any case', async () => {
    const u = await registerVerifiedUser();

    const byEmail = await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password }).expect(200);
    expect(byEmail.body.data.user.email).toBe(u.data.email);

    const byUsername = await newDevice().post(`${BASE}/login`).send({ identifier: u.data.username.toUpperCase(), password: u.data.password }).expect(200);
    expect(byUsername.body.data.user.username).toBe(u.data.username);

    await request(app).get(`${BASE}/me`).set(bearer(byEmail.body.data.accessToken)).expect(200);
  });

  it('returns an identical error for a wrong password and an unknown user', async () => {
    const u = await registerVerifiedUser();
    const wrong = await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: 'WrongPass1' }).expect(401);
    const unknown = await newDevice().post(`${BASE}/login`).send({ identifier: 'ghost@example.com', password: 'WrongPass1' }).expect(401);
    expect(wrong.body).toEqual(unknown.body);
    expect(wrong.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('refuses unverified accounts with EMAIL_NOT_VERIFIED, issues no tokens and re-sends the code', async () => {
    const data = userData();
    await request(app).post(`${BASE}/signup`).send(data).expect(201);
    mocks.verifyEmail.mockClear();
    await clearOtpCooldowns(); // signup just sent a code; the resend cooldown would otherwise suppress a new one

    const res = await newDevice().post(`${BASE}/login`).send({ identifier: data.email, password: data.password }).expect(403);
    expect(res.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    expect(res.body.error.details.email).toBe(data.email);
    expect(res.body.data).toBeUndefined();
    expect(cookieLine(res, 'rm_refresh')).toBeUndefined();

    await waitForCalls(mocks.verifyEmail, 1);
  });

  it('does not reveal that an account is unverified to someone without the password', async () => {
    const data = userData();
    await request(app).post(`${BASE}/signup`).send(data).expect(201);
    const res = await newDevice().post(`${BASE}/login`).send({ identifier: data.email, password: 'WrongPass1' }).expect(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('refuses suspended accounts', async () => {
    const u = await registerVerifiedUser();
    await UserModel.updateOne({ _id: u.userId }, { status: AccountStatus.SUSPENDED });
    const res = await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password }).expect(403);
    expect(res.body.error.code).toBe('ACCOUNT_SUSPENDED');
  });

  describe('lockout', () => {
    it('locks the account for 15 minutes after 5 failures, even for the correct password', async () => {
      const u = await registerVerifiedUser();
      for (let i = 0; i < 5; i += 1) {
        await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: 'WrongPass1' }).expect(401);
      }
      const locked = await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password }).expect(429);
      expect(locked.body.error.code).toBe('ACCOUNT_LOCKED');
      expect(locked.body.error.details.retryAfter).toBeGreaterThan(0);
      expect(await redis.ttl(`login:fail:${u.data.email}`)).toBeLessThanOrEqual(15 * 60);
    });

    it('a successful login resets the failure counter', async () => {
      const u = await registerVerifiedUser();
      const attempt = (password: string) => newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password });
      for (let i = 0; i < 3; i += 1) await attempt('WrongPass1').expect(401);
      await attempt(u.data.password).expect(200);
      for (let i = 0; i < 3; i += 1) await attempt('WrongPass1').expect(401);
      await attempt(u.data.password).expect(200); // would be 429 if the counter had carried over
    });
  });

  describe('remember me', () => {
    it('uses a 7-day refresh cookie by default and 30 days with rememberMe', async () => {
      const u = await registerVerifiedUser();
      const short = await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password }).expect(200);
      const long = await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password, rememberMe: true }).expect(200);

      expect(maxAge(cookieLine(short, 'rm_refresh'))).toBeGreaterThan(6.9 * DAY);
      expect(maxAge(cookieLine(short, 'rm_refresh'))).toBeLessThanOrEqual(7 * DAY);
      expect(maxAge(cookieLine(long, 'rm_refresh'))).toBeGreaterThan(29.9 * DAY);
      expect(maxAge(cookieLine(long, 'rm_refresh'))).toBeLessThanOrEqual(30 * DAY);

      const sessions = await SessionModel.find({ userId: u.userId }).sort({ createdAt: 1 }).lean();
      expect(sessions.map((s) => s.rememberMe)).toEqual([false, false, true]); // [verify-email, short, long]
    });
  });

  describe('device tracking', () => {
    it('keeps one live session per device and a new session per additional device', async () => {
      const u = await registerVerifiedUser(); // device A (via verify-email)
      await u.device.post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password }).expect(200); // device A again
      await loginOnNewDevice(u); // device B

      const live = await SessionModel.find({ userId: u.userId, revokedAt: null }).lean();
      expect(live).toHaveLength(2);
      expect(new Set(live.map((s) => s.deviceId)).size).toBe(2);

      const replaced = await SessionModel.countDocuments({ userId: u.userId, revokedReason: 'replaced_by_new_login' });
      expect(replaced).toBe(1);
    });

    it('records parsed device info and IP', async () => {
      const u = await registerVerifiedUser();
      const ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
      const device = newDevice();
      await device.post(`${BASE}/login`).set('User-Agent', ua).send({ identifier: u.data.email, password: u.data.password }).expect(200);

      const session = await SessionModel.findOne({ userId: u.userId }).sort({ createdAt: -1 }).lean();
      expect(session?.device.type).toBe('mobile');
      expect(session?.device.label).toMatch(/Safari/);
      expect(session?.ip).toBeTruthy();
    });

    it('emits session.new_device only the first time a device is seen', async () => {
      const seen: string[] = [];
      eventBus.on('session.new_device', (e) => void seen.push(e.deviceLabel));

      const u = await registerVerifiedUser(); // first device
      await u.device.post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password }).expect(200); // same device
      await loginOnNewDevice(u); // new device
      expect(seen).toHaveLength(2); // registration device + the new device, not the repeat login
    });

    it('caps live sessions per user at 10', async () => {
      const u = await registerVerifiedUser();
      for (let i = 0; i < 11; i += 1) await loginOnNewDevice(u);
      expect(await SessionModel.countDocuments({ userId: u.userId, revokedAt: null })).toBeLessThanOrEqual(10);
    });
  });

  describe('soft delete', () => {
    it('blocks login for a deleted account, kills its sessions and frees its identifiers', async () => {
      const u = await registerVerifiedUser();
      await softDeleteAccount(u.userId, 'user_request');

      await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password }).expect(401);
      const me = await u.device.get(`${BASE}/me`).set(bearer(u.accessToken)).expect(401);
      expect(me.body.error.code).toBe('SESSION_REVOKED');

      // The same email / username / phone can be registered again; the old document is retained.
      await request(app).post(`${BASE}/signup`).send(u.data).expect(201);
      expect(await UserModel.countDocuments({ email: u.data.email }, { includeDeleted: true })).toBe(2);
      expect(lastEmailCode(mocks.verifyEmail)).toMatch(/^\d{6}$/);
    });
  });
});
