import request from 'supertest';
import { redis } from '@/config/redis';
import { UserModel } from '@/modules/users/user.model';
import { BASE, app, bearer, clearOtpCooldowns, lastSmsCode, mocks, registerVerifiedUser } from './helpers';

describe('phone verification', () => {
  it('requires authentication', async () => {
    await request(app).post(`${BASE}/phone/send-otp`).send({}).expect(401);
    await request(app).post(`${BASE}/phone/verify`).send({ code: '123456' }).expect(401);
  });

  it('sends an SMS to the signup number and raises the verification level to 2', async () => {
    const u = await registerVerifiedUser();
    const sent = await u.device.post(`${BASE}/phone/send-otp`).set(bearer(u.accessToken)).send({}).expect(200);
    expect(sent.body.data.phone).toBe(u.data.phone);

    expect(mocks.sms).toHaveBeenCalledTimes(1);
    expect(mocks.sms.mock.calls[0]?.[0]).toBe(u.data.phone);

    const verified = await u.device.post(`${BASE}/phone/verify`).set(bearer(u.accessToken)).send({ code: lastSmsCode() }).expect(200);
    expect(verified.body.data.user.verification).toMatchObject({ phoneVerified: true, identityLevel: 2 });

    const user = await UserModel.findById(u.userId);
    expect(user?.phoneVerifiedAt).toBeInstanceOf(Date);
  });

  it('rejects a wrong code with attempts left', async () => {
    const u = await registerVerifiedUser();
    await u.device.post(`${BASE}/phone/send-otp`).set(bearer(u.accessToken)).send({}).expect(200);
    const wrong = lastSmsCode() === '000000' ? '111111' : '000000';
    const res = await u.device.post(`${BASE}/phone/verify`).set(bearer(u.accessToken)).send({ code: wrong }).expect(400);
    expect(res.body.error.code).toBe('OTP_INVALID');
    expect(res.body.error.details.attemptsLeft).toBe(4);
  });

  it('fails cleanly when no code was requested or it expired', async () => {
    const u = await registerVerifiedUser();
    const none = await u.device.post(`${BASE}/phone/verify`).set(bearer(u.accessToken)).send({ code: '123456' }).expect(400);
    expect(none.body.error.code).toBe('OTP_EXPIRED');

    await u.device.post(`${BASE}/phone/send-otp`).set(bearer(u.accessToken)).send({}).expect(200);
    await redis.del(`phone:pending:${u.userId}`);
    await u.device.post(`${BASE}/phone/verify`).set(bearer(u.accessToken)).send({ code: lastSmsCode() }).expect(400);
  });

  it('can verify a different number, which replaces the signup number only after verification', async () => {
    const u = await registerVerifiedUser();
    const newPhone = '+919811122233';
    await u.device.post(`${BASE}/phone/send-otp`).set(bearer(u.accessToken)).send({ phone: newPhone }).expect(200);

    expect((await UserModel.findById(u.userId))?.phone).toBe(u.data.phone); // unchanged while pending
    await u.device.post(`${BASE}/phone/verify`).set(bearer(u.accessToken)).send({ code: lastSmsCode() }).expect(200);
    expect((await UserModel.findById(u.userId))?.phone).toBe(newPhone);
  });

  it('refuses a number that belongs to another account', async () => {
    const a = await registerVerifiedUser();
    const b = await registerVerifiedUser();
    const res = await b.device.post(`${BASE}/phone/send-otp`).set(bearer(b.accessToken)).send({ phone: a.data.phone }).expect(409);
    expect(res.body.error.code).toBe('PHONE_TAKEN');
    expect(mocks.sms).not.toHaveBeenCalled();
  });

  it("one user's code cannot verify another user's request for the same number", async () => {
    const a = await registerVerifiedUser();
    const b = await registerVerifiedUser();
    const shared = '+919822233344';
    await a.device.post(`${BASE}/phone/send-otp`).set(bearer(a.accessToken)).send({ phone: shared }).expect(200);
    const aCode = lastSmsCode();
    await clearOtpCooldowns();
    await b.device.post(`${BASE}/phone/send-otp`).set(bearer(b.accessToken)).send({ phone: shared }).expect(200);

    if (aCode !== lastSmsCode()) {
      await b.device.post(`${BASE}/phone/verify`).set(bearer(b.accessToken)).send({ code: aCode }).expect(400);
    }
    await a.device.post(`${BASE}/phone/verify`).set(bearer(a.accessToken)).send({ code: aCode }).expect(200);
  });

  it('refuses to re-verify an already verified number', async () => {
    const u = await registerVerifiedUser();
    await u.device.post(`${BASE}/phone/send-otp`).set(bearer(u.accessToken)).send({}).expect(200);
    await u.device.post(`${BASE}/phone/verify`).set(bearer(u.accessToken)).send({ code: lastSmsCode() }).expect(200);
    const res = await u.device.post(`${BASE}/phone/send-otp`).set(bearer(u.accessToken)).send({}).expect(409);
    expect(res.body.error.code).toBe('PHONE_ALREADY_VERIFIED');
  });

  it('rate limits resends with a cooldown', async () => {
    const u = await registerVerifiedUser();
    await u.device.post(`${BASE}/phone/send-otp`).set(bearer(u.accessToken)).send({}).expect(200);
    const again = await u.device.post(`${BASE}/phone/send-otp`).set(bearer(u.accessToken)).send({}).expect(429);
    expect(again.body.error.code).toBe('OTP_COOLDOWN');
    expect(again.body.error.details.retryAfter).toBeGreaterThan(0);
  });

  it('validates the phone format', async () => {
    const u = await registerVerifiedUser();
    await u.device.post(`${BASE}/phone/send-otp`).set(bearer(u.accessToken)).send({ phone: '12345' }).expect(422);
  });
});
