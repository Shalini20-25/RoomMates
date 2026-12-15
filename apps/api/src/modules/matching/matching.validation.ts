import { z } from 'zod';
import { DISCOVERY } from './matching.constants';
import { cleanText, looksLikeHtml } from '@/modules/profile/profile.utils';

const objectId = z.string().regex(/^[a-f0-9]{24}$/, 'Invalid user id');

export const userIdParamSchema = z.object({ userId: objectId });

export const discoverQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(DISCOVERY.MAX_LIMIT).default(DISCOVERY.DEFAULT_LIMIT),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  minScore: z.coerce.number().int().min(0).max(100).default(0),
  /** Result ordering. Only `score` exists today; the enum is the extension point for others. */
  sort: z.enum(['score']).default('score'),
  /** Look somewhere other than the viewer's own city (e.g. someone relocating). Plain text, compared for equality, never as a pattern. */
  city: z
    .string()
    .transform((s) => cleanText(s))
    .pipe(z.string().min(2).max(60).refine((s) => !looksLikeHtml(s), 'City cannot contain HTML'))
    .optional(),
});

export type DiscoverQuery = z.infer<typeof discoverQuerySchema>;
