import os from 'node:os';
import mongoose from 'mongoose';
import { disconnectDb } from '@/config/db';
import { env } from '@/config/env';
import { redis } from '@/config/redis';
import '@/modules/audit/audit-log.model';
import '@/modules/matching/match-candidate.model';
import '@/modules/profile/profile.model';
import { flushAudit } from '@/modules/audit/audit.service';
import '@/modules/auth/session.model';
import '@/modules/users/user.model';

jest.mock('@/config/redis', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const RedisMock = require('ioredis-mock');
  return { redis: new RedisMock() };
});

jest.mock('@/providers/email/email.provider', () => ({
  emailProvider: {
    sendVerificationOtp: jest.fn().mockResolvedValue(undefined),
    sendPasswordResetOtp: jest.fn().mockResolvedValue(undefined),
    sendOAuthLinkOtp: jest.fn().mockResolvedValue(undefined),
    sendNewDeviceAlert: jest.fn().mockResolvedValue(undefined),
  },
}));

// OAuth provider calls (token exchange, userinfo) go through axios; tests/oauthWorld.ts scripts the responses.
jest.mock('axios', () => {
  const fns = { get: jest.fn(), post: jest.fn(), isAxiosError: jest.fn().mockReturnValue(false) };
  return { __esModule: true, default: fns, ...fns };
});

jest.mock('@/providers/sms/sms.provider', () => ({
  smsProvider: { sendOtp: jest.fn().mockResolvedValue(undefined) },
}));

beforeAll(async () => {
  // Jest's VM sandbox breaks the driver's dynamic `import('os')`, which makes the server reject the
  // handshake. Supplying the os adapter explicitly avoids that; production uses connectDb() unchanged.
  mongoose.set('strictQuery', true);
  await mongoose.connect(env.MONGO_URI, { runtimeAdapters: { os } });
  await Promise.all(Object.values(mongoose.models).map((m) => m.init())); // make sure unique/partial indexes exist
});

beforeEach(async () => {
  await flushAudit(); // late audit writes from the previous test must not leak into this one
  jest.clearAllMocks();
  await redis.flushall();
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
});

afterAll(async () => {
  await flushAudit();
  await disconnectDb();
});
