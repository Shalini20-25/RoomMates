# RoomMates

RoomMates is a roommate matching platform designed to help people find compatible roommates when moving to a new city. The platform focuses on lifestyle compatibility, housing preferences, occupation verification, safety, and mutual matching.

## Current Progress

### Completed

- Phase 1: Authentication Foundation
- Phase 2: Email & Phone Verification
- Phase 3: OAuth, Occupation Verification, Admin Controls, Audit Logging

### In Progress

- Phase 4: User Profiles & Onboarding
- Phase 5: Matching Engine
- Phase 6: Mutual Match & Chat System

## Tech Stack

- Node.js
- TypeScript
- Express
- MongoDB
- Redis
- JWT Authentication
- Jest Testing

## Security Highlights

- Refresh token rotation
- Session reuse detection
- CSRF protection
- PKCE OAuth flow
- Occupation verification
- Role-based administration
- Append-only audit logs

## Project Vision

The goal of RoomMates is to provide a trustworthy roommate-finding platform where users can discover compatible roommates based on lifestyle, budget, habits, occupation, and location preferences while maintaining strong privacy and security standards.




# RoomMates: Auth Module (Phases 1-3)

    docker compose up -d                 # mongo + redis
    cd apps/api && cp ../../.env.example .env && npm install --legacy-peer-deps
    npm run dev                          # http://localhost:4000/health
    npm test                             # Jest + Supertest, 219 tests
    npm run typecheck                    # src + tests
    npm run admin:promote -- you@example.com   # create the first admin

## What's here
Password auth, email OTP, phone OTP, sessions (rotation + reuse detection), Google/GitHub OAuth,
occupation verification (levels 0-3), admin controls, and an append-only audit log.

## API map (base `/api/v1`)
| Area | Routes |
|---|---|
| Auth | `/auth/signup, verify-email, resend-email-otp, login, refresh, logout, logout-all, forgot-password, reset-password, change-password, me, sessions, phone/*` |
| OAuth | `GET /auth/oauth/:provider` (start), `GET /auth/oauth/:provider/callback`, `POST /auth/oauth/:provider/link`, `DELETE /auth/oauth/:provider`, `GET /auth/oauth/accounts`, `POST /auth/oauth/link/confirm`, `POST /auth/oauth/link/resend` |
| Occupation | `GET /occupation`, `PUT /occupation/declaration`, `POST /occupation/org-email/send, verify`, `POST /occupation/documents`, `DELETE /occupation/requests/:id` |
| Admin | `GET /admin/users`, `GET /admin/users/:id`, `POST /admin/users/:id/suspend, unsuspend, restore, force-logout`, `GET /admin/audit-logs`, `GET /admin/occupation-requests`, `POST /admin/occupation-requests/:id/approve, reject` |

## OAuth flow (frontend contract)
1. Navigate the browser to `{API}/api/v1/auth/oauth/google` (or `github`).
2. The callback redirects to `{CLIENT_URL}/oauth/callback?status=...`:
   - `success` (`&new=1` for a new user): refresh cookie is set; call `POST /auth/refresh` to get the access token.
   - `link_required`: an account with that email already exists. `#ticket=...&email=a***@x.com` is in the URL fragment;
     the owner is emailed a code. Call `POST /auth/oauth/link/confirm {ticket, code}`.
   - `linked`: provider linked to the logged-in user.
   - `error&code=OAUTH_...`: show a message for the code.
3. To link from settings: `POST /auth/oauth/:provider/link` (Bearer) returns `{authorizationUrl}`; navigate to it.

## Security notes
- Tests run against an in-memory MongoDB. Offline: set `MONGOMS_SYSTEM_BINARY=/path/to/mongod`.
- TypeScript is pinned to 5.9 (ts-jest does not support TypeScript 7 yet).
- Give the production DB user insert/find only on `auditlogs`, so the append-only guarantee survives app compromise.
- The `oauthAccounts` and `occupation.orgEmail` indexes are now unique. Existing databases need `syncIndexes` after dedupe.
