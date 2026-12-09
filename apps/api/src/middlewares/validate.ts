import type { RequestHandler } from 'express';
import type { ZodTypeAny } from 'zod';
import { ApiError } from '@/utils/ApiError';

interface Schemas {
  body?: ZodTypeAny;
  params?: ZodTypeAny;
  query?: ZodTypeAny;
}

/** Parses and replaces req.body / req.params with the validated (and stripped) result. */
export const validate =
  (schemas: Schemas): RequestHandler =>
  (req, _res, next) => {
    for (const part of ['body', 'params', 'query'] as const) {
      const schema = schemas[part];
      if (!schema) continue;
      const result = schema.safeParse(req[part]);
      if (!result.success) {
        const fields: Record<string, string[]> = {};
        for (const issue of result.error.issues) {
          const key = issue.path.join('.') || part;
          (fields[key] ??= []).push(issue.message);
        }
        return next(new ApiError(422, 'VALIDATION_ERROR', 'Invalid request data', { fields }));
      }
      if (part === 'query') Object.assign(req.query, result.data);
      else req[part] = result.data;
    }
    next();
  };
