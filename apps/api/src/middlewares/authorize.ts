import type { RequestHandler } from 'express';
import { ApiError } from '@/utils/ApiError';
import type { Role } from '@/modules/users/user.model';

/** Role guard. Usage: router.get('/admin/x', authenticate, authorize(Role.ADMIN), handler) */
export const authorize =
  (...allowed: Role[]): RequestHandler =>
  (req, _res, next) => {
    if (!req.auth) return next(ApiError.unauthorized());
    if (!allowed.includes(req.auth.role)) return next(ApiError.forbidden('INSUFFICIENT_ROLE', 'You do not have permission to do this'));
    next();
  };
