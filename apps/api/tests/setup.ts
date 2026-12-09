import os from 'node:os';
import mongoose from 'mongoose';
import { disconnectDb } from '@/config/db';
import { env } from '@/config/env';
import { redis } from '@/config/redis';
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
    sendNewDeviceAlert: jest.fn().mockResolvedValue(undefined),
  },
}));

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
  jest.clearAllMocks();
  await redis.flushall();
  await Promise.all(Object.values(mongoose.connection.collections).map((c) => c.deleteMany({})));
});

afterAll(async () => {
  await disconnectDb();
});
