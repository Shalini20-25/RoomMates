/**
 * Usage:
 *   npm run db:sync-indexes            # dry run: prints what would change, changes nothing
 *   npm run db:sync-indexes -- --apply # creates missing indexes and drops ones no longer in the schemas
 *
 * Run it as a deploy step (autoIndex is off in production). Review the dry run first: a unique index
 * fails to build if existing data already contains duplicates.
 */
import { connectDb, disconnectDb } from '@/config/db';
import { redis } from '@/config/redis';
import { applyIndexSync, planIndexSync } from '@/config/indexes';

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  await connectDb();
  const plan = apply ? await applyIndexSync() : await planIndexSync();

  for (const p of plan) {
    console.log(`${p.model}: ${p.toCreate.length} to create, ${p.toDrop.length} to drop`);
    p.toCreate.forEach((i) => console.log(`  + ${i}`));
    p.toDrop.forEach((i) => console.log(`  - ${i}`));
  }
  console.log(apply ? '✔ Indexes synced.' : 'Dry run only. Re-run with --apply to make these changes.');
}

main()
  .catch((err: Error) => {
    console.error(`✖ ${err.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await disconnectDb();
    redis.disconnect();
  });
