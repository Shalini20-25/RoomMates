import { Router } from 'express';
import { authenticate } from '@/middlewares/authenticate';
import { authorize } from '@/middlewares/authorize';
import { rateLimiter } from '@/middlewares/rateLimiter';
import { requireFreshRole } from '@/middlewares/requireFreshRole';
import { requireVerified } from '@/middlewares/requireVerified';
import { validate } from '@/middlewares/validate';
import { occupationAdminRouter } from '@/modules/occupation/occupation-verification.routes';
import { Role } from '@/modules/users/user.model';
import * as c from './admin.controller';
import * as v from './admin.validation';

const router = Router();

/**
 * Every admin route passes four gates: a valid session, an active verified account, the admin claim in the
 * token, and (fresh from the database) the admin role itself.
 */
router.use(
  authenticate,
  requireVerified,
  authorize(Role.ADMIN),
  requireFreshRole(Role.ADMIN),
  rateLimiter({ name: 'admin:ip', max: 600, windowSeconds: 15 * 60 }),
);

router.get('/users', validate({ query: v.listUsersQuerySchema }), c.listUsers);
router.get('/users/:id', validate({ params: v.userIdParamSchema }), c.getUser);
router.post('/users/:id/suspend', validate({ params: v.userIdParamSchema, body: v.suspendSchema }), c.suspend);
router.post('/users/:id/unsuspend', validate({ params: v.userIdParamSchema, body: v.unsuspendSchema }), c.unsuspend);
router.post('/users/:id/restore', validate({ params: v.userIdParamSchema }), c.restore);
router.post('/users/:id/force-logout', validate({ params: v.userIdParamSchema }), c.forceLogout);

router.get('/audit-logs', validate({ query: v.auditQuerySchema }), c.auditLogs);
router.use('/occupation-requests', occupationAdminRouter);

export default router;
