import { UserModel } from '@/modules/users/user.model';
import request from 'supertest';
import { BASE, app, lastEmailCode, mocks, newDevice, registerVerifiedUser, userData } from './helpers';

describe('POST /auth/signup', () => {
  it('creates an unverified account, emails an OTP and issues no tokens', async () => {
    const data = userData();
    const res = await request(app).post(`${BASE}/signup`).send(data).expect(201);

    expect(res.body.data).toEqual({ email: data.email, otpExpiresInSeconds: 600 });
    expect(res.body.data.accessToken).toBeUndefined();
    expect(res.headers['set-cookie']).toBeUndefined();

    expect(mocks.verifyEmail).toHaveBeenCalledTimes(1);
    expect(mocks.verifyEmail.mock.calls[0]?.[0]).toBe(data.email);
    expect(lastEmailCode(mocks.verifyEmail)).toMatch(/^\d{6}$/);

    const user = await UserModel.findOne({ email: data.email }).select('+passwordHash');
    expect(user?.emailVerifiedAt).toBeUndefined();
    expect(user?.passwordHash).toMatch(/^\$argon2id\$/);
    expect(user?.passwordHash).not.toContain(data.password);
  });

  it('normalises email, username and a 10-digit Indian phone number', async () => {
    const data = userData({ email: 'MiXeD@Example.COM', username: 'Mixed_Name', phone: '98765 43210' });
    await request(app).post(`${BASE}/signup`).send(data).expect(201);
    const user = await UserModel.findOne({ email: 'mixed@example.com' });
    expect(user?.username).toBe('mixed_name');
    expect(user?.phone).toBe('+919876543210');
  });

  it('rejects mismatched passwords', async () => {
    const res = await request(app).post(`${BASE}/signup`).send(userData({ confirmPassword: 'Different1' })).expect(422);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details.fields.confirmPassword).toBeDefined();
  });

  it.each([
    ['too short', 'Ab1'],
    ['no uppercase', 'password1'],
    ['no number', 'PasswordOnly'],
  ])('rejects a weak password (%s)', async (_label, password) => {
    const res = await request(app).post(`${BASE}/signup`).send(userData({ password, confirmPassword: password })).expect(422);
    expect(res.body.error.details.fields.password).toBeDefined();
  });

  it('rejects reserved and malformed usernames', async () => {
    await request(app).post(`${BASE}/signup`).send(userData({ username: 'admin' })).expect(422);
    await request(app).post(`${BASE}/signup`).send(userData({ username: 'a b' })).expect(422);
    await request(app).post(`${BASE}/signup`).send(userData({ username: 'ab' })).expect(422);
  });

  it('does not allow self-registering as admin, and ignores unknown fields', async () => {
    await request(app).post(`${BASE}/signup`).send(userData({ role: 'admin' })).expect(422);

    const data = userData({ role: 'owner', emailVerifiedAt: new Date().toISOString(), tokenVersion: 99 });
    await request(app).post(`${BASE}/signup`).send(data).expect(201);
    const user = await UserModel.findOne({ email: data.email });
    expect(user?.role).toBe('owner');
    expect(user?.emailVerifiedAt).toBeUndefined();
    expect(user?.tokenVersion).toBe(0);
  });

  describe('uniqueness', () => {
    it('returns EMAIL_TAKEN / USERNAME_TAKEN / PHONE_TAKEN for verified accounts', async () => {
      const existing = await registerVerifiedUser();

      const email = await request(app).post(`${BASE}/signup`).send(userData({ email: existing.data.email })).expect(409);
      expect(email.body.error.code).toBe('EMAIL_TAKEN');

      const username = await request(app).post(`${BASE}/signup`).send(userData({ username: existing.data.username.toUpperCase() })).expect(409);
      expect(username.body.error.code).toBe('USERNAME_TAKEN');

      const phone = await request(app).post(`${BASE}/signup`).send(userData({ phone: existing.data.phone })).expect(409);
      expect(phone.body.error.code).toBe('PHONE_TAKEN');
    });

    it('lets the real owner of an email re-signup over an unverified account', async () => {
      const squatter = userData({ fullName: 'Squatter' });
      await request(app).post(`${BASE}/signup`).send(squatter).expect(201);

      const owner = userData({ email: squatter.email, fullName: 'Real Owner' });
      await request(app).post(`${BASE}/signup`).send(owner).expect(201);

      const live = await UserModel.find({ email: squatter.email });
      expect(live).toHaveLength(1);
      expect(live[0]?.fullName).toBe('Real Owner');

      // The owner gets a fresh code immediately (no cooldown from the squatter's signup) and can verify.
      expect(mocks.verifyEmail).toHaveBeenCalledTimes(2);
      await newDevice().post(`${BASE}/verify-email`).send({ email: squatter.email, code: lastEmailCode(mocks.verifyEmail) }).expect(200);
      const all = await UserModel.find({ email: squatter.email }, null, { includeDeleted: true });
      expect(all).toHaveLength(2);
    });
  });

  it('is rate limited per IP', async () => {
    for (let i = 0; i < 10; i += 1) await request(app).post(`${BASE}/signup`).send({}).expect(422);
    const res = await request(app).post(`${BASE}/signup`).send({}).expect(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(res.headers['retry-after']).toBeDefined();
  });
});
