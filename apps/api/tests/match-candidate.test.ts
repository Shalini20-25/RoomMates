import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import mongoose, { Types } from 'mongoose';
import request from 'supertest';
import { SCORE_VERSION } from '@/modules/matching/matching.constants';
import { MatchCandidateModel, MatchCandidateStatus, pairKeyOf } from '@/modules/matching/match-candidate.model';
import { app, bearer } from './helpers';
import { MATCHES, detailAs, discoverAs, seed, seedMany } from './matchHelpers';

const rowsFor = (viewerId: string) => MatchCandidateModel.find({ userId: viewerId }).sort({ candidateUserId: 1 }).lean();

describe('impressions stored by discovery', () => {
  it('writes one row per candidate shown, with the score the viewer saw', async () => {
    const viewer = await seed();
    const a = await seed({ profile: { displayName: 'A' } });
    const b = await seed({ profile: { smoker: true, displayName: 'B' } });
    const res = await discoverAs(viewer).expect(200);
    const scores = new Map<string, number>(res.body.data.items.map((i: { identity: { userId: string }; matching: { compatibilityScore: number } }) => [i.identity.userId, i.matching.compatibilityScore]));

    const rows = await rowsFor(viewer.userId);
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.userId.toString()).toBe(viewer.userId);
      expect(r.status).toBe(MatchCandidateStatus.SUGGESTED);
      expect(r.score).toBe(scores.get(r.candidateUserId.toString()));
      expect(r.scoreVersion).toBe(SCORE_VERSION);
      expect(r.seenCount).toBe(1);
      expect(r.lastSource).toBe('discover');
      expect(r.firstSeenAt.getTime()).toBe(r.lastSeenAt.getTime());
      expect(r.decidedAt).toBeUndefined();
    }
    expect(rows.map((r) => r.candidateUserId.toString()).sort()).toEqual([a.userId, b.userId].sort());
    const withSmoker = rows.find((r) => r.candidateUserId.toString() === b.userId);
    expect(withSmoker?.categories).toMatchObject({ lifestyle: 85, housing: 100, preferences: 100, professional: 100 });
  });

  it('the pair key is the same in both directions, so a future mutual-match check is one indexed lookup', async () => {
    const open = { roommateGenderPreference: 'any', preferredAgeMin: 18, preferredAgeMax: 100 };
    const a = await seed({ profile: open });
    const b = await seed({ profile: open });
    await discoverAs(a).expect(200);
    await discoverAs(b).expect(200);

    const key = pairKeyOf(a.userId, b.userId);
    expect(pairKeyOf(b.userId, a.userId)).toBe(key);
    expect(key).toBe([a.userId, b.userId].sort().join(':'));
    const both = await MatchCandidateModel.find({ pairKey: key }).lean();
    expect(both).toHaveLength(2);
    expect(both.map((r) => `${r.userId}>${r.candidateUserId}`).sort()).toEqual([`${a.userId}>${b.userId}`, `${b.userId}>${a.userId}`].sort());
  });

  it('records only the page returned, not everything that was scored', async () => {
    const viewer = await seed();
    await seedMany(6);
    await discoverAs(viewer, { limit: 2, page: 2 }).expect(200);
    expect(await MatchCandidateModel.countDocuments({ userId: viewer.userId })).toBe(2);
  });

  it('writes nothing when there is nothing to show', async () => {
    const viewer = await seed();
    const spy = jest.spyOn(MatchCandidateModel, 'bulkWrite');
    await discoverAs(viewer).expect(200);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(await MatchCandidateModel.countDocuments({})).toBe(0);
  });

  it('is efficient: one bulk write per request, however many candidates are on the page', async () => {
    const viewer = await seed();
    await seedMany(25);
    const bulk = jest.spyOn(MatchCandidateModel, 'bulkWrite');
    const single = jest.spyOn(MatchCandidateModel, 'updateOne');
    const create = jest.spyOn(MatchCandidateModel, 'create');
    await discoverAs(viewer, { limit: 25 }).expect(200);
    expect(bulk).toHaveBeenCalledTimes(1);
    expect(single).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(bulk.mock.calls[0]?.[0]).toHaveLength(25);
    [bulk, single, create].forEach((s) => s.mockRestore());
    expect(await MatchCandidateModel.countDocuments({ userId: viewer.userId })).toBe(25);
  });

  it('seeing the same person again updates the row instead of adding one', async () => {
    const viewer = await seed();
    const cand = await seed();
    await discoverAs(viewer).expect(200);
    const first = await MatchCandidateModel.findOne({ userId: viewer.userId }).lean();
    await new Promise((r) => setTimeout(r, 15));
    await discoverAs(viewer).expect(200);
    await discoverAs(viewer).expect(200);

    expect(await MatchCandidateModel.countDocuments({ userId: viewer.userId })).toBe(1);
    const row = await MatchCandidateModel.findOne({ userId: viewer.userId }).lean();
    expect(row?._id.toString()).toBe(first?._id.toString());
    expect(row?.seenCount).toBe(3);
    expect(row?.firstSeenAt.getTime()).toBe(first?.firstSeenAt.getTime());
    expect(row!.lastSeenAt.getTime()).toBeGreaterThan(first!.lastSeenAt.getTime());
    expect(row?.candidateUserId.toString()).toBe(cand.userId);
  });

  it('refreshes the stored score when the underlying profiles change', async () => {
    const viewer = await seed();
    const cand = await seed();
    await discoverAs(viewer).expect(200);
    expect((await rowsFor(viewer.userId))[0]?.score).toBe(100);
    await mongoose.model('Profile').updateOne({ userId: cand.userId }, { $set: { smoker: true } });
    await discoverAs(viewer).expect(200);
    expect((await rowsFor(viewer.userId))[0]?.score).toBe(94);
  });

  it('match details record a view too, marked as coming from the detail endpoint', async () => {
    const viewer = await seed();
    const cand = await seed();
    await detailAs(viewer, cand.userId).expect(200);
    let row = await MatchCandidateModel.findOne({ userId: viewer.userId }).lean();
    expect(row).toMatchObject({ lastSource: 'detail', seenCount: 1, status: 'suggested' });
    await discoverAs(viewer).expect(200);
    row = await MatchCandidateModel.findOne({ userId: viewer.userId }).lean();
    expect(row).toMatchObject({ lastSource: 'discover', seenCount: 2 });
  });

  it('is never recorded for people who are not shown (hidden, ineligible, or yourself)', async () => {
    const viewer = await seed();
    const hidden = await seed({ user: { status: 'suspended' } });
    await detailAs(viewer, hidden.userId).expect(404);
    await detailAs(viewer, viewer.userId).expect(404);
    await discoverAs(viewer).expect(200);
    expect(await MatchCandidateModel.countDocuments({})).toBe(0);
  });

  it('concurrent requests never duplicate a row or fail', async () => {
    const viewer = await seed();
    await seedMany(8);
    const results = await Promise.all(Array.from({ length: 6 }, () => discoverAs(viewer, { limit: 50 })));
    expect(results.map((r) => r.status)).toEqual(Array(6).fill(200));
    const rows = await rowsFor(viewer.userId);
    expect(rows).toHaveLength(8);
    expect(new Set(rows.map((r) => r.candidateUserId.toString())).size).toBe(8);
    for (const r of rows) expect(r.seenCount).toBeGreaterThanOrEqual(1);
  });

  it('a storage failure is logged but never breaks browsing', async () => {
    const viewer = await seed();
    await seed();
    const logged = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const bulk = jest.spyOn(MatchCandidateModel, 'bulkWrite').mockRejectedValue(new Error('disk full') as never);
    const res = await discoverAs(viewer).expect(200);
    expect(res.body.data.total).toBe(1);
    expect(logged).toHaveBeenCalledWith('[matching] could not record impressions:', 'disk full');
    bulk.mockRestore();
    logged.mockRestore();
  });

  it('stores only ids, scores and counters: no profile content or personal data', async () => {
    const viewer = await seed();
    const cand = await seed({ profile: { bio: 'A very private bio sentence.', displayName: 'Zed B.' } });
    await discoverAs(viewer).expect(200);
    const raw = JSON.stringify(await MatchCandidateModel.collection.find({}).toArray());
    for (const secret of ['private bio', 'Zed B', 'Riya', 'Sharma', 'Delhi', cand.email, viewer.email, cand.phone]) expect(raw).not.toContain(secret);
  });
});

describe('ready for swipe features, without implementing them', () => {
  it('re-running discovery never overwrites a decision recorded later (status is insert-only)', async () => {
    const viewer = await seed();
    const cand = await seed();
    await discoverAs(viewer).expect(200);

    const decidedAt = new Date('2030-01-01T00:00:00Z');
    await MatchCandidateModel.updateOne({ userId: viewer.userId, candidateUserId: cand.userId }, { $set: { status: MatchCandidateStatus.LIKED, decidedAt } });
    await discoverAs(viewer).expect(200);
    await detailAs(viewer, cand.userId).expect(200);

    const row = await MatchCandidateModel.findOne({ userId: viewer.userId }).lean();
    expect(row?.status).toBe(MatchCandidateStatus.LIKED);
    expect(row?.decidedAt?.getTime()).toBe(decidedAt.getTime());
    expect(row?.seenCount).toBe(3);
  });

  it.each([MatchCandidateStatus.LIKED, MatchCandidateStatus.PASSED, MatchCandidateStatus.MATCHED])('the %s status is storable and survives re-discovery', async (status) => {
    const viewer = await seed();
    await seed();
    await discoverAs(viewer).expect(200);
    await MatchCandidateModel.updateOne({ userId: viewer.userId }, { $set: { status } });
    await discoverAs(viewer).expect(200);
    expect((await MatchCandidateModel.findOne({ userId: viewer.userId }))?.status).toBe(status);
  });

  it('there is no way to like, pass or match over HTTP yet', async () => {
    const viewer = await seed();
    const cand = await seed();
    const auth = bearer(viewer.accessToken);
    const attempts = [
      request(app).post(`${MATCHES}/${cand.userId}/like`), request(app).post(`${MATCHES}/${cand.userId}/pass`),
      request(app).post(`${MATCHES}/${cand.userId}/match`), request(app).put(`${MATCHES}/${cand.userId}`),
      request(app).post(`${MATCHES}/${cand.userId}`), request(app).patch(`${MATCHES}/${cand.userId}`), request(app).delete(`${MATCHES}/${cand.userId}`),
      request(app).post(`${MATCHES}/discover`), request(app).put(`${MATCHES}/discover`), request(app).delete(`${MATCHES}/discover`),
      request(app).get(`${MATCHES}/${cand.userId}/like`), request(app).get(`${MATCHES}/mutual`), request(app).get(`${MATCHES}/matches`),
    ];
    for (const a of attempts) {
      const res = await a.set(auth).send({ status: 'liked' });
      // 404: no such route. 422: the word was read as a user id and rejected. Either way, nothing exists to call.
      expect([404, 422]).toContain(res.status);
      expect(res.body.data).toBeUndefined();
    }
    expect(await MatchCandidateModel.countDocuments({ status: { $ne: 'suggested' } } as never)).toBe(0);
  });

  it('no code in the matching module ever writes a decision status', () => {
    const dir = join(__dirname, '../src/modules/matching');
    for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts') && f !== 'match-candidate.model.ts')) {
      const src = readFileSync(join(dir, file), 'utf8');
      expect(src).not.toMatch(/MatchCandidateStatus\.(LIKED|PASSED|MATCHED)/);
      expect(src).not.toMatch(/['"](liked|passed|matched)['"]/);
    }
  });
});

describe('the MatchCandidate model', () => {
  const doc = (userId: Types.ObjectId, candidateUserId: Types.ObjectId, extra: Record<string, unknown> = {}): never => ({
    userId, candidateUserId, pairKey: pairKeyOf(userId, candidateUserId), score: 50, scoreVersion: SCORE_VERSION,
    firstSeenAt: new Date(), lastSeenAt: new Date(), lastSource: 'discover', ...extra,
  }) as never;

  it('has the unique direction index and the lookup indexes', async () => {
    const idx = await MatchCandidateModel.collection.indexes();
    const byKey = (k: Record<string, number>) => idx.find((i) => JSON.stringify(i.key) === JSON.stringify(k));
    expect(byKey({ userId: 1, candidateUserId: 1 })).toMatchObject({ unique: true });
    expect(byKey({ pairKey: 1 })).toBeDefined();
    expect(byKey({ candidateUserId: 1, status: 1 })).toBeDefined();
    expect(byKey({ userId: 1, status: 1, lastSeenAt: -1 })).toBeDefined();
  });

  it('refuses a second row for the same direction, even when written around the application', async () => {
    const a = new Types.ObjectId();
    const b = new Types.ObjectId();
    await MatchCandidateModel.create(doc(a, b));
    await expect(MatchCandidateModel.create(doc(a, b))).rejects.toMatchObject({ code: 11000 });
    await expect(MatchCandidateModel.collection.insertOne(doc(a, b))).rejects.toMatchObject({ code: 11000 });
    await MatchCandidateModel.create(doc(b, a)); // the opposite direction is a different row
    expect(await MatchCandidateModel.countDocuments({})).toBe(2);
  });

  it('refuses to make someone their own candidate', async () => {
    const a = new Types.ObjectId();
    await expect(MatchCandidateModel.create(doc(a, a))).rejects.toThrow(/themselves/);
  });

  it('validates scores and statuses', async () => {
    const [a, b] = [new Types.ObjectId(), new Types.ObjectId()];
    await expect(MatchCandidateModel.create(doc(a, b, { score: 101 }))).rejects.toThrow(/score/);
    await expect(MatchCandidateModel.create(doc(a, b, { score: -1 }))).rejects.toThrow(/score/);
    await expect(MatchCandidateModel.create(doc(a, b, { status: 'maybe' }))).rejects.toThrow(/status/);
    await expect(MatchCandidateModel.create(doc(a, b, { lastSource: 'carrier-pigeon' }))).rejects.toThrow(/lastSource/);
    expect(await MatchCandidateModel.countDocuments({})).toBe(0);
  });

  it('defaults a new row to "suggested"', async () => {
    const row = await MatchCandidateModel.create(doc(new Types.ObjectId(), new Types.ObjectId()));
    expect(row.status).toBe('suggested');
    expect(row.seenCount).toBe(1);
  });
});
