import request from 'supertest';
import { redis } from '@/config/redis';
import { issueSession } from '@/modules/auth/token.service';
import { OccupationRequestStatus, OccupationVerificationModel } from '@/modules/occupation/occupation-verification.model';
import { OccupationVerificationLevel, UserModel } from '@/modules/users/user.model';
import { BASE, app, bearer, createAdmin, lastEmailCode, mocks, registerVerifiedUser, userData, type RegisteredUser } from './helpers';

const OCC = '/api/v1/occupation';
const ADMIN = '/api/v1/admin/occupation-requests';
const DOC = 'https://res.cloudinary.com/roommates/image/upload/v1/ids/student-card.jpg';

const declare = (u: RegisteredUser, body: Record<string, unknown> = {}) =>
  u.device.put(`${OCC}/declaration`).set(bearer(u.accessToken)).send({ type: 'professional', organization: 'Acme Corp', title: 'Engineer', ...body });
const levelOf = async (u: RegisteredUser) => (await UserModel.findById(u.userId))?.occupation.verificationLevel;

async function verifyOrgEmail(u: RegisteredUser, orgEmail: string) {
  await u.device.post(`${OCC}/org-email/send`).set(bearer(u.accessToken)).send({ orgEmail }).expect(200);
  return u.device.post(`${OCC}/org-email/verify`).set(bearer(u.accessToken)).send({ code: lastEmailCode(mocks.verifyEmail) });
}

describe('level 0 -> 1: self-declaration', () => {
  it('starts at level 0 for a new account', async () => {
    const u = await registerVerifiedUser();
    const res = await u.device.get(OCC).set(bearer(u.accessToken)).expect(200);
    expect(res.body.data.occupation.level).toBe(OccupationVerificationLevel.NONE);
    expect(res.body.data.requests).toEqual([]);
  });

  it('declaring an occupation raises the level to 1 and is visible on /me', async () => {
    const u = await registerVerifiedUser();
    const res = await declare(u).expect(200);
    expect(res.body.data.occupation).toMatchObject({ type: 'professional', organization: 'Acme Corp', title: 'Engineer', level: 1 });

    const me = await u.device.get(`${BASE}/me`).set(bearer(u.accessToken)).expect(200);
    expect(me.body.data.user.verification.occupationLevel).toBe(1);
    expect(me.body.data.user.occupation).toMatchObject({ type: 'professional', organization: 'Acme Corp' });
  });

  it('validates input', async () => {
    const u = await registerVerifiedUser();
    await declare(u, { type: 'astronaut' }).expect(422);
    await declare(u, { organization: 'A' }).expect(422);
    await declare(u, { organization: '' }).expect(422);
  });

  it('requires a verified, logged-in user', async () => {
    await request(app).get(OCC).expect(401);

    const d = userData();
    const unverified = await UserModel.create({ fullName: d.fullName, username: d.username, email: d.email });
    const tokens = await issueSession(unverified, { ip: '127.0.0.1', userAgent: 'jest', deviceId: 'unverified-device-0000000' }, false);
    const res = await request(app).put(`${OCC}/declaration`).set(bearer(tokens.accessToken)).send({ type: 'student', organization: 'IIT Delhi' }).expect(403);
    expect(res.body.error.code).toBe('EMAIL_NOT_VERIFIED');
  });
});

describe('level 2: organisation email', () => {
  it('requires a declaration first', async () => {
    const u = await registerVerifiedUser();
    const res = await u.device.post(`${OCC}/org-email/send`).set(bearer(u.accessToken)).send({ orgEmail: 'me@acme.com' }).expect(400);
    expect(res.body.error.code).toBe('OCCUPATION_NOT_DECLARED');
  });

  it('rejects personal email providers', async () => {
    const u = await registerVerifiedUser();
    await declare(u).expect(200);
    mocks.verifyEmail.mockClear(); // drop the signup verification email
    for (const orgEmail of ['me@gmail.com', 'me@Yahoo.com', 'me@outlook.com', 'me@proton.me']) {
      const res = await u.device.post(`${OCC}/org-email/send`).set(bearer(u.accessToken)).send({ orgEmail }).expect(422);
      expect(res.body.error.code).toBe('FREE_EMAIL_NOT_ALLOWED');
    }
    expect(mocks.verifyEmail).not.toHaveBeenCalled();
  });

  it('emails a code to the organisation address and, once entered, grants level 2', async () => {
    const u = await registerVerifiedUser();
    await declare(u, { type: 'student', organization: 'IIT Delhi' }).expect(200);

    await u.device.post(`${OCC}/org-email/send`).set(bearer(u.accessToken)).send({ orgEmail: 'Student@iitd.ac.in' }).expect(200);
    expect(mocks.verifyEmail.mock.calls.at(-1)?.[0]).toBe('student@iitd.ac.in');

    const res = await u.device.post(`${OCC}/org-email/verify`).set(bearer(u.accessToken)).send({ code: lastEmailCode(mocks.verifyEmail) }).expect(200);
    expect(res.body.data.occupation).toMatchObject({ level: 2, orgEmail: 'student@iitd.ac.in' });
    expect(await levelOf(u)).toBe(2);

    const status = await u.device.get(OCC).set(bearer(u.accessToken)).expect(200);
    expect(status.body.data.requests[0]).toMatchObject({ method: 'org_email', status: 'approved' });
  });

  it('a wrong code does not verify; five wrong codes burn it', async () => {
    const u = await registerVerifiedUser();
    await declare(u).expect(200);
    await u.device.post(`${OCC}/org-email/send`).set(bearer(u.accessToken)).send({ orgEmail: 'me@acme.com' }).expect(200);
    const real = lastEmailCode(mocks.verifyEmail);
    const wrong = real === '000000' ? '111111' : '000000';

    for (let i = 0; i < 5; i += 1) {
      const r = await u.device.post(`${OCC}/org-email/verify`).set(bearer(u.accessToken)).send({ code: wrong }).expect(400);
      expect(r.body.error.code).toBe('OTP_INVALID');
    }
    const burned = await u.device.post(`${OCC}/org-email/verify`).set(bearer(u.accessToken)).send({ code: real });
    expect(burned.status).toBeGreaterThanOrEqual(400);
    expect(await levelOf(u)).toBe(1);
  });

  it('the code cannot be redeemed for a different address, or by a different user', async () => {
    const a = await registerVerifiedUser();
    const b = await registerVerifiedUser();
    await declare(a).expect(200);
    await declare(b).expect(200);
    await a.device.post(`${OCC}/org-email/send`).set(bearer(a.accessToken)).send({ orgEmail: 'a@acme.com' }).expect(200);
    const aCode = lastEmailCode(mocks.verifyEmail);

    await b.device.post(`${OCC}/org-email/send`).set(bearer(b.accessToken)).send({ orgEmail: 'b@acme.com' }).expect(200);
    if (aCode !== lastEmailCode(mocks.verifyEmail)) {
      await b.device.post(`${OCC}/org-email/verify`).set(bearer(b.accessToken)).send({ code: aCode }).expect(400);
    }
    expect(await levelOf(b)).toBe(1);
  });

  it('refuses verify with no pending request', async () => {
    const u = await registerVerifiedUser();
    await declare(u).expect(200);
    const res = await u.device.post(`${OCC}/org-email/verify`).set(bearer(u.accessToken)).send({ code: '123456' }).expect(400);
    expect(res.body.error.code).toBe('NO_PENDING_REQUEST');
  });

  it('one organisation email can back only one account', async () => {
    const a = await registerVerifiedUser();
    await declare(a).expect(200);
    await verifyOrgEmail(a, 'shared@acme.com').then((r) => expect(r.status).toBe(200));

    const b = await registerVerifiedUser();
    await declare(b).expect(200);
    const res = await b.device.post(`${OCC}/org-email/send`).set(bearer(b.accessToken)).send({ orgEmail: 'shared@acme.com' }).expect(409);
    expect(res.body.error.code).toBe('ORG_EMAIL_IN_USE');
  });

  it('the database enforces it too, closing the race between two simultaneous verifications', async () => {
    const a = await registerVerifiedUser();
    const b = await registerVerifiedUser();
    const set = { 'occupation.orgEmail': 'race@acme.com', 'occupation.verificationLevel': 2 };
    await UserModel.updateOne({ _id: a.userId }, { $set: set });
    await expect(UserModel.updateOne({ _id: b.userId }, { $set: set })).rejects.toMatchObject({ code: 11000 });
  });

  it('is idempotent once verified', async () => {
    const u = await registerVerifiedUser();
    await declare(u).expect(200);
    await verifyOrgEmail(u, 'me@acme.com');
    const res = await u.device.post(`${OCC}/org-email/send`).set(bearer(u.accessToken)).send({ orgEmail: 'other@acme.com' }).expect(409);
    expect(res.body.error.code).toBe('ALREADY_VERIFIED');
  });

  it('asking again before verifying retargets the single pending request', async () => {
    const u = await registerVerifiedUser();
    await declare(u).expect(200);
    await u.device.post(`${OCC}/org-email/send`).set(bearer(u.accessToken)).send({ orgEmail: 'first@acme.com' }).expect(200);
    await redis.del(...(await redis.keys('otp:cd:*')));
    await u.device.post(`${OCC}/org-email/send`).set(bearer(u.accessToken)).send({ orgEmail: 'second@acme.com' }).expect(200);
    const pending = await OccupationVerificationModel.find({ userId: u.userId, status: OccupationRequestStatus.PENDING });
    expect(pending).toHaveLength(1);
    expect(pending[0]?.orgEmail).toBe('second@acme.com');
  });
});

describe('changing the declared organisation', () => {
  it('voids level 2 verification, because the proof was for the old organisation', async () => {
    const u = await registerVerifiedUser();
    await declare(u).expect(200);
    await verifyOrgEmail(u, 'me@acme.com');
    expect(await levelOf(u)).toBe(2);

    const res = await declare(u, { organization: 'Globex Inc' }).expect(200);
    expect(res.body.data.occupation).toMatchObject({ level: 1, organization: 'Globex Inc' });
    const user = await UserModel.findById(u.userId);
    expect(user?.occupation.orgEmail).toBeUndefined();
    expect(user?.occupation.verifiedAt).toBeUndefined();
  });

  it('keeps the level when only the title (or the spelling/case of the same organisation) changes', async () => {
    const u = await registerVerifiedUser();
    await declare(u).expect(200);
    await verifyOrgEmail(u, 'me@acme.com');
    await declare(u, { organization: '  ACME   corp ', title: 'Senior Engineer' }).expect(200);
    expect(await levelOf(u)).toBe(2);
  });

  it('cancels documents that were awaiting review for the old organisation', async () => {
    const u = await registerVerifiedUser();
    await declare(u).expect(200);
    await verifyOrgEmail(u, 'me@acme.com');
    await u.device.post(`${OCC}/documents`).set(bearer(u.accessToken)).send({ documentType: 'offer_letter', documentUrl: DOC }).expect(201);
    await declare(u, { organization: 'Globex Inc' }).expect(200);
    expect(await OccupationVerificationModel.countDocuments({ userId: u.userId, status: OccupationRequestStatus.PENDING })).toBe(0);
  });
});

describe('level 3: document review', () => {
  const submit = (u: RegisteredUser, body: Record<string, unknown> = {}) =>
    u.device.post(`${OCC}/documents`).set(bearer(u.accessToken)).send({ documentType: 'student_id', documentUrl: DOC, note: 'Spring 2026', ...body });

  it('requires a declaration first', async () => {
    const u = await registerVerifiedUser();
    const res = await submit(u).expect(400);
    expect(res.body.error.code).toBe('OCCUPATION_NOT_DECLARED');
  });

  it('only accepts https links on the allowlisted storage host', async () => {
    const u = await registerVerifiedUser();
    await declare(u).expect(200);
    await submit(u, { documentUrl: 'https://evil.example.com/steal.pdf' }).expect(422);
    await submit(u, { documentUrl: 'http://res.cloudinary.com/x.jpg' }).expect(422);
    await submit(u, { documentUrl: 'https://user:pass@res.cloudinary.com/x.jpg' }).expect(422);
    await submit(u, { documentUrl: 'https://res.cloudinary.com.evil.example/x.jpg' }).expect(422);
    await submit(u, { documentUrl: 'javascript:alert(1)' }).expect(422);
    await submit(u, { documentType: 'selfie' }).expect(422);
    expect(await OccupationVerificationModel.countDocuments({})).toBe(0);
  });

  it('creates a pending request; a second pending one is refused; cancelling frees the slot', async () => {
    const u = await registerVerifiedUser();
    await declare(u).expect(200);
    const first = await submit(u).expect(201);
    expect(first.body.data.request).toMatchObject({ method: 'document', status: 'pending', requestedLevel: 3, organization: 'Acme Corp' });

    const dup = await submit(u).expect(409);
    expect(dup.body.error.code).toBe('REQUEST_ALREADY_PENDING');

    await u.device.delete(`${OCC}/requests/${first.body.data.request.id}`).set(bearer(u.accessToken)).expect(200);
    await submit(u).expect(201);
    expect(await levelOf(u)).toBe(1); // submitting alone proves nothing
  });

  it("another user can't cancel or see someone else's request", async () => {
    const a = await registerVerifiedUser();
    const b = await registerVerifiedUser();
    await declare(a).expect(200);
    const sub = await submit(a).expect(201);
    const res = await b.device.delete(`${OCC}/requests/${sub.body.data.request.id}`).set(bearer(b.accessToken)).expect(404);
    expect(res.body.error.code).toBe('REQUEST_NOT_FOUND');
    const status = await b.device.get(OCC).set(bearer(b.accessToken)).expect(200);
    expect(status.body.data.requests).toEqual([]);
  });

  describe('admin review', () => {
    async function pendingRequest() {
      const u = await registerVerifiedUser();
      await declare(u).expect(200);
      const sub = await submit(u).expect(201);
      return { u, id: sub.body.data.request.id as string, admin: await createAdmin() };
    }

    it('is closed to everyone but admins', async () => {
      const { u, id } = await pendingRequest();
      await request(app).get(ADMIN).expect(401);
      await u.device.get(ADMIN).set(bearer(u.accessToken)).expect(403);
      await u.device.post(`${ADMIN}/${id}/approve`).set(bearer(u.accessToken)).send({}).expect(403); // can't approve yourself
      expect(await levelOf(u)).toBe(1);
    });

    it('lists the queue (oldest first) with filters and pagination', async () => {
      const first = await pendingRequest();
      const second = await pendingRequest();
      const res = await request(app).get(ADMIN).query({ status: 'pending', limit: 1 }).set(bearer(second.admin.accessToken)).expect(200);
      expect(res.body.data).toMatchObject({ total: 2, page: 1, limit: 1 });
      expect(res.body.data.items[0].id).toBe(first.id);

      const page2 = await request(app).get(ADMIN).query({ status: 'pending', limit: 1, page: 2 }).set(bearer(second.admin.accessToken)).expect(200);
      expect(page2.body.data.items[0].id).toBe(second.id);

      const none = await request(app).get(ADMIN).query({ status: 'approved' }).set(bearer(second.admin.accessToken)).expect(200);
      expect(none.body.data.items).toEqual([]);
      await request(app).get(ADMIN).query({ status: 'bogus' }).set(bearer(second.admin.accessToken)).expect(422);
    });

    it('approving grants level 3 and records who decided', async () => {
      const { u, id, admin } = await pendingRequest();
      const res = await request(app).post(`${ADMIN}/${id}/approve`).set(bearer(admin.accessToken)).send({ note: 'ID matches' }).expect(200);
      expect(res.body.data.request).toMatchObject({ status: 'approved', reviewedBy: admin.userId, reviewNote: 'ID matches' });
      expect(await levelOf(u)).toBe(3);
      const status = await u.device.get(OCC).set(bearer(u.accessToken)).expect(200);
      expect(status.body.data.occupation.level).toBe(3);
    });

    it('rejecting needs a reason, leaves the level alone and lets the user try again', async () => {
      const { u, id, admin } = await pendingRequest();
      await request(app).post(`${ADMIN}/${id}/reject`).set(bearer(admin.accessToken)).send({}).expect(422);
      await request(app).post(`${ADMIN}/${id}/reject`).set(bearer(admin.accessToken)).send({ reason: 'no' }).expect(422);

      const res = await request(app).post(`${ADMIN}/${id}/reject`).set(bearer(admin.accessToken)).send({ reason: 'Photo is unreadable' }).expect(200);
      expect(res.body.data.request).toMatchObject({ status: 'rejected', rejectionReason: 'Photo is unreadable' });
      expect(await levelOf(u)).toBe(1);
      await submit(u).expect(201);
    });

    it('a request can be decided only once, even by two admins at the same time', async () => {
      const { u, id, admin } = await pendingRequest();
      const other = await createAdmin();
      const results = await Promise.all([
        request(app).post(`${ADMIN}/${id}/approve`).set(bearer(admin.accessToken)).send({}),
        request(app).post(`${ADMIN}/${id}/reject`).set(bearer(other.accessToken)).send({ reason: 'Looks forged' }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      const decided = await OccupationVerificationModel.findById(id);
      expect(['approved', 'rejected']).toContain(decided?.status);
      expect(await levelOf(u)).toBe(decided?.status === 'approved' ? 3 : 1);

      const again = await request(app).post(`${ADMIN}/${id}/approve`).set(bearer(admin.accessToken)).send({}).expect(409);
      expect(again.body.error.code).toBe('REQUEST_NOT_PENDING');
    });

    it('an admin cannot review their own request', async () => {
      const admin = await createAdmin();
      await request(app).put(`${OCC}/declaration`).set(bearer(admin.accessToken)).send({ type: 'professional', organization: 'Acme Corp' }).expect(200);
      const sub = await request(app).post(`${OCC}/documents`).set(bearer(admin.accessToken)).send({ documentType: 'employment_letter', documentUrl: DOC }).expect(201);
      const res = await request(app).post(`${ADMIN}/${sub.body.data.request.id}/approve`).set(bearer(admin.accessToken)).send({}).expect(403);
      expect(res.body.error.code).toBe('SELF_REVIEW_FORBIDDEN');
      await request(app).post(`${ADMIN}/${sub.body.data.request.id}/reject`).set(bearer(admin.accessToken)).send({ reason: 'my own doc' }).expect(403);
    });

    it('refuses a stale request: the user changed organisation after submitting', async () => {
      const { u, id, admin } = await pendingRequest();
      await UserModel.updateOne({ _id: u.userId }, { 'occupation.organization': 'Initech' }); // changed without going through declare()
      const res = await request(app).post(`${ADMIN}/${id}/approve`).set(bearer(admin.accessToken)).send({}).expect(409);
      expect(res.body.error.code).toBe('REQUEST_STALE');
      expect(await levelOf(u)).toBe(1);
    });

    it('org-email requests are automatic and cannot be approved by hand', async () => {
      const u = await registerVerifiedUser();
      await declare(u).expect(200);
      await verifyOrgEmail(u, 'me@acme.com');
      const admin = await createAdmin();
      const req = await OccupationVerificationModel.findOne({ userId: u.userId });
      const res = await request(app).post(`${ADMIN}/${req?._id}/approve`).set(bearer(admin.accessToken)).send({}).expect(400);
      expect(res.body.error.code).toBe('METHOD_NOT_REVIEWABLE');
    });

    it('404s for unknown requests and validates ids', async () => {
      const admin = await createAdmin();
      await request(app).get(`${ADMIN}/${'a'.repeat(24)}`).set(bearer(admin.accessToken)).expect(404);
      await request(app).get(`${ADMIN}/not-an-id`).set(bearer(admin.accessToken)).expect(422);
    });
  });

  it('levels only ever go up through approvals: a level-2 user approved for documents reaches 3, never back down', async () => {
    const u = await registerVerifiedUser();
    await declare(u).expect(200);
    await verifyOrgEmail(u, 'me@acme.com');
    const sub = await submit(u).expect(201);
    const admin = await createAdmin();
    await request(app).post(`${ADMIN}/${sub.body.data.request.id}/approve`).set(bearer(admin.accessToken)).send({}).expect(200);
    expect(await levelOf(u)).toBe(3);

    await declare(u, { title: 'Staff Engineer' }).expect(200); // same organisation
    expect(await levelOf(u)).toBe(3);
    const user = await UserModel.findById(u.userId);
    expect(user?.occupation.orgEmail).toBe('me@acme.com');
  });
});
