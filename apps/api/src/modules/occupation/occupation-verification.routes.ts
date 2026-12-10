import { Router } from 'express';
import { authenticate } from '@/middlewares/authenticate';
import { rateLimiter } from '@/middlewares/rateLimiter';
import { requireVerified } from '@/middlewares/requireVerified';
import { validate } from '@/middlewares/validate';
import * as c from './occupation-verification.controller';
import * as v from './occupation-verification.validation';

const HOUR = 60 * 60;
const byIp = (name: string, max: number) => rateLimiter({ name: `${name}:ip`, max, windowSeconds: HOUR });

/** User-facing: mounted at /api/v1/occupation */
export const occupationRouter = Router();
occupationRouter.use(authenticate, requireVerified);

occupationRouter.get('/', c.status);
occupationRouter.put('/declaration', validate({ body: v.declareSchema }), c.declare);
occupationRouter.post('/org-email/send', byIp('occ-org-send', 10), validate({ body: v.orgEmailSendSchema }), c.sendOrgEmailCode);
occupationRouter.post('/org-email/verify', byIp('occ-org-verify', 30), validate({ body: v.orgEmailVerifySchema }), c.verifyOrgEmailCode);
occupationRouter.post('/documents', byIp('occ-doc', 10), validate({ body: v.documentSchema }), c.submitDocument);
occupationRouter.delete('/requests/:id', validate({ params: v.requestIdParamSchema }), c.cancelRequest);

/** Admin review queue: mounted by the admin router at /api/v1/admin/occupation-requests (already behind admin guards). */
export const occupationAdminRouter = Router();
occupationAdminRouter.get('/', validate({ query: v.adminListQuerySchema }), c.adminList);
occupationAdminRouter.get('/:id', validate({ params: v.requestIdParamSchema }), c.adminGet);
occupationAdminRouter.post('/:id/approve', validate({ params: v.requestIdParamSchema, body: v.approveSchema }), c.adminApprove);
occupationAdminRouter.post('/:id/reject', validate({ params: v.requestIdParamSchema, body: v.rejectSchema }), c.adminReject);
