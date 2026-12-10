import { z } from 'zod';
import { AccountStatus, Role } from '@/modules/users/user.model';

const objectId = z.string().regex(/^[a-f0-9]{24}$/, 'Invalid id');

export const userIdParamSchema = z.object({ id: objectId });

export const listUsersQuerySchema = z.object({
  q: z.string().trim().max(100).optional(),
  status: z.enum(AccountStatus).optional(),
  role: z.enum(Role).optional(),
  deleted: z.enum(['exclude', 'only', 'include']).default('exclude'),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

export const suspendSchema = z.object({ reason: z.string().trim().min(5, 'Give a reason (min 5 characters)').max(300) });
export const unsuspendSchema = z.object({ note: z.string().trim().max(300).optional() });

export const auditQuerySchema = z.object({
  userId: objectId.optional(),
  action: z.string().trim().max(80).optional(),
  outcome: z.enum(['success', 'failure']).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
