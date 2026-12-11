import mongoose from 'mongoose';
import { applyIndexSync, planIndexSync } from '@/config/indexes';
import { ProfileModel } from '@/modules/profile/profile.model';

describe('index definitions and the sync tooling', () => {
  it('Profile has the unique userId index and the discovery indexes', async () => {
    const idx = await ProfileModel.collection.indexes();
    const byKey = (key: Record<string, number>) => idx.find((i) => JSON.stringify(i.key) === JSON.stringify(key));
    expect(byKey({ userId: 1 })).toMatchObject({ unique: true });
    expect(byKey({ isComplete: 1, city: 1, state: 1 })).toBeDefined();
    expect(byKey({ budgetMin: 1, budgetMax: 1 })).toBeDefined();
  });

  it('every registered model is covered by the sync plan, and the freshly built database needs no changes', async () => {
    const plan = await planIndexSync();
    expect(plan.map((p) => p.model).sort()).toEqual(Object.keys(mongoose.models).sort());
    expect(plan.map((p) => p.model)).toEqual(expect.arrayContaining(['Profile', 'User', 'Session', 'AuditLog', 'OccupationVerification']));
    for (const p of plan) expect({ model: p.model, toCreate: p.toCreate, toDrop: p.toDrop }).toEqual({ model: p.model, toCreate: [], toDrop: [] });
  });

  it('the plan is read-only, detects a missing index, and applying it repairs the database idempotently', async () => {
    await ProfileModel.collection.dropIndex('budgetMin_1_budgetMax_1');
    const profileOf = (plan: Awaited<ReturnType<typeof planIndexSync>>) => plan.find((p) => p.model === 'Profile')!;

    const dry = profileOf(await planIndexSync());
    expect(dry.toCreate).toHaveLength(1);
    expect(dry.toCreate[0]).toContain('budgetMin');
    expect(profileOf(await planIndexSync()).toCreate).toHaveLength(1); // planning changed nothing

    await applyIndexSync();
    expect(profileOf(await planIndexSync()).toCreate).toHaveLength(0);
    await applyIndexSync(); // running it again is harmless
    expect((await ProfileModel.collection.indexes()).some((i) => i.name === 'budgetMin_1_budgetMax_1')).toBe(true);
  });

  it('applying the sync keeps the uniqueness guarantees intact', async () => {
    await applyIndexSync();
    const idx = await ProfileModel.collection.indexes();
    expect(idx.find((i) => i.name === 'userId_1')).toMatchObject({ unique: true });
  });
});
