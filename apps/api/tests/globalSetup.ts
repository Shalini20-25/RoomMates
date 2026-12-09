import { writeFileSync } from 'node:fs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { MONGO_URI_FILE } from './mongoUriFile';

/**
 * One in-memory MongoDB for the whole run (each Jest worker uses its own database inside it).
 * The URI is handed to workers through a file because env changes made here aren't reliably
 * visible inside Jest's sandboxed test environments.
 * Offline / restricted network: point MONGOMS_SYSTEM_BINARY at a local `mongod`.
 */
export default async function globalSetup(): Promise<void> {
  const mongod = await MongoMemoryServer.create();
  (globalThis as { __MONGOD__?: MongoMemoryServer }).__MONGOD__ = mongod;
  writeFileSync(MONGO_URI_FILE, mongod.getUri().replace(/\/$/, ''));
}
