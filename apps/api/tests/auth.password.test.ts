import request from 'supertest';
import { redis } from '@/config/redis';
import { SessionModel } from '@/modules/auth/session.model';
import { UserModel } from '@/modules/users/user.model';
import {
  BASE, app, bearer, clearOtpCooldowns, lastEmailCode, loginOnNewDevice, mocks, newDevice, registerVerifiedUser, userData, waitForCalls,
} from './helpers';

const NEW_PASSWORD = 'BrandNew1Pass';

async function requestReset(email: string) {
  await newDevice().post(`${BASE}/forgot-password`).send({ email }).expect(200);
  await waitForCalls(mocks.resetEmail, 1);
  return lastEmailCode(mocks.resetEmail);
}

describe('POST /auth/forgot-password', () => {
  it('emails a reset code to a known address', async () => {
    const u = await registerVerifiedUser();
    const code = await requestReset(u.data.email);
    expect(code).toMatch(/^\d{6}$/);
    expect(mocks.resetEmail.mock.calls[0]?.[0]).toBe(u.data.email);
  });

  it('responds identically for unknown emails and sends nothing', async () => {
    const u = await registerVerifiedUser();
    const known = await newDevice().post(`${BASE}/forgot-password`).send({ email: u.data.email }).expect(200);
    mocks.resetEmail.mockClear();
    const unknown = await newDevice().post(`${BASE}/forgot-password`).send({ email: 'ghost@example.com' }).expect(200);

    expect(unknown.body).toEqual(known.body);
    await new Promise((r) => setTimeout(r, 50));
    expect(mocks.resetEmail).not.toHaveBeenCalled();
  });

  it('stays generic when the resend cooldown applies', async () => {
    const u = await registerVerifiedUser();
    await requestReset(u.data.email);
    const second = await newDevice().post(`${BASE}/forgot-password`).send({ email: u.data.email }).expect(200);
    expect(second.body.data.message).toMatch(/if an account exists/i);
    expect(mocks.resetEmail).toHaveBeenCalledTimes(1);
  });
});

describe('POST /auth/reset-password', () => {
  it('sets the new password, ends every session and requires a fresh login', async () => {
    const a = await registerVerifiedUser();
    const b = await loginOnNewDevice(a);
    const code = await requestReset(a.data.email);

    await newDevice().post(`${BASE}/reset-password`)
      .send({ email: a.data.email, code, newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD }).expect(200);

    // All previous sessions are dead, immediately.
    await request(app).get(`${BASE}/me`).set(bearer(a.accessToken)).expect(401);
    await request(app).get(`${BASE}/me`).set(bearer(b.accessToken)).expect(401);
    await a.device.post(`${BASE}/refresh`).expect(401);
    expect(await SessionModel.countDocuments({ userId: a.userId, revokedAt: null })).toBe(0);

    // Old password no longer works, new one does.
    await newDevice().post(`${BASE}/login`).send({ identifier: a.data.email, password: a.data.password }).expect(401);
    await newDevice().post(`${BASE}/login`).send({ identifier: a.data.email, password: NEW_PASSWORD }).expect(200);

    const user = await UserModel.findById(a.userId);
    expect(user?.tokenVersion).toBe(1);
    expect(user?.passwordChangedAt).toBeInstanceOf(Date);
  });

  it('rejects a wrong code and does not change the password', async () => {
    const u = await registerVerifiedUser();
    const code = await requestReset(u.data.email);
    const wrong = code === '123456' ? '654321' : '123456';
    const res = await newDevice().post(`${BASE}/reset-password`)
      .send({ email: u.data.email, code: wrong, newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD }).expect(400);
    expect(res.body.error.code).toBe('OTP_INVALID');
    await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: u.data.password }).expect(200);
  });

  it('codes are single use', async () => {
    const u = await registerVerifiedUser();
    const code = await requestReset(u.data.email);
    const body = { email: u.data.email, code, newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD };
    await newDevice().post(`${BASE}/reset-password`).send(body).expect(200);
    const again = await newDevice().post(`${BASE}/reset-password`).send({ ...body, newPassword: 'Another1Pass', confirmPassword: 'Another1Pass' }).expect(400);
    expect(again.body.error.code).toBe('OTP_EXPIRED');
  });

  it('a reset code cannot be used as an email-verification code', async () => {
    const data = userData();
    await request(app).post(`${BASE}/signup`).send(data).expect(201);
    await clearOtpCooldowns();
    const resetCode = await requestReset(data.email);
    const res = await newDevice().post(`${BASE}/verify-email`).send({ email: data.email, code: resetCode });
    // Purposes are bound into the HMAC. Equal codes by chance are astronomically unlikely but possible,
    // so only assert when the two codes differ.
    if (resetCode !== lastEmailCode(mocks.verifyEmail)) expect(res.status).toBe(400);
  });

  it('validates the new password and confirmation', async () => {
    const u = await registerVerifiedUser();
    const weak = await newDevice().post(`${BASE}/reset-password`).send({ email: u.data.email, code: '123456', newPassword: 'weak', confirmPassword: 'weak' }).expect(422);
    expect(weak.body.error.details.fields.newPassword).toBeDefined();
    await newDevice().post(`${BASE}/reset-password`).send({ email: u.data.email, code: '123456', newPassword: NEW_PASSWORD, confirmPassword: 'Mismatch1Pass' }).expect(422);
  });

  it('clears a login lockout', async () => {
    const u = await registerVerifiedUser();
    for (let i = 0; i < 5; i += 1) await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: 'WrongPass1' }).expect(401);
    expect(await redis.get(`login:fail:${u.data.email}`)).toBe('5');

    const code = await requestReset(u.data.email);
    await newDevice().post(`${BASE}/reset-password`).send({ email: u.data.email, code, newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD }).expect(200);
    await newDevice().post(`${BASE}/login`).send({ identifier: u.data.email, password: NEW_PASSWORD }).expect(200);
  });
});

describe('POST /auth/change-password', () => {
  const body = (u: { data: { password: string } }) => ({ currentPassword: u.data.password, newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });

  it('changes the password, keeps this device logged in and signs out the others', async () => {
    const a = await registerVerifiedUser();
    const b = await loginOnNewDevice(a);

    await a.device.post(`${BASE}/change-password`).set(bearer(a.accessToken)).send(body(a)).expect(200);

    await a.device.get(`${BASE}/me`).set(bearer(a.accessToken)).expect(200);
    await a.device.post(`${BASE}/refresh`).expect(200);
    const other = await request(app).get(`${BASE}/me`).set(bearer(b.accessToken)).expect(401);
    expect(other.body.error.code).toBe('SESSION_REVOKED');

    await newDevice().post(`${BASE}/login`).send({ identifier: a.data.email, password: a.data.password }).expect(401);
    await newDevice().post(`${BASE}/login`).send({ identifier: a.data.email, password: NEW_PASSWORD }).expect(200);
  });

  it('rejects a wrong current password', async () => {
    const u = await registerVerifiedUser();
    const res = await u.device.post(`${BASE}/change-password`).set(bearer(u.accessToken))
      .send({ ...body(u), currentPassword: 'WrongPass1' }).expect(400);
    expect(res.body.error.code).toBe('INVALID_CURRENT_PASSWORD');
  });

  it('rejects reusing the current password and weak new passwords', async () => {
    const u = await registerVerifiedUser();
    const same = await u.device.post(`${BASE}/change-password`).set(bearer(u.accessToken))
      .send({ currentPassword: u.data.password, newPassword: u.data.password, confirmPassword: u.data.password }).expect(400);
    expect(same.body.error.code).toBe('PASSWORD_UNCHANGED');

    await u.device.post(`${BASE}/change-password`).set(bearer(u.accessToken))
      .send({ currentPassword: u.data.password, newPassword: 'short', confirmPassword: 'short' }).expect(422);
  });

  it('requires authentication', async () => {
    await request(app).post(`${BASE}/change-password`).send({ currentPassword: 'x', newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD }).expect(401);
  });
});
