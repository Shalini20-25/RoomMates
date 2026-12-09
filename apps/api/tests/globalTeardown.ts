import { rmSync } from 'node:fs';
import type { MongoMemoryServer } from 'mongodb-memory-server';
import { MONGO_URI_FILE } from './mongoUriFile';

export default async function globalTeardown(): Promise<void> {
  await (globalThis as { __MONGOD__?: MongoMemoryServer }).__MONGOD__?.stop();
  rmSync(MONGO_URI_FILE, { force: true });
}
