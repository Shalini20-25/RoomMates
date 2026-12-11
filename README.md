# RoomMates: Auth, Profile & Onboarding (Phases 1-4)

    docker compose up -d                 # mongo + redis
    cd apps/api && cp ../../.env.example .env && npm install --legacy-peer-deps
    npm run dev                          # http://localhost:4000/health
    npm test                             # Jest + Supertest, 494 tests
    npm run typecheck                    # src + tests
    npm run admin:promote -- you@example.com   # create the first admin
npm run db:sync-indexes              # dry run: shows index changes (add -- --apply to make them)

## What's here
Password auth, email OTP, phone OTP, sessions (rotation + reuse detection), Google/GitHub OAuth,
occupation verification (levels 0-3), admin controls, an append-only audit log, and (Phase 4) roommate
profiles with completion scoring and onboarding tracking.

## API map (base `/api/v1`)
| Area | Routes |
|---|---|
| Auth | `/auth/signup, verify-email, resend-email-otp, login, refresh, logout, logout-all, forgot-password, reset-password, change-password, me, sessions, phone/*` |
| OAuth | `GET /auth/oauth/:provider` (start), `GET /auth/oauth/:provider/callback`, `POST /auth/oauth/:provider/link`, `DELETE /auth/oauth/:provider`, `GET /auth/oauth/accounts`, `POST /auth/oauth/link/confirm`, `POST /auth/oauth/link/resend` |
| Occupation | `GET /occupation`, `PUT /occupation/declaration`, `POST /occupation/org-email/send, verify`, `POST /occupation/documents`, `DELETE /occupation/requests/:id` |
| Profile | `POST /profile`, `GET /profile/me`, `PATCH /profile`, `DELETE /profile`, `GET /profile/completion` |
| Onboarding | `GET /onboarding/status` |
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

## Profile & onboarding (Phase 4)

**User = identity, Profile = discovery data.** They are separate collections linked by `profile.userId`
(unique: one user, one profile). The profile holds no email, phone or credentials, and deleting it never
touches the account.

Every profile route acts on the caller's own profile, taken from the session. There is no `:id` in any route,
so another user's profile cannot be addressed. Writes are rate limited per user.

| Section | Fields |
|---|---|
| Basic | firstName, lastName, displayName, dateOfBirth, gender, city, state, country, bio, profilePhotoUrl |
| Lifestyle | sleepSchedule, wakeupSchedule, cleanlinessLevel, smoker, drinker, petsFriendly, vegetarian, nonVegetarian, vegan, cookingFrequency |
| Housing | budgetMin, budgetMax, preferredLocations (max 10), moveInDate |
| Professional | occupation, company, college, workMode (`onsite`/`hybrid`/`remote`) |
| Preferences | roommateGenderPreference, preferredAgeMin, preferredAgeMax |

- `POST /profile` needs only `firstName`, `lastName`, `dateOfBirth`; fill the rest with `PATCH /profile` (partial; `null` clears an optional field).
- Unknown fields are rejected with 422 (`userId`, `completionScore`, `isComplete`, `revision`... can never be set by a client).
- Validation: age 18-100; budget `0 <= min <= max <= 1,000,000` (INR, whole numbers); move-in date no more than 30 days in the past and within 2 years ahead; bio 1-500 chars; strict enums; HTML, control characters and bidi-override characters are rejected or stripped; photo URL must be https on `PROFILE_PHOTO_HOSTS`; `nonVegetarian` cannot be combined with `vegetarian`/`vegan`.
- Cross-field rules are checked against the stored profile on `PATCH`, and updates use optimistic concurrency (`409 PROFILE_CONFLICT` if the profile changed underneath the request).
- `dateOfBirth` is returned only to its owner. Future endpoints that show a profile to others must expose `age` only.
- `DELETE /profile` is a hard delete of the profile only. A user can create a new one afterwards.
- Audit actions: `profile.created`, `profile.updated`, `profile.completed`, `profile.deleted`. They record field *names* and scores, never values.

### Completion score
Weights total exactly 100 (basic 35, lifestyle 25, housing 20, professional 10, preferences 10); see
`profile.completion.ts`. `GET /profile/completion` works before a profile exists and lists what is missing per section.
A profile is **complete** when score >= 80 **and** every essential item is present (gender, location, sleep schedule,
cleanliness, smoker, budget). The score and `isComplete` are stored on every write so discovery can query them.

### Onboarding
`GET /onboarding/status` is derived live from the User and Profile (never stored, so it can't drift):
`account_created`, `email_verified`, `phone_verified` (optional), `profile_started`, `profile_completed`, plus
`nextStep`, `percentComplete` and `requiredStepsComplete`. It needs a login but not a verified email, because it is
what tells an unverified user to verify.

### Indexes / deploy
`autoIndex` is off in production. Run `npm run db:sync-indexes` (dry run) and then `-- --apply` as a deploy step.
New in Phase 4: unique `profiles.userId`, plus `{isComplete, city, state}` and `{budgetMin, budgetMax}` for discovery.
