import type { ErrorRequestHandler, RequestHandler } from 'express';
import { isProd } from '@/config/env';
import { ApiError } from '@/utils/ApiError';

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(ApiError.notFound('ROUTE_NOT_FOUND', `Cannot ${req.method} ${req.path}`));
};

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof ApiError) {
    res.status(err.statusCode).json({ error: { code: err.code, message: err.message, details: err.details } });
    return;
  }

  const e = err as { type?: string; code?: number; statusCode?: number };
  if (e.type === 'entity.parse.failed') {
    res.status(400).json({ error: { code: 'INVALID_JSON', message: 'Malformed JSON body' } });
    return;
  }
  if (e.type === 'entity.too.large') {
    res.status(413).json({ error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large' } });
    return;
  }
  if (e.code === 11000) {
    res.status(409).json({ error: { code: 'DUPLICATE', message: 'A record with these details already exists' } });
    return;
  }

  console.error('[unhandled]', err);
  res.status(500).json({
    error: { code: 'INTERNAL_ERROR', message: 'Something went wrong', ...(isProd ? {} : { debug: (err as Error)?.message }) },
  });
};
