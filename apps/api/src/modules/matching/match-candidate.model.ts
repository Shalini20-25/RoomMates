import { Schema, model, Types } from 'mongoose';

/**
 * One row per (viewer -> candidate) direction. In this phase rows are only ever created as `suggested`
 * (a discovery impression). The other statuses exist so the future swipe features can be added without a
 * schema migration, but NOTHING in this phase writes them:
 *
 *   suggested  -> shown to the viewer                          (implemented)
 *   liked / passed -> the viewer's decision                    (future: swipe)
 *   matched    -> both directions are `liked`; unlocks chat    (future: mutual match)
 *
 * `pairKey` is identical for A->B and B->A, so a future mutual-match check is a single indexed lookup of
 * `{ pairKey }` rather than a scan, and a future `Match` document can be keyed by the same value.
 */
export enum MatchCandidateStatus {
  SUGGESTED = 'suggested',
  LIKED = 'liked',
  PASSED = 'passed',
  MATCHED = 'matched',
}

export type MatchSource = 'discover' | 'detail';

export interface IMatchCandidate {
  _id: Types.ObjectId;
  userId: Types.ObjectId; // the viewer
  candidateUserId: Types.ObjectId;
  pairKey: string;
  status: MatchCandidateStatus;

  /** Last computed compatibility, with the algorithm version that produced it. */
  score: number;
  categories: { lifestyle?: number; housing?: number; preferences?: number; professional?: number };
  scoreVersion: number;

  firstSeenAt: Date;
  lastSeenAt: Date;
  seenCount: number;
  lastSource: MatchSource;

  /** Reserved for the future swipe feature. */
  decidedAt?: Date;

  createdAt: Date;
  updatedAt: Date;
}

export const pairKeyOf = (a: Types.ObjectId | string, b: Types.ObjectId | string): string =>
  [a.toString(), b.toString()].sort().join(':');

const schema = new Schema<IMatchCandidate>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    candidateUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    pairKey: { type: String, required: true },
    status: { type: String, enum: Object.values(MatchCandidateStatus), default: MatchCandidateStatus.SUGGESTED },

    score: { type: Number, required: true, min: 0, max: 100 },
    categories: {
      lifestyle: { type: Number, min: 0, max: 100 },
      housing: { type: Number, min: 0, max: 100 },
      preferences: { type: Number, min: 0, max: 100 },
      professional: { type: Number, min: 0, max: 100 },
    },
    scoreVersion: { type: Number, required: true },

    firstSeenAt: { type: Date, required: true },
    lastSeenAt: { type: Date, required: true },
    seenCount: { type: Number, default: 1, min: 1 },
    lastSource: { type: String, enum: ['discover', 'detail'], required: true },

    decidedAt: Date,
  },
  { timestamps: true, versionKey: false },
);

schema.pre('validate', function () {
  if (this.userId && this.candidateUserId && this.userId.equals(this.candidateUserId)) {
    this.invalidate('candidateUserId', 'A user cannot be a candidate for themselves');
  }
});

// One row per direction, enforced by the database (also what makes the bulk upsert idempotent).
schema.index({ userId: 1, candidateUserId: 1 }, { unique: true });
// Both directions of a pair in one lookup: the future mutual-match check.
schema.index({ pairKey: 1 });
// "Who has liked me?" (future) and a viewer's history by state.
schema.index({ candidateUserId: 1, status: 1 });
schema.index({ userId: 1, status: 1, lastSeenAt: -1 });

export const MatchCandidateModel = model<IMatchCandidate>('MatchCandidate', schema);
