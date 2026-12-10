import { z } from 'zod';
import { OAUTH_PROVIDERS } from './oauth.providers';

export const providerParamSchema = z.object({ provider: z.enum(OAUTH_PROVIDERS as [string, ...string[]]) });

export const confirmLinkSchema = z.object({
  ticket: z.string().min(20).max(200),
  code: z.string().trim().regex(/^\d{6}$/, 'Code must be 6 digits'),
});

export const resendLinkSchema = z.object({ ticket: z.string().min(20).max(200) });
