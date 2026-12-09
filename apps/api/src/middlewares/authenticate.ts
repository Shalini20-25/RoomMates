import type { RequestHandler } from 'express';
import { ApiError } from '@/utils/ApiError';
import { isSessionRevoked, verifyAccessToken } from '@/modules/auth/token.service';
import type { Role } from '@/modules/users/user.model';

export interface AuthContext {
  userId: string;
  sessionId: string;
  role: Role;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

/**
 * Verifies the Bearer access token, then checks the Redis revocation flag so that
 * logout / password reset / account deletion take effect immediately instead of
 * waiting for the 15-minute JWT to expire. No database hit on the hot path.
 */
export const authenticate: RequestHandler = async (req, _res, next) => {
  try {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw ApiError.unauthorized('TOKEN_MISSING', 'Missing access token');

    const payload = verifyAccessToken(header.slice(7).trim());
    if (await isSessionRevoked(payload.sid)) {
      throw ApiError.unauthorized('SESSION_REVOKED', 'Session has been revoked. Please log in again.');
    }

    req.auth = { userId: payload.sub, sessionId: payload.sid, role: payload.role };
    next();
  } catch (err) {
    next(err);
  }
};

/** Use after `authenticate` inside controllers. */
export function requireAuth(req: Express.Request): AuthContext {
  if (!req.auth) throw ApiError.unauthorized();
  return req.auth;
}
