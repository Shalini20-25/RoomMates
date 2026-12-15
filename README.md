# RoomMates: Auth, Profile, Onboarding & Matching (Phases 1-5)
## Project Statistics

Current Backend Modules:

- Authentication
- OAuth
- Occupation Verification
- Profile Management
- Onboarding
- Matching Engine
- Admin Controls
- Audit Logging

Quality Status:

- 894 Automated Tests Passing
- Strict TypeScript
- MongoDB Index Validation
- Secure DTO-Based API Responses
- Privacy Enforcement Tests
- Security Regression Tests

    docker compose up -d                 # mongo + redis
    cd apps/api && cp ../../.env.example .env && npm install --legacy-peer-deps
    npm run dev                          # http://localhost:4000/health
    npm test                             # Jest + Supertest (see the Phase 5 report for the final count)
    npm run typecheck                    # src + tests
    npm run admin:promote -- you@example.com   # create the first admin
npm run db:sync-indexes              # dry run: shows index changes (add -- --apply to make them)

## What's here
Password auth, email OTP, phone OTP, sessions (rotation + reuse detection), Google/GitHub OAuth,
occupation verification (levels 0-3), admin controls, an append-only audit log, and (Phase 4) roommate
profiles with completion scoring and onboarding tracking, and (Phase 5) the matching engine.

## API map (base `/api/v1`)
| Area | Routes |
|---|---|
| Auth | `/auth/signup, verify-email, resend-email-otp, login, refresh, logout, logout-all, forgot-password, reset-password, change-password, me, sessions, phone/*` |
| OAuth | `GET /auth/oauth/:provider` (start), `GET /auth/oauth/:provider/callback`, `POST /auth/oauth/:provider/link`, `DELETE /auth/oauth/:provider`, `GET /auth/oauth/accounts`, `POST /auth/oauth/link/confirm`, `POST /auth/oauth/link/resend` |
| Occupation | `GET /occupation`, `PUT /occupation/declaration`, `POST /occupation/org-email/send, verify`, `POST /occupation/documents`, `DELETE /occupation/requests/:id` |
| Profile | `POST /profile`, `GET /profile/me`, `PATCH /profile`, `DELETE /profile`, `GET /profile/completion` |
| Onboarding | `GET /onboarding/status` |
| Matching | `GET /matches/discover`, `GET /matches/:userId`, `GET /matches/eligibility` |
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

## Matching engine (Phase 5)

Read-only in this phase: it scores and ranks people, and remembers who was shown to whom. There is deliberately
no like / pass / match route yet. **No new environment variables** (`.env.example` is unchanged).

Priorities when requirements collide: security, privacy, data correctness, backward compatibility, performance,
convenience. Privacy overrides explanations; the DTO overrides the database schema; eligibility overrides scores.

### Who can take part (the person asking AND every candidate)
An **active**, **undeleted** account with a **verified email**, **completed required onboarding** (account created,
email verified, profile started, profile completed; phone verification stays optional, exactly as in Phase 4), and a
**complete profile** at or above the Phase 4 completion requirement. Anyone else is invisible to matching, and
eligibility always wins over a good score. "Hidden" users are exactly those failing any rule above, plus pairs
whose hard preferences (gender or age, either direction) conflict.

A viewer who cannot match gets `403 MATCHING_NOT_ELIGIBLE` with `details: { blockers }`, where blockers are only
`verify_email`, `create_profile`, `complete_profile` or `account_unavailable`. It never contains scores, thresholds or
missing-field names; use the Phase 4 endpoints `/profile/completion` and `/onboarding/status` for those.

### Compatibility score (0-100): deterministic, symmetric, documented in `matching.scoring.ts`
| Category | Weight | Factors (share of the category) |
|---|---|---|
| Lifestyle | 40 | sleep 20, wake-up 10, cleanliness 20, smoking 15, drinking 8, pets 7, diet 12, cooking 8 |
| Housing | 30 | budget 45, city 20, preferred localities 20, move-in date 15 |
| Preferences | 20 | gender preference 50, age preference 50 (mutual: each person's wishes must fit the other) |
| Professional | 10 | occupation 50, work mode 50 |

- Each factor scores 0-100 (ordinal distance for schedules, cleanliness and cooking; similarity tables for diet,
  occupation and work mode; range overlap for budget; linear decay to 0 at 120 days for move-in; overlap of the
  shorter list for localities). Scores are whole numbers; the same pair always gets the same score, in either direction.
- A factor either person left blank is **skipped, not guessed**: a category is the weighted average of what could be
  compared, and the overall is the weighted average of the categories that could be evaluated.
- **Hard preferences** are dealbreakers: a violated gender or age preference makes the pair score 0 and keeps it out
  of results entirely.
- **Profile quality** (completion) is an eligibility gate and a tie-breaker, not part of the score: the score answers
  "how well do these two fit", and between equal fits the more complete profile ranks first, then user id (stable paging).

### Endpoints (all `GET`, all `Cache-Control: no-store`, all behind login + verified email)
- `/matches/discover?limit=20&page=1&minScore=0&sort=score&city=` returns `items` (each a `MatchPublicProfile`),
  `page`, `limit`, `total`, `truncated`, `city`. Defaults to the viewer's own city. At most 500 candidates are scored
  per request (the most complete profiles are kept). `sort` is the extension point for future orderings.
- `/matches/:userId` returns `{ match: MatchPublicProfile }`. Only people who would also appear in discovery are
  available; **everyone else (yourself, unknown ids, hidden users) gets the identical 404**.
- `/matches/eligibility` returns exactly `{ eligible, blockers }`.

### The public contract (`matching.contract.ts`, `match-public-profile.dto.ts`)
Every match response is a `MatchPublicProfile`, and nothing else may be sent:

| Group | Fields |
|---|---|
| `identity` | userId, displayName, profilePhotoUrl |
| `demographics` | age (derived from the date of birth), gender |
| `location` | city, state, country |
| `lifestyle` | sleepSchedule, wakeupSchedule, cleanlinessLevel, smoker, drinker, petsFriendly, vegetarian, nonVegetarian, vegan, cookingFrequency |
| `housing` | budgetMin, budgetMax, preferredLocations, moveInDate |
| `professional` | occupation, workMode |
| `profile` | bio |
| `matching` | compatibilityScore, compatibilityBreakdown (rating, category scores, factor scores), matchingExplanation (summary, strengths, concerns) |

How privacy is enforced, in layers:
1. **Minimal reads.** Matching queries a fixed field projection, so names, employer, college, contact details, OAuth,
   occupation verification data, sessions and suspension metadata are never even loaded.
2. **Explicit mapping.** `toMatchPublicProfile` writes out each output field by name; nothing is spread or copied wholesale.
3. **Strict schemas, fail closed.** Every response is parsed through `strictObject` schemas as the last step before
   sending (`respond`). An unlisted key anywhere makes the request fail with a generic 500 and nothing is sent.
4. **Explanations use public fields only.** Hard preferences are not shown as factors, factors that could not be
   evaluated are omitted, and nothing reports how complete a profile is or how certain a score is.

To add a field you must edit the contract schema (and the approved list in `tests/matching.privacy.test.ts`).
A new matching endpoint must build its output through `toMatchPublicProfile` and send it through `respond`; a test
introspects the router and fails until every route has privacy coverage.

### Stored decisions (`MatchCandidate`)
One row per viewer-to-candidate direction, written in one bulk upsert per request: ids, score, category scores,
algorithm version (`SCORE_VERSION`), first/last seen and a counter. `status` (`suggested | liked | passed | matched`)
and `decidedAt` are reserved for the swipe feature; nothing sets anything but `suggested`, and re-running discovery
can never overwrite a later decision. `pairKey` is the same in both directions, so a future mutual-match check is a
single indexed lookup. Unique index on `(userId, candidateUserId)`.

### Scale notes
Hard filters (completion, city, and gender and age wishes in both directions) run in MongoDB; the exact decision is made
in code, so the database filter can only over-include (property-tested). City uses a case-insensitive collation, fine
at launch scale; later, store and index a normalised city key. Run `npm run db:sync-indexes` as a deploy step.
