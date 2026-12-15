import mongoose from 'mongoose';
// Importing the models registers them, so every collection is covered.
import '@/modules/audit/audit-log.model';
import '@/modules/auth/session.model';
import '@/modules/matching/match-candidate.model';
import '@/modules/occupation/occupation-verification.model';
import '@/modules/profile/profile.model';
import '@/modules/users/user.model';

export interface IndexPlan {
  model: string;
  toCreate: string[];
  toDrop: string[];
}

/** What `syncIndexes` WOULD change, per model. Read-only: safe to run against production. */
export async function planIndexSync(): Promise<IndexPlan[]> {
  const plans: IndexPlan[] = [];
  for (const model of Object.values(mongoose.models)) {
    const diff = await model.diffIndexes();
    plans.push({ model: model.modelName, toCreate: diff.toCreate.map((i) => JSON.stringify(i)), toDrop: diff.toDrop });
  }
  return plans;
}

/** Makes the database's indexes match the schemas (creates missing ones, drops ones the schemas no longer declare). */
export async function applyIndexSync(): Promise<IndexPlan[]> {
  const plan = await planIndexSync();
  for (const model of Object.values(mongoose.models)) await model.syncIndexes();
  return plan;
}
