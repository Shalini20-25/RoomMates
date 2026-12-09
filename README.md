<<<<<<< HEAD
# RoomMates - Auth Module

    docker compose up -d                 # mongo + redis
    cd apps/api && cp ../../.env.example .env && npm install --legacy-peer-deps
    npm run dev                          # http://localhost:4000/health
    npm test                             # Jest + Supertest (in-memory Mongo, mocked Redis/email/SMS)
    npm run typecheck                    # src + tests

Notes
- `OTP_DEV_LOG=true` prints OTPs to the console and sends nothing (never honoured in production).
- Tests download a MongoDB binary on first run (mongodb-memory-server). Offline: set
  `MONGOMS_SYSTEM_BINARY=/path/to/mongod`.
- TypeScript is pinned to 5.9 because ts-jest does not support TypeScript 7 yet.

API base path: `/api/v1/auth`
=======
# RoomMates
>>>>>>> 82b7f170768fdd6d71dde1a4ddf782f4ba219efa
