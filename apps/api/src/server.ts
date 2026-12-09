import { createApp } from '@/app';
import { connectDb, disconnectDb } from '@/config/db';
import { env } from '@/config/env';
import { redis } from '@/config/redis';
import { registerAuthListeners } from '@/modules/auth/auth.listeners';

async function main(): Promise<void> {
  await connectDb();
  registerAuthListeners();

  const server = createApp().listen(env.PORT, () => console.log(`[api] listening on :${env.PORT} (${env.NODE_ENV})`));

  const shutdown = (signal: string) => {
    console.log(`[api] ${signal} received, shutting down`);
    server.close(async () => {
      await disconnectDb();
      redis.disconnect();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('[api] failed to start', err);
  process.exit(1);
});
