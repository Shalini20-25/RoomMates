import type { Request, RequestHandler } from 'express';
import { redis } from '@/config/redis';
import { ApiError } from '@/utils/ApiError';

interface LimiterOptions {
  /** Namespace for the Redis key, e.g. "login-ip". */
  name: string;
  windowSeconds: number;
  max: number;
  /** Defaults to the client IP. Return undefined to skip limiting for this request. */
  key?: (req: Request) => string | undefined;
}

/**
 * Fixed-window counter in Redis, shared across API instances.
 * Fails open if Redis is unavailable so an outage doesn't lock everyone out
 * (OTP and login lockouts still protect the sensitive paths).
 */
export function rateLimiter(opts: LimiterOptions): RequestHandler {
  return async (req, res, next) => {
    try {
      const id = opts.key ? opts.key(req) : req.ip;
      if (!id) return next();

      const key = `rl:${opts.name}:${id}`;
      const count = await redis.incr(key);
      if (count === 1) await redis.expire(key, opts.windowSeconds);

      const ttl = await redis.ttl(key);
      res.setHeader('RateLimit-Limit', String(opts.max));
      res.setHeader('RateLimit-Remaining', String(Math.max(opts.max - count, 0)));

      if (count > opts.max) {
        const retryAfter = Math.max(ttl, 1);
        res.setHeader('Retry-After', String(retryAfter));
        return next(ApiError.tooMany('RATE_LIMITED', 'Too many requests. Please slow down.', { retryAfter }));
      }
      next();
    } catch (err) {
      if (err instanceof ApiError) return next(err);
      console.error('[rate-limit] redis error, failing open:', (err as Error).message);
      next();
    }
  };
}

/** Normalised identifier from the body, for per-account limits. */
export const bodyIdentifier =
  (...fields: string[]) =>
  (req: Request): string | undefined => {
    const body = req.body as Record<string, unknown> | undefined;
    for (const f of fields) {
      const v = body?.[f];
      if (typeof v === 'string' && v.trim()) return v.trim().toLowerCase();
    }
    return undefined;
  };
