import type { RequestHandler } from 'express';
import { ApiError } from '@/utils/ApiError';
import { UserModel, type Role } from '@/modules/users/user.model';

/**
 * Re-checks the role against the database instead of trusting the JWT claim. For high-privilege
 * routes this closes the window (up to the 15-minute token lifetime) in which a demoted admin
 * could keep acting on a token minted when they still had the role.
 */
export const requireFreshRole =
  (...roles: Role[]): RequestHandler =>
  async (req, _res, next) => {
    try {
      if (!req.auth) throw ApiError.unauthorized();
      const user = await UserModel.findById(req.auth.userId).select('role').lean();
      if (!user || !roles.includes(user.role)) throw ApiError.forbidden('INSUFFICIENT_ROLE', 'You do not have permission to do this');
      next();
    } catch (err) {
      next(err);
    }
  };
