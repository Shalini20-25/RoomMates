import { Types } from 'mongoose';
import { eventBus, type EventMeta } from '@/core/events';
import { deliver } from '@/providers/deliver';
import { emailProvider } from '@/providers/email/email.provider';
import { ApiError } from '@/utils/ApiError';
import { AuditAction } from '@/modules/audit/audit.constants';
import { recordAudit } from '@/modules/audit/audit.service';
import { OTP } from '@/modules/auth/auth.constants';
import { issueOtp, verifyOtp } from '@/modules/auth/otp.service';
import { AccountStatus, OccupationVerificationLevel, UserModel, type OccupationType } from '@/modules/users/user.model';
import {
  OccupationRequestMethod,
  OccupationRequestStatus,
  OccupationVerificationModel,
  type IOccupationVerification,
  type OccupationDocumentType,
} from './occupation-verification.model';

/** Personal inboxes prove nothing about an employer or college, so they can't back Level 2. */
const FREE_EMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.in', 'yahoo.co.in', 'outlook.com', 'hotmail.com', 'live.com', 'msn.com',
  'icloud.com', 'me.com', 'aol.com', 'proton.me', 'protonmail.com', 'rediffmail.com', 'zoho.com', 'mail.com', 'gmx.com',
  'yandex.com', 'tutanota.com', 'fastmail.com',
]);

const norm = (s?: string) => (s ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const objectId = (id: string) => new Types.ObjectId(id);

export const requestView = (r: IOccupationVerification) => ({
  id: r._id.toString(),
  userId: r.userId.toString(),
  method: r.method,
  status: r.status,
  requestedLevel: r.requestedLevel,
  organization: r.organization,
  occupationType: r.occupationType,
  orgEmail: r.orgEmail,
  document: r.document ? { type: r.document.type, url: r.document.url } : undefined,
  userNote: r.userNote,
  reviewedBy: r.reviewedBy?.toString(),
  reviewedAt: r.reviewedAt,
  reviewNote: r.reviewNote,
  rejectionReason: r.rejectionReason,
  createdAt: r.createdAt,
});

async function loadActiveUser(userId: string) {
  const user = await UserModel.findById(userId);
  if (!user) throw ApiError.notFound('USER_NOT_FOUND', 'Account not found');
  if (user.status !== AccountStatus.ACTIVE) throw ApiError.forbidden('ACCOUNT_SUSPENDED', 'Your account is suspended');
  return user;
}

const requireDeclared = (user: { occupation: { organization?: string; verificationLevel: number } }) => {
  if (user.occupation.verificationLevel < OccupationVerificationLevel.DECLARED || !user.occupation.organization) {
    throw ApiError.badRequest('OCCUPATION_NOT_DECLARED', 'Tell us your occupation and organisation first.');
  }
};

/* ------------------------------------------------------------- level 1: declare */

export async function declareOccupation(
  userId: string,
  input: { type: OccupationType; title?: string; organization: string },
  meta: EventMeta,
) {
  const user = await loadActiveUser(userId);
  const prevLevel = user.occupation.verificationLevel;
  const orgChanged = norm(user.occupation.organization) !== norm(input.organization);

  user.occupation.type = input.type;
  user.occupation.title = input.title;
  user.occupation.organization = input.organization;

  let downgraded = false;
  if (prevLevel >= OccupationVerificationLevel.ORG_EMAIL && prevLevel > 0 && orgChanged) {
    // Verification vouched for the *old* organisation. Changing it voids that proof, so nobody can
    // verify at a real company and then relabel themselves as working somewhere else.
    user.occupation.verificationLevel = OccupationVerificationLevel.DECLARED;
    user.occupation.orgEmail = undefined;
    user.occupation.verifiedAt = undefined;
    downgraded = true;
  } else if (prevLevel < OccupationVerificationLevel.DECLARED) {
    user.occupation.verificationLevel = OccupationVerificationLevel.DECLARED;
  }
  await user.save();

  if (downgraded) {
    // Anything awaiting review referred to the old organisation.
    await OccupationVerificationModel.updateMany(
      { userId: user._id, status: OccupationRequestStatus.PENDING },
      { $set: { status: OccupationRequestStatus.CANCELLED } },
    );
    await recordAudit({ action: AuditAction.OCCUPATION_DOWNGRADED, actorId: user._id, targetUserId: user._id, meta, metadata: { from: prevLevel, to: 1, reason: 'organisation_changed' } });
  }
  await recordAudit({ action: AuditAction.OCCUPATION_DECLARED, actorId: user._id, targetUserId: user._id, meta, metadata: { type: input.type, organization: input.organization } });
  return occupationSummary(user.occupation);
}

function occupationSummary(o: { type?: string; title?: string; organization?: string; verificationLevel: number; verifiedAt?: Date; orgEmail?: string }) {
  return { type: o.type, title: o.title, organization: o.organization, level: o.verificationLevel, verifiedAt: o.verifiedAt, orgEmail: o.orgEmail };
}

/* --------------------------------------------------- level 2: organisation email */

export async function sendOrgEmailCode(userId: string, orgEmail: string): Promise<{ orgEmail: string; otpExpiresInSeconds: number }> {
  const user = await loadActiveUser(userId);
  requireDeclared(user);
  if (user.occupation.verificationLevel >= OccupationVerificationLevel.ORG_EMAIL) {
    throw ApiError.conflict('ALREADY_VERIFIED', 'Your occupation is already verified');
  }

  const domain = orgEmail.split('@')[1] ?? '';
  if (FREE_EMAIL_DOMAINS.has(domain)) {
    throw new ApiError(422, 'FREE_EMAIL_NOT_ALLOWED', 'Use your work or college email. Personal email providers cannot verify an organisation.');
  }
  if (await UserModel.exists({ _id: { $ne: user._id }, 'occupation.orgEmail': orgEmail, 'occupation.verificationLevel': { $gte: OccupationVerificationLevel.ORG_EMAIL } })) {
    throw ApiError.conflict('ORG_EMAIL_IN_USE', 'This organisation email is already verified on another account');
  }

  // One live org-email request per user: asking again just retargets the pending one.
  await OccupationVerificationModel.findOneAndUpdate(
    { userId: user._id, method: OccupationRequestMethod.ORG_EMAIL, status: OccupationRequestStatus.PENDING },
    {
      $set: { orgEmail, organization: user.occupation.organization, occupationType: user.occupation.type, requestedLevel: 2 },
    },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
  );

  const code = await issueOtp('org_email_verify', `${user._id}:${orgEmail}`);
  await deliver(() => emailProvider.sendVerificationOtp(orgEmail, user.fullName, code, OTP.TTL_SECONDS / 60));
  return { orgEmail, otpExpiresInSeconds: OTP.TTL_SECONDS };
}

export async function verifyOrgEmailCode(userId: string, code: string, meta: EventMeta) {
  const user = await loadActiveUser(userId);
  const request = await OccupationVerificationModel.findOne({
    userId: user._id,
    method: OccupationRequestMethod.ORG_EMAIL,
    status: OccupationRequestStatus.PENDING,
  });
  if (!request?.orgEmail) throw ApiError.badRequest('NO_PENDING_REQUEST', 'Request a code for your organisation email first.');

  await verifyOtp('org_email_verify', `${user._id}:${request.orgEmail}`, code);

  const approved = await OccupationVerificationModel.findOneAndUpdate(
    { _id: request._id, status: OccupationRequestStatus.PENDING },
    { $set: { status: OccupationRequestStatus.APPROVED, reviewedAt: new Date(), reviewNote: 'Verified automatically by email code' } },
    { returnDocument: 'after' },
  );
  if (!approved) throw ApiError.conflict('REQUEST_NOT_PENDING', 'This request was already completed');

  try {
    await UserModel.updateOne(
      { _id: user._id },
      { $max: { 'occupation.verificationLevel': OccupationVerificationLevel.ORG_EMAIL }, $set: { 'occupation.orgEmail': request.orgEmail, 'occupation.verifiedAt': new Date() } },
    );
  } catch (err) {
    if ((err as { code?: number }).code === 11000) throw ApiError.conflict('ORG_EMAIL_IN_USE', 'This organisation email is already verified on another account');
    throw err;
  }

  eventBus.emit('user.occupation_verified', { userId: user._id.toString(), level: 2, ...meta });
  await recordAudit({ action: AuditAction.OCCUPATION_ORG_EMAIL_VERIFIED, actorId: user._id, targetUserId: user._id, meta, metadata: { orgEmailDomain: request.orgEmail.split('@')[1] } });

  const fresh = await UserModel.findById(user._id).lean();
  return occupationSummary(fresh!.occupation);
}

/* ------------------------------------------------------- level 3: document review */

export async function submitDocument(
  userId: string,
  input: { documentType: OccupationDocumentType; documentUrl: string; note?: string },
  meta: EventMeta,
) {
  const user = await loadActiveUser(userId);
  requireDeclared(user);

  let request;
  try {
    request = await OccupationVerificationModel.create({
      userId: user._id,
      method: OccupationRequestMethod.DOCUMENT,
      requestedLevel: 3,
      organization: user.occupation.organization,
      occupationType: user.occupation.type,
      document: { type: input.documentType, url: input.documentUrl },
      userNote: input.note,
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      throw ApiError.conflict('REQUEST_ALREADY_PENDING', 'You already have a document waiting for review');
    }
    throw err;
  }

  await recordAudit({ action: AuditAction.OCCUPATION_DOCUMENT_SUBMITTED, actorId: user._id, targetUserId: user._id, meta, metadata: { requestId: request._id.toString(), documentType: input.documentType } });
  return requestView(request);
}

export async function cancelRequest(userId: string, requestId: string, meta: EventMeta): Promise<void> {
  // Scoped by userId: another user's request id looks exactly like a missing one.
  const cancelled = await OccupationVerificationModel.findOneAndUpdate(
    { _id: objectId(requestId), userId: objectId(userId), status: OccupationRequestStatus.PENDING },
    { $set: { status: OccupationRequestStatus.CANCELLED } },
  );
  if (!cancelled) throw ApiError.notFound('REQUEST_NOT_FOUND', 'No pending request found');
  await recordAudit({ action: AuditAction.OCCUPATION_REQUEST_CANCELLED, actorId: userId, targetUserId: userId, meta, metadata: { requestId } });
}

export async function getStatus(userId: string) {
  const user = await UserModel.findById(userId).lean();
  if (!user) throw ApiError.notFound('USER_NOT_FOUND', 'Account not found');
  const requests = await OccupationVerificationModel.find({ userId: objectId(userId) }).sort({ createdAt: -1 }).limit(10).lean<IOccupationVerification[]>();
  return { occupation: occupationSummary(user.occupation), requests: requests.map(requestView) };
}

/* ----------------------------------------------------------------- admin review */

export async function listRequests(q: { status?: OccupationRequestStatus; method?: OccupationRequestMethod; page: number; limit: number }) {
  const filter: Record<string, unknown> = {};
  if (q.status) filter.status = q.status;
  if (q.method) filter.method = q.method;

  const [items, total] = await Promise.all([
    // Oldest first: a review queue should be worked in order.
    OccupationVerificationModel.find(filter).sort({ createdAt: 1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean<IOccupationVerification[]>(),
    OccupationVerificationModel.countDocuments(filter),
  ]);
  return { items: items.map(requestView), page: q.page, limit: q.limit, total };
}

export async function getRequest(requestId: string) {
  const r = await OccupationVerificationModel.findById(requestId).lean<IOccupationVerification>();
  if (!r) throw ApiError.notFound('REQUEST_NOT_FOUND', 'Request not found');
  return requestView(r);
}

async function loadReviewable(adminId: string, requestId: string): Promise<IOccupationVerification> {
  const r = await OccupationVerificationModel.findById(requestId).lean<IOccupationVerification>();
  if (!r) throw ApiError.notFound('REQUEST_NOT_FOUND', 'Request not found');
  if (r.userId.toString() === adminId) throw ApiError.forbidden('SELF_REVIEW_FORBIDDEN', 'You cannot review your own verification request');
  if (r.method !== OccupationRequestMethod.DOCUMENT) throw ApiError.badRequest('METHOD_NOT_REVIEWABLE', 'Only document requests need admin review');
  if (r.status !== OccupationRequestStatus.PENDING) throw ApiError.conflict('REQUEST_NOT_PENDING', 'This request has already been decided');
  return r;
}

export async function approveRequest(adminId: string, requestId: string, note: string | undefined, meta: EventMeta) {
  const r = await loadReviewable(adminId, requestId);

  const user = await UserModel.findById(r.userId).select('status occupation');
  if (!user) throw ApiError.conflict('REQUEST_STALE', 'The user no longer exists');
  if (norm(user.occupation.organization) !== norm(r.organization)) {
    throw ApiError.conflict('REQUEST_STALE', 'The user changed their organisation after submitting. Ask them to submit again.');
  }

  // Compare-and-set on status: if two admins click at once, exactly one wins.
  const decided = await OccupationVerificationModel.findOneAndUpdate(
    { _id: r._id, status: OccupationRequestStatus.PENDING },
    { $set: { status: OccupationRequestStatus.APPROVED, reviewedBy: objectId(adminId), reviewedAt: new Date(), reviewNote: note } },
    { returnDocument: 'after' },
  );
  if (!decided) throw ApiError.conflict('REQUEST_NOT_PENDING', 'This request has already been decided');

  await UserModel.updateOne(
    { _id: r.userId },
    { $max: { 'occupation.verificationLevel': OccupationVerificationLevel.DOCUMENT }, $set: { 'occupation.verifiedAt': new Date() } },
  );

  eventBus.emit('user.occupation_verified', { userId: r.userId.toString(), level: 3, ...meta });
  await recordAudit({
    action: AuditAction.ADMIN_OCCUPATION_APPROVE,
    actorType: 'admin',
    actorId: adminId,
    targetUserId: r.userId,
    meta,
    metadata: { requestId, level: 3, documentType: r.document?.type },
  });
  return requestView(decided);
}

export async function rejectRequest(adminId: string, requestId: string, reason: string, meta: EventMeta) {
  const r = await loadReviewable(adminId, requestId);
  const decided = await OccupationVerificationModel.findOneAndUpdate(
    { _id: r._id, status: OccupationRequestStatus.PENDING },
    { $set: { status: OccupationRequestStatus.REJECTED, reviewedBy: objectId(adminId), reviewedAt: new Date(), rejectionReason: reason } },
    { returnDocument: 'after' },
  );
  if (!decided) throw ApiError.conflict('REQUEST_NOT_PENDING', 'This request has already been decided');

  await recordAudit({
    action: AuditAction.ADMIN_OCCUPATION_REJECT,
    actorType: 'admin',
    actorId: adminId,
    targetUserId: r.userId,
    meta,
    metadata: { requestId, reason },
  });
  return requestView(decided);
}
