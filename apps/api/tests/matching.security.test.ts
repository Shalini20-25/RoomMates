import request from 'supertest';
import { ProfileModel } from '@/modules/profile/profile.model';
import { UserModel } from '@/modules/users/user.model';
import { BASE, app, bearer, createAdmin, newDevice, registerVerifiedUser } from './helpers';
import { MATCHES, detailAs, discoverAs, newId, seed } from './matchHelpers';

describe('authentication and account gates', () => {
  const routes = [`${MATCHES}/discover`, `${MATCHES}/eligibility`, `${MATCHES}/${newId()}`];

  it.each(routes.map((r) => [r]))('GET %s needs a token', async (path) => {
    const res = await request(app).get(path).expect(401);
    expect(res.body.error.code).toBe('TOKEN_MISSING');
  });

  it.each(routes.map((r) => [r]))('GET %s rejects garbage, forged and alg=none tokens', async (path) => {
    await request(app).get(path).set(bearer('garbage')).expect(401);
    await request(app).get(path).set(bearer('eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.')).expect(401);
    await request(app).get(path).set('Authorization', 'Basic abc').expect(401);
  });

  it('a revoked session stops working immediately', async () => {
    const u = await registerVerifiedUser();
    await u.device.post(`${BASE}/logout`).set(bearer(u.accessToken)).expect(200);
    const res = await request(app).get(`${MATCHES}/discover`).set(bearer(u.accessToken)).expect(401);
    expect(res.body.error.code).toBe('SESSION_REVOKED');
  });

  it('an unverified email is refused before any matching rule runs', async () => {
    const v = await seed({ user: { emailVerifiedAt: undefined } });
    for (const path of routes) {
      const res = await request(app).get(path).set(bearer(v.accessToken)).expect(403);
      expect(res.body.error.code).toBe('EMAIL_NOT_VERIFIED');
    }
  });

  it('a suspended viewer with a still-valid token is refused', async () => {
    const v = await seed();
    await seed();
    await UserModel.updateOne({ _id: v.userId }, { status: 'suspended' });
    const res = await discoverAs(v).expect(403);
    expect(res.body.error.code).toBe('ACCOUNT_SUSPENDED');
  });

  it('an admin gets no special view: without a profile they are not eligible like anyone else', async () => {
    const admin = await createAdmin();
    await seed();
    const res = await discoverAs(admin).expect(403);
    expect(res.body.error.code).toBe('MATCHING_NOT_ELIGIBLE');
  });
});

describe('the caller is always the session, never a parameter', () => {
  it('ignores a viewer id smuggled in the query string or headers', async () => {
    const a = await seed({ profile: { city: 'Delhi' } });
    const b = await seed({ profile: { city: 'Pune' } });
    const inDelhi = await seed({ profile: { city: 'Delhi' } });
    const inPune = await seed({ profile: { city: 'Pune' } });

    const res = await request(app).get(`${MATCHES}/discover`).query({ userId: b.userId, viewerId: b.userId, viewer: b.userId }).set(bearer(a.accessToken)).set('X-User-Id', b.userId).expect(200);
    const ids = res.body.data.items.map((i: { identity: { userId: string } }) => i.identity.userId);
    expect(ids).toEqual([inDelhi.userId]);
    expect(ids).not.toContain(inPune.userId);
  });

  it('cannot be used to look at a profile as someone else', async () => {
    const a = await seed();
    const b = await seed();
    const res = await request(app).get(`${MATCHES}/${b.userId}`).query({ viewerId: a.userId }).set(bearer(b.accessToken));
    expect(res.status).toBe(404); // b asking about b
  });
});

describe('hostile input', () => {
  it('operators and arrays in query parameters are refused, not interpreted', async () => {
    const v = await seed();
    await seed();
    for (const q of ['city[$ne]=x', 'city[$regex]=.*', 'limit[$gt]=0', 'minScore[$gte]=0', 'page[]=1&page[]=2', 'city[]=a&city[]=b', 'limit=1&limit=2']) {
      const res = await request(app).get(`${MATCHES}/discover?${q}`).set(bearer(v.accessToken));
      expect(res.status).toBe(422);
    }
  });

  it('a regex-looking city is just text and matches nothing', async () => {
    const v = await seed();
    await seed();
    const res = await discoverAs(v, { city: '.*' }).expect(200);
    expect(res.body.data.total).toBe(0);
  });

  it('operator-shaped ids in the path never reach the database', async () => {
    const v = await seed();
    for (const bad of ['%7B%22%24ne%22%3Anull%7D', '$ne', '..%2F..%2Fetc', '%00', 'null', 'undefined', 'admin']) {
      const res = await request(app).get(`${MATCHES}/${bad}`).set(bearer(v.accessToken));
      expect([404, 422]).toContain(res.status);
      expect(res.body.data).toBeUndefined();
    }
  });

  it('unknown query parameters are ignored and cannot widen the search', async () => {
    const v = await seed();
    await seed({ profile: { city: 'Mumbai' } });
    const res = await discoverAs(v, { includeSuspended: 'true', includeIncomplete: 1, admin: true, all: 1, poolLimit: 100000 }).expect(200);
    expect(res.body.data.total).toBe(0);
  });

  it('only GET is accepted', async () => {
    const v = await seed();
    for (const method of ['post', 'put', 'patch', 'delete'] as const) {
      const res = await request(app)[method](`${MATCHES}/discover`).set(bearer(v.accessToken)).send({});
      expect(res.status).toBe(404);
    }
  });
});

describe('abuse limits', () => {
  it('limits discovery to 120 requests an hour per user, without affecting other users', async () => {
    const v = await seed();
    for (let i = 0; i < 120; i += 1) await discoverAs(v).expect(200);
    const blocked = await discoverAs(v).expect(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
    expect(blocked.headers['retry-after']).toBeDefined();

    const other = await seed();
    await discoverAs(other).expect(200);
  });

  it('limits match-detail lookups to 200 an hour per user, so ids cannot be probed at scale', async () => {
    const v = await seed();
    for (let i = 0; i < 200; i += 1) await detailAs(v, newId()).expect(404);
    const blocked = await detailAs(v, newId()).expect(429);
    expect(blocked.body.error.code).toBe('RATE_LIMITED');
  });

  it('discovery and detail have separate budgets', async () => {
    const v = await seed();
    for (let i = 0; i < 120; i += 1) await discoverAs(v).expect(200);
    await discoverAs(v).expect(429);
    await detailAs(v, newId()).expect(404);
  });

  it('a limited user is limited by account, not by device', async () => {
    const v = await seed();
    for (let i = 0; i < 120; i += 1) await discoverAs(v).expect(200);
    await request(app).get(`${MATCHES}/discover`).set(bearer(v.accessToken)).set('X-Forwarded-For', '203.0.113.9').expect(429);
  });
});

describe('state changes take effect immediately', () => {
  it('a viewer who deletes their profile is locked out of matching on the next request', async () => {
    const v = await seed();
    await seed();
    await discoverAs(v).expect(200);
    await ProfileModel.deleteOne({ userId: v.userId });
    const res = await discoverAs(v).expect(403);
    expect(res.body.error.details).toEqual({ blockers: ['create_profile'] });
  });

  it('someone who gets suspended disappears from everyone else’s results', async () => {
    const a = await seed();
    const b = await seed();
    expect((await discoverAs(a).expect(200)).body.data.total).toBe(1);
    await UserModel.updateOne({ _id: b.userId }, { status: 'suspended' });
    expect((await discoverAs(a).expect(200)).body.data.total).toBe(0);
    await detailAs(a, b.userId).expect(404);
  });

  it('the same user on two devices gets the same results', async () => {
    const v = await registerVerifiedUser();
    expect(v.userId).toBeTruthy();
    const d2 = newDevice();
    const login = await d2.post(`${BASE}/login`).send({ identifier: v.data.email, password: v.data.password }).expect(200);
    const res = await d2.get(`${MATCHES}/eligibility`).set(bearer(login.body.data.accessToken)).expect(200);
    expect(res.body.data).toEqual({ eligible: false, blockers: ['create_profile'] });
  });
});
