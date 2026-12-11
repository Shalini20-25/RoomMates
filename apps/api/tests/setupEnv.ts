import { readFileSync } from 'node:fs';
import { MONGO_URI_FILE } from './mongoUriFile';

// Runs before any module is imported, so src/config/env.ts validates against these values.
const worker = process.env.JEST_WORKER_ID ?? '1';
const mongoBase = readFileSync(MONGO_URI_FILE, 'utf8').trim();

Object.assign(process.env, {
  NODE_ENV: 'test',
  PORT: '0',
  CLIENT_URL: 'http://localhost:3000',
  MONGO_URI: `${mongoBase}/rm_test_${worker}`,
  REDIS_URL: 'redis://localhost:6379', // replaced by ioredis-mock in tests/setup.ts
  JWT_ACCESS_SECRET: 'test-access-secret-test-access-secret-0123456789',
  OTP_HMAC_SECRET: 'test-otp-hmac-secret-test-otp-hmac-0123456789',
  RESEND_API_KEY: 're_test',
  EMAIL_FROM: 'RoomMates <test@roommates.test>',
  MSG91_AUTH_KEY: 'test',
  MSG91_OTP_TEMPLATE_ID: 'test',
  API_PUBLIC_URL: 'http://localhost:4000',
  GOOGLE_CLIENT_ID: 'google-client-id',
  GOOGLE_CLIENT_SECRET: 'google-client-secret',
  GITHUB_CLIENT_ID: 'github-client-id',
  GITHUB_CLIENT_SECRET: 'github-client-secret',
  OCCUPATION_DOCUMENT_HOSTS: 'res.cloudinary.com',
  PROFILE_PHOTO_HOSTS: 'res.cloudinary.com',
  OTP_DEV_LOG: 'false', // deliver through the (mocked) providers so tests can read the codes
});
