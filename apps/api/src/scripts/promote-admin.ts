/** Usage: npm run admin:promote -- user@example.com */
import { connectDb, disconnectDb } from '@/config/db';
import { redis } from '@/config/redis';
import { flushAudit } from '@/modules/audit/audit.service';
import { promoteToAdmin } from '@/modules/admin/admin.service';

async function main(): Promise<void> {
  const email = process.argv[2];
  if (!email) throw new Error('Usage: npm run admin:promote -- <email>');
  await connectDb();
  await promoteToAdmin(email);
  await flushAudit();
  console.log(`✔ ${email} is now an admin (their sessions were revoked; they must log in again).`);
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
