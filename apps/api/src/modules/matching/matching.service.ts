import { Types } from 'mongoose';
import { ApiError } from '@/utils/ApiError';
import { ProfileModel, type IProfile } from '@/modules/profile/profile.model';
import { UserModel } from '@/modules/users/user.model';
import { DISCOVERY, SCORE_VERSION } from './matching.constants';
import type { MatchBlocker, MatchPublicProfile } from './matching.contract';
import { CITY_COLLATION, buildCandidateFilter, evaluateEligibility, toBlockers } from './matching.eligibility';
import { MatchCandidateModel, MatchCandidateStatus, pairKeyOf, type MatchSource } from './match-candidate.model';
import { PROFILE_PROJECTION, toMatchPublicProfile } from './match-public-profile.dto';
import { scorePair, toScoringProfile, type MatchScore } from './matching.scoring';
import type { DiscoverQuery } from './matching.validation';

/**
 * The only user fields matching loads: just enough to decide eligibility. No email, phone, OAuth links,
 * occupation or verification data, sessions or suspension metadata is ever read by this module.
 */
const USER_FIELDS = 'status emailVerifiedAt isDeleted';

export interface LeanUser {
  _id: Types.ObjectId;
  status: string;
  emailVerifiedAt?: Date;
  isDeleted?: boolean;
}

/* ------------------------------------------------------------------ the viewer */

async function loadViewer(userId: string) {
  const [user, profile] = await Promise.all([
    UserModel.findById(userId).select(USER_FIELDS).lean<LeanUser>(),
    ProfileModel.findOne({ userId: new Types.ObjectId(userId) }).select(PROFILE_PROJECTION).lean<IProfile>(),
  ]);
  return { user, profile, ...evaluateEligibility({ user, profile }) };
}

/** Whether the viewer can match, and the next step if not. Deliberately says nothing about scores or fields. */
export async function getEligibility(userId: string): Promise<{ eligible: boolean; blockers: MatchBlocker[] }> {
  const v = await loadViewer(userId);
  return { eligible: v.eligible, blockers: toBlockers(v.reasons) };
}

async function requireEligibleViewer(userId: string) {
  const v = await loadViewer(userId);
  if (!v.eligible || !v.profile || !v.user) {
    throw new ApiError(403, 'MATCHING_NOT_ELIGIBLE', 'Complete your profile to start matching.', { blockers: toBlockers(v.reasons) });
  }
  return { user: v.user, profile: v.profile };
}

/* ------------------------------------------------------------------ candidates */

export interface Scored {
  profile: IProfile;
  user: LeanUser;
  score: MatchScore;
}

async function usersById(ids: Types.ObjectId[]): Promise<Map<string, LeanUser>> {
  if (ids.length === 0) return new Map();
  // `isDeleted: false` is explicit even though the User model also hides soft-deleted accounts.
  const users = await UserModel.find({ _id: { $in: ids }, isDeleted: false }).select(USER_FIELDS).lean<LeanUser[]>();
  return new Map(users.map((u) => [u._id.toString(), u]));
}

/** Score one pair, applying every rule. Returns null if the candidate must not be visible at all. */
export function evaluateCandidate(viewer: IProfile, profile: IProfile, user: LeanUser | undefined): Scored | null {
  if (profile.userId.equals(viewer.userId)) return null; // never yourself
  if (!user) return null;
  if (!evaluateEligibility({ user, profile }).eligible) return null;

  const score = scorePair(toScoringProfile(viewer), toScoringProfile(profile));
  if (score.dealbreakers.length > 0) return null; // a hard preference fails in either direction
  return { profile, user, score };
}

/** Highest score first; ties broken by the candidate's profile completeness, then by id so paging is stable. */
export const compareScored = (a: Scored, b: Scored): number =>
  b.score.overall - a.score.overall ||
  b.profile.completionScore - a.profile.completionScore ||
  a.profile.userId.toString().localeCompare(b.profile.userId.toString());

/** Orderings a client may ask for. Adding one is a one-line change here plus the enum in matching.validation. */
const SORTERS: Record<DiscoverQuery['sort'], (a: Scored, b: Scored) => number> = { score: compareScored };

/* ------------------------------------------------------------------ discover */

export async function discover(userId: string, q: DiscoverQuery) {
  const viewer = await requireEligibleViewer(userId);
  const me = toScoringProfile(viewer.profile);
  const city = q.city ?? viewer.profile.city ?? '';

  const pool = await ProfileModel.find(buildCandidateFilter(viewer.profile.userId, me, city))
    .select(PROFILE_PROJECTION)
    .collation(CITY_COLLATION)
    .sort({ completionScore: -1, _id: 1 })
    .limit(DISCOVERY.POOL_LIMIT + 1)
    .lean<IProfile[]>();
  const truncated = pool.length > DISCOVERY.POOL_LIMIT;
  const candidates = truncated ? pool.slice(0, DISCOVERY.POOL_LIMIT) : pool;

  const users = await usersById(candidates.map((p) => p.userId));
  const scored: Scored[] = [];
  for (const profile of candidates) {
    const s = evaluateCandidate(viewer.profile, profile, users.get(profile.userId.toString()));
    if (s && s.score.overall >= q.minScore) scored.push(s);
  }
  scored.sort(SORTERS[q.sort]);

  const start = (q.page - 1) * q.limit;
  const pageItems = scored.slice(start, start + q.limit);
  await recordImpressions(viewer.profile.userId, pageItems, 'discover');

  return {
    items: pageItems.map((s): MatchPublicProfile => toMatchPublicProfile(s.profile, s.score)),
    page: q.page,
    limit: q.limit,
    total: scored.length,
    truncated,
    city,
  };
}

/* ------------------------------------------------------------------ detail */

/**
 * Details exist only for someone who would also appear in discovery. Anything else (yourself, nobody,
 * suspended, deleted, incomplete, or a hard-preference mismatch) is the SAME 404, so the endpoint
 * can't be used to find out which user ids exist or why someone is hidden.
 */
export async function getMatchDetail(viewerId: string, candidateId: string): Promise<{ match: MatchPublicProfile }> {
  const viewer = await requireEligibleViewer(viewerId);
  const notFound = () => ApiError.notFound('MATCH_NOT_FOUND', 'This person is not available as a match');

  if (candidateId === viewerId) throw notFound();
  const candidateOid = new Types.ObjectId(candidateId);

  const [profile, users] = await Promise.all([
    ProfileModel.findOne({ userId: candidateOid }).select(PROFILE_PROJECTION).lean<IProfile>(),
    usersById([candidateOid]),
  ]);
  if (!profile) throw notFound();
  const scored = evaluateCandidate(viewer.profile, profile, users.get(candidateId));
  if (!scored) throw notFound();

  await recordImpressions(viewer.profile.userId, [scored], 'detail');
  return { match: toMatchPublicProfile(scored.profile, scored.score) };
}

/* ------------------------------------------------------------------ impressions */

/**
 * Remembers who was shown to whom, in ONE round trip. Insert-only for identity and state: `status`,
 * `firstSeenAt` and `pairKey` are written with $setOnInsert, so re-running discovery can never undo a
 * decision recorded by the future swipe feature. A failure here is logged, never surfaced: remembering
 * an impression must not break browsing. Only ids, scores and counters are stored.
 */
async function recordImpressions(viewerId: Types.ObjectId, items: Scored[], source: MatchSource): Promise<void> {
  const rows = items.filter((i) => !i.profile.userId.equals(viewerId));
  if (rows.length === 0) return;
  const now = new Date();

  try {
    await MatchCandidateModel.bulkWrite(
      rows.map((i) => ({
        updateOne: {
          filter: { userId: viewerId, candidateUserId: i.profile.userId },
          update: {
            $setOnInsert: { pairKey: pairKeyOf(viewerId, i.profile.userId), status: MatchCandidateStatus.SUGGESTED, firstSeenAt: now },
            $set: {
              score: i.score.overall,
              categories: {
                lifestyle: i.score.categories.lifestyle.score ?? undefined,
                housing: i.score.categories.housing.score ?? undefined,
                preferences: i.score.categories.preferences.score ?? undefined,
                professional: i.score.categories.professional.score ?? undefined,
              },
              scoreVersion: SCORE_VERSION,
              lastSeenAt: now,
              lastSource: source,
            },
            $inc: { seenCount: 1 },
          },
          upsert: true,
        },
      })),
      { ordered: false },
    );
  } catch (err) {
    // Two requests racing to create the same pair hit the unique index; the loser's write is simply redundant.
    if ((err as { code?: number }).code !== 11000 && !(err as { writeErrors?: { code?: number }[] }).writeErrors?.every((e) => e.code === 11000)) {
      console.error('[matching] could not record impressions:', (err as Error).message);
    }
  }
}
