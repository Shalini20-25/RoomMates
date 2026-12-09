# RoomMates - Authentication Service

A production-style authentication and session management backend for the RoomMates platform.

## Features

### Authentication
- Email OTP verification
- Phone OTP verification
- Username/email login
- Password reset flow
- Password change flow
- Secure account recovery

### Security
- Argon2id password hashing
- JWT access tokens
- Refresh token rotation
- Session theft detection
- Redis-backed token revocation
- Login rate limiting
- Account lockout protection
- Soft delete and account restoration

### Session Management
- Multi-device sessions
- Device tracking
- Session revocation
- Logout from all devices
- New device detection

### Verification
- Email verification
- Phone verification
- Occupation verification framework

### Testing
- 91 integration tests
- Jest + Supertest
- MongoDB Memory Server
- Mocked Redis, Email and SMS providers

---

## Tech Stack

- TypeScript
- Node.js
- Express
- MongoDB
- Redis
- Mongoose
- Argon2
- JWT
- Zod
- Jest
- Supertest

---

## Project Structure

```text
apps/api/src
├── config
├── core
├── middlewares
├── modules
│   ├── auth
│   └── users
├── providers
│   ├── email
│   └── sms
└── utils
```

---

## Local Setup

Start required services:

```bash
docker compose up -d
```

Install dependencies:

```bash
cd apps/api
npm install --legacy-peer-deps
```

Create environment file:

```bash
cp ../../.env.example .env
```

Run application:

```bash
npm run dev
```

Health Check:

```text
http://localhost:4000/health
```

---

## Available Scripts

```bash
npm run dev
npm run build
npm run typecheck
npm test
```

---

## Environment Variables

Configure values in:

```env
JWT_ACCESS_SECRET=
JWT_REFRESH_SECRET=
MONGO_URI=
REDIS_URL=
RESEND_API_KEY=
MSG91_AUTH_KEY=
```

Never commit real secrets to GitHub.

---

## API Base Path

```text
/api/v1/auth
```

---

## Current Status

✅ Phase 1 Completed

✅ Phase 2 Completed

✅ TypeScript Build Passing

✅ 91/91 Tests Passing

✅ GitHub Integrated

---

## Roadmap

### Phase 3
- Google OAuth
- GitHub OAuth
- Occupation Verification
- Admin User Management
- Audit Logs

### Future Modules
- User Profiles
- Listings
- Matching Engine
- Chat System
- Notifications