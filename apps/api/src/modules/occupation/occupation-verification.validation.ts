import { z } from 'zod';
import { env } from '@/config/env';
import { OccupationType } from '@/modules/users/user.model';
import { OccupationDocumentType, OccupationRequestMethod, OccupationRequestStatus } from './occupation-verification.model';

const email = z.string().trim().toLowerCase().email('Enter a valid email').max(254);
const objectId = z.string().regex(/^[a-f0-9]{24}$/, 'Invalid id');

export const declareSchema = z.object({
  type: z.enum(OccupationType),
  title: z.string().trim().max(100).optional(),
  organization: z.string().trim().min(2, 'Enter your organisation or college').max(120),
});

export const orgEmailSendSchema = z.object({ orgEmail: email });
export const orgEmailVerifySchema = z.object({ code: z.string().trim().regex(/^\d{6}$/, 'Code must be 6 digits') });

/**
 * Admins open these links, so only https URLs on an allowlisted storage host are accepted
 * (Cloudinary by default). No credentials in the URL, no arbitrary hosts.
 */
const documentUrl = z
  .string()
  .trim()
  .max(500)
  .refine((raw) => {
    try {
      const u = new URL(raw);
      return u.protocol === 'https:' && !u.username && !u.password && env.OCCUPATION_DOCUMENT_HOSTS.includes(u.hostname.toLowerCase());
    } catch {
      return false;
    }
  }, 'Upload the document through RoomMates and use the link it gives you');

export const documentSchema = z.object({
  documentType: z.enum(OccupationDocumentType),
  documentUrl,
  note: z.string().trim().max(300).optional(),
});

export const requestIdParamSchema = z.object({ id: objectId });

export const adminListQuerySchema = z.object({
  status: z.enum(OccupationRequestStatus).optional(),
  method: z.enum(OccupationRequestMethod).optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const approveSchema = z.object({ note: z.string().trim().max(300).optional() });
export const rejectSchema = z.object({ reason: z.string().trim().min(5, 'Give the user a reason').max(300) });
