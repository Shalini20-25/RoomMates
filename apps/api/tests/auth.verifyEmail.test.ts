import { redis } from '@/config/redis';
import { SessionModel } from '@/modules/auth/session.model';
import { UserModel } from '@/modules/users/user.model';
import {
  BASE, bearer, clearOtpCooldowns, cookieLine, cookieValue, lastEmailCode, mocks, newDevice, userData, waitForCalls,
} from './helpers';

async function signedUp() {
  const device = newDevice();
  const data = userData();
  await device.post(`${BASE}/signup`).send(data).expect(201);
  return { device, data, code: lastEmailCode(mocks.verifyEmail) };
}

describe('POST /auth/verify-email', () => {
  it('verifies the email, starts a session and sets httpOnly cookies', async () => {
    const { device, data, code } = await signedUp();
    const res = await device.post(`${BASE}/verify-email`).send({ email: data.email, code }).expect(200);

    expect(res.body.data.accessToken).toEqual(expect.any(String));
    expect(res.body.data.expiresIn).toBe(900);
    expect(res.body.data.user.verification).toMatchObject({ emailVerified: true, identityLevel: 1, phoneVerified: false });
    expect(res.body.data.user).not.toHaveProperty('passwordHash');

    const refresh = cookieLine(res, 'rm_refresh')!;
    expect(refresh).toMatch(/HttpOnly/i);
    expect(refresh).toMatch(/Path=\/api\/v1\/auth/);
    expect(refresh).toMatch(/SameSite=Lax/i);
    expect(cookieValue(res, 'rm_refresh')).toMatch(/^[a-f0-9]{24}\./);
    expect(cookieLine(res, 'rm_device')).toMatch(/HttpOnly/i);

    const user = await UserModel.findOne({ email: data.email });
    expect(user?.emailVerifiedAt).toBeInstanceOf(Date);
    expect(await SessionModel.countDocuments({ userId: user?._id, revokedAt: null })).toBe(1);

    // The access token works immediately.
    await device.get(`${BASE}/me`).set(bearer(res.body.data.accessToken)).expect(200);
  });

  it('stores only a hash of the refresh token', async () => {
    const { device, data, code } = await signedUp();
    const res = await device.post(`${BASE}/verify-email`).send({ email: data.email, code }).expect(200);
    const secret = cookieValue(res, 'rm_refresh')!.split('.')[1]!;
    const session = await SessionModel.findOne({}).lean();
    expect(session?.refreshTokenHash).not.toBe(secret);
    expect(session?.refreshTokenHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('reports remaining attempts on a wrong code', async () => {
    const { device, data } = await signedUp();
    const res = await device.post(`${BASE}/verify-email`).send({ email: data.email, code: '000000' }).expect(400);
    expect(res.body.error.code).toBe('OTP_INVALID');
    expect(res.body.error.details.attemptsLeft).toBe(4);
  });

  it('locks the code after 5 wrong attempts, even if the right code follows', async () => {
    const { device, data, code } = await signedUp();
    const wrong = code === '111111' ? '222222' : '111111';
    for (let i = 0; i < 5; i += 1) await device.post(`${BASE}/verify-email`).send({ email: data.email, code: wrong }).expect(400);

    const sixth = await device.post(`${BASE}/verify-email`).send({ email: data.email, code: wrong }).expect(429);
    expect(sixth.body.error.code).toBe('OTP_ATTEMPTS_EXCEEDED');

    const correct = await device.post(`${BASE}/verify-email`).send({ email: data.email, code }).expect(400);
    expect(correct.body.error.code).toBe('OTP_EXPIRED');
  });

  it('codes are single use', async () => {
    const { device, data, code } = await signedUp();
    await device.post(`${BASE}/verify-email`).send({ email: data.email, code }).expect(200);
    const again = await newDevice().post(`${BASE}/verify-email`).send({ email: data.email, code }).expect(400);
    expect(again.body.error.code).toBe('OTP_EXPIRED');
  });

  it('rejects an expired code', async () => {
    const { device, data, code } = await signedUp();
    await redis.del(`otp:email_verify:${data.email}`); // what Redis does when the 10-minute TTL elapses
    const res = await device.post(`${BASE}/verify-email`).send({ email: data.email, code }).expect(400);
    expect(res.body.error.code).toBe('OTP_EXPIRED');
  });

  it('never stores the plaintext code in Redis', async () => {
    const { data, code } = await signedUp();
    const stored = await redis.hgetall(`otp:email_verify:${data.email}`);
    expect(stored.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(code);
  });

  it('rejects a malformed code', async () => {
    const { device, data } = await signedUp();
    await device.post(`${BASE}/verify-email`).send({ email: data.email, code: '12ab' }).expect(422);
  });
});

describe('POST /auth/resend-email-otp', () => {
  it('sends a new code once the cooldown has passed, and the old code stops working', async () => {
    const { device, data, code: oldCode } = await signedUp();

    // Inside the 60s cooldown nothing new is sent, but the response is still the same generic one.
    await device.post(`${BASE}/resend-email-otp`).send({ email: data.email }).expect(200);
    expect(mocks.verifyEmail).toHaveBeenCalledTimes(1);

    await clearOtpCooldowns();
    await device.post(`${BASE}/resend-email-otp`).send({ email: data.email }).expect(200);
    await waitForCalls(mocks.verifyEmail, 2);
    const newCode = lastEmailCode(mocks.verifyEmail);

    if (newCode !== oldCode) {
      const stale = await device.post(`${BASE}/verify-email`).send({ email: data.email, code: oldCode }).expect(400);
      expect(stale.body.error.code).toBe('OTP_INVALID');
    }
    await device.post(`${BASE}/verify-email`).send({ email: data.email, code: newCode }).expect(200);
  });

  it('gives the same response for unknown emails and sends nothing', async () => {
    const res = await newDevice().post(`${BASE}/resend-email-otp`).send({ email: 'nobody@example.com' }).expect(200);
    expect(res.body.data.message).toMatch(/if the account exists/i);
    await new Promise((r) => setTimeout(r, 50));
    expect(mocks.verifyEmail).not.toHaveBeenCalled();
  });
});
