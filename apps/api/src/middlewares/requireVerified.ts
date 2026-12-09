import type { RequestHandler } from 'express';
import { ApiError } from '@/utils/ApiError';
import { AccountStatus, UserModel } from '@/modules/users/user.model';

/**
 * Gate for platform routes: the account must exist, be active and have a verified email.
 * One indexed primary-key lookup; apply it after `authenticate`.
 */
export const requireVerified: RequestHandler = async (req, _res, next) => {
  try {
    if (!req.auth) throw ApiError.unauthorized();
    const user = await UserModel.findById(req.auth.userId).select('emailVerifiedAt status').lean();
    if (!user) throw ApiError.unauthorized('ACCOUNT_NOT_FOUND', 'Account no longer exists');
    if (user.status !== AccountStatus.ACTIVE) throw ApiError.forbidden('ACCOUNT_SUSPENDED', 'Your account is suspended');
    if (!user.emailVerifiedAt) throw ApiError.forbidden('EMAIL_NOT_VERIFIED', 'Verify your email to continue');
    next();
  } catch (err) {
    next(err);
  }
};
