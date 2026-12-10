import { Schema, model, Types, type HydratedDocument, type Query } from 'mongoose';

export enum Role {
  SEEKER = 'seeker',
  OWNER = 'owner',
  ADMIN = 'admin',
}

export enum AccountStatus {
  ACTIVE = 'active',
  SUSPENDED = 'suspended',
}

export enum OAuthProvider {
  GOOGLE = 'google',
  GITHUB = 'github',
}

export enum OccupationType {
  STUDENT = 'student',
  PROFESSIONAL = 'professional',
  INTERN = 'intern',
  GRADUATE = 'graduate',
  OTHER = 'other',
}

/**
 * Occupation trust ladder (separate from identity verification):
 *  0 NONE      - nothing provided
 *  1 DECLARED  - self-declared occupation / organisation
 *  2 ORG_EMAIL - verified an institution or company email via OTP
 *  3 DOCUMENT  - student ID / offer letter / payslip reviewed by an admin
 */
export enum OccupationVerificationLevel {
  NONE = 0,
  DECLARED = 1,
  ORG_EMAIL = 2,
  DOCUMENT = 3,
}

export interface IUser {
  _id: Types.ObjectId;
  fullName: string;
  username: string; // lowercase, unique among non-deleted users
  email: string;
  phone?: string; // E.164
  passwordHash?: string; // absent for OAuth-only accounts
  role: Role;
  status: AccountStatus;
  suspendedAt?: Date;
  suspendedBy?: Types.ObjectId;
  suspensionReason?: string;

  // Identity verification ladder: L1 email, L2 phone, L3 government ID
  emailVerifiedAt?: Date;
  phoneVerifiedAt?: Date;
  govIdVerifiedAt?: Date;

  // Occupation verification (independent ladder)
  occupation: {
    type?: OccupationType;
    title?: string;
    organization?: string;
    orgEmail?: string;
    verificationLevel: OccupationVerificationLevel;
    verifiedAt?: Date;
  };

  oauthAccounts: { provider: OAuthProvider; providerId: string; email?: string; linkedAt?: Date }[];

  /** Bump to invalidate every access/refresh token for the user (password reset, etc.). */
  tokenVersion: number;
  lastLoginAt?: Date;
  passwordChangedAt?: Date;

  // Soft delete
  isDeleted: boolean;
  deletedAt?: Date;
  deletionReason?: string;

  createdAt: Date;
  updatedAt: Date;
}

export type UserDoc = HydratedDocument<IUser>;

export const USERNAME_REGEX = /^[a-z0-9_]{3,20}$/;

const userSchema = new Schema<IUser>(
  {
    fullName: { type: String, required: true, trim: true, minlength: 2, maxlength: 80 },
    username: { type: String, required: true, trim: true, lowercase: true, match: USERNAME_REGEX },
    email: { type: String, required: true, trim: true, lowercase: true },
    phone: { type: String, trim: true },
    passwordHash: { type: String, select: false },
    role: { type: String, enum: Object.values(Role), default: Role.SEEKER },
    status: { type: String, enum: Object.values(AccountStatus), default: AccountStatus.ACTIVE },
    suspendedAt: Date,
    suspendedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    suspensionReason: { type: String, maxlength: 300 },

    emailVerifiedAt: Date,
    phoneVerifiedAt: Date,
    govIdVerifiedAt: Date,

    occupation: {
      type: { type: String, enum: Object.values(OccupationType) },
      title: { type: String, trim: true, maxlength: 100 },
      organization: { type: String, trim: true, maxlength: 120 },
      orgEmail: { type: String, trim: true, lowercase: true },
      verificationLevel: {
        type: Number,
        enum: [0, 1, 2, 3],
        default: OccupationVerificationLevel.NONE,
      },
      verifiedAt: Date,
    },

    oauthAccounts: {
      type: [
        {
          _id: false,
          provider: { type: String, enum: Object.values(OAuthProvider), required: true },
          providerId: { type: String, required: true },
          email: { type: String, lowercase: true, trim: true },
          linkedAt: { type: Date, default: Date.now },
        },
      ],
      default: [],
    },

    tokenVersion: { type: Number, default: 0 },
    lastLoginAt: Date,
    passwordChangedAt: Date,

    isDeleted: { type: Boolean, default: false, index: true },
    deletedAt: Date,
    deletionReason: { type: String, maxlength: 300 },
  },
  { timestamps: true },
);

/**
 * Uniqueness applies only to live accounts. A soft-deleted user releases their
 * email / username / phone, while the document is retained for audit and restore.
 */
const LIVE = { isDeleted: false };
userSchema.index({ email: 1 }, { unique: true, partialFilterExpression: LIVE });
userSchema.index({ username: 1 }, { unique: true, partialFilterExpression: LIVE });
userSchema.index(
  { phone: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false, phone: { $type: 'string' } } },
);
userSchema.index(
  { 'oauthAccounts.provider': 1, 'oauthAccounts.providerId': 1 },
  // Unique: a provider identity can belong to exactly one live account, enforced by the database.
  { unique: true, partialFilterExpression: { isDeleted: false, 'oauthAccounts.providerId': { $type: 'string' } } },
);
// A verified organisation email can back only one live account.
userSchema.index(
  { 'occupation.orgEmail': 1 },
  {
    unique: true,
    partialFilterExpression: {
      isDeleted: false,
      'occupation.verificationLevel': { $gte: 2 },
      'occupation.orgEmail': { $type: 'string' },
    },
  },
);
userSchema.index({ role: 1, status: 1, createdAt: -1 }); // admin queries
userSchema.index({ 'occupation.verificationLevel': 1 }); // future matching filters

/** Hide soft-deleted users from every query unless `{ includeDeleted: true }` is passed. */
userSchema.pre<Query<unknown, IUser>>(
  /^(find|findOne|findOneAndUpdate|countDocuments|updateOne|updateMany)$/,
  function () {
    const opts = this.getOptions() as { includeDeleted?: boolean };
    if (!opts.includeDeleted) this.where({ isDeleted: false });
  },
);

export const UserModel = model<IUser>('User', userSchema);

/** Identity level shown as the badge: 0 none, 1 email, 2 phone, 3 government ID. */
export function identityLevel(u: Pick<IUser, 'emailVerifiedAt' | 'phoneVerifiedAt' | 'govIdVerifiedAt'>): 0 | 1 | 2 | 3 {
  if (u.govIdVerifiedAt && u.phoneVerifiedAt && u.emailVerifiedAt) return 3;
  if (u.phoneVerifiedAt && u.emailVerifiedAt) return 2;
  if (u.emailVerifiedAt) return 1;
  return 0;
}

/** Safe public/self projection. Never leaks hashes or token versions. */
export function toAuthUser(u: IUser) {
  return {
    id: u._id.toString(),
    fullName: u.fullName,
    username: u.username,
    email: u.email,
    phone: u.phone,
    role: u.role,
    verification: {
      identityLevel: identityLevel(u),
      emailVerified: !!u.emailVerifiedAt,
      phoneVerified: !!u.phoneVerifiedAt,
      govIdVerified: !!u.govIdVerifiedAt,
      occupationLevel: u.occupation.verificationLevel,
    },
    occupation: {
      type: u.occupation.type,
      title: u.occupation.title,
      organization: u.occupation.organization,
    },
    createdAt: u.createdAt,
  };
}
