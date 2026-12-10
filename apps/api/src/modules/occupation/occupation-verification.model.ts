import { Schema, model, Types } from 'mongoose';
import { OccupationType } from '@/modules/users/user.model';

export enum OccupationRequestMethod {
  ORG_EMAIL = 'org_email', // Level 2, auto-approved by OTP to the organisation mailbox
  DOCUMENT = 'document', // Level 3, reviewed by an admin
}

export enum OccupationRequestStatus {
  PENDING = 'pending',
  APPROVED = 'approved',
  REJECTED = 'rejected',
  CANCELLED = 'cancelled',
}

export enum OccupationDocumentType {
  STUDENT_ID = 'student_id',
  OFFER_LETTER = 'offer_letter',
  EMPLOYMENT_LETTER = 'employment_letter',
  OTHER = 'other',
}

export interface IOccupationVerification {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  method: OccupationRequestMethod;
  status: OccupationRequestStatus;
  requestedLevel: 2 | 3;

  /** Snapshot of what the user declared when asking. Approval is refused if the declaration has since changed. */
  organization: string;
  occupationType?: OccupationType;

  orgEmail?: string;
  document?: { type: OccupationDocumentType; url: string };
  userNote?: string;

  reviewedBy?: Types.ObjectId;
  reviewedAt?: Date;
  reviewNote?: string;
  rejectionReason?: string;

  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IOccupationVerification>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    method: { type: String, enum: Object.values(OccupationRequestMethod), required: true },
    status: { type: String, enum: Object.values(OccupationRequestStatus), default: OccupationRequestStatus.PENDING },
    requestedLevel: { type: Number, enum: [2, 3], required: true },

    organization: { type: String, required: true, trim: true, maxlength: 120 },
    occupationType: { type: String, enum: Object.values(OccupationType) },

    orgEmail: { type: String, lowercase: true, trim: true },
    document: {
      type: { type: String, enum: Object.values(OccupationDocumentType) },
      url: { type: String, maxlength: 500 },
    },
    userNote: { type: String, maxlength: 300 },

    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: Date,
    reviewNote: { type: String, maxlength: 300 },
    rejectionReason: { type: String, maxlength: 300 },
  },
  { timestamps: true },
);

// At most one pending request per user per method, enforced by the database.
schema.index({ userId: 1, method: 1 }, { unique: true, partialFilterExpression: { status: OccupationRequestStatus.PENDING } });
schema.index({ userId: 1, createdAt: -1 });
schema.index({ status: 1, method: 1, createdAt: 1 }); // admin review queue, oldest first

export const OccupationVerificationModel = model<IOccupationVerification>('OccupationVerification', schema);
