import { Router } from 'express';
import { authenticate } from '@/middlewares/authenticate';
import { rateLimiter } from '@/middlewares/rateLimiter';
import { requireVerified } from '@/middlewares/requireVerified';
import { validate } from '@/middlewares/validate';
import * as c from './oauth.controller';
import * as v from './oauth.validation';

const router = Router();
const byIp = (name: string, max: number, windowSeconds = 15 * 60) => rateLimiter({ name: `${name}:ip`, max, windowSeconds });

/* Literal paths are declared before `/:provider` so they are never mistaken for a provider name. */
router.get('/accounts', authenticate, c.accounts);

router.post('/link/confirm', byIp('oauth-link-confirm', 20), validate({ body: v.confirmLinkSchema }), c.confirmLink);
router.post('/link/resend', byIp('oauth-link-resend', 10), validate({ body: v.resendLinkSchema }), c.resendLink);

router.post('/:provider/link', authenticate, requireVerified, byIp('oauth-link-start', 20), validate({ params: v.providerParamSchema }), c.startLink);
router.delete('/:provider', authenticate, requireVerified, validate({ params: v.providerParamSchema }), c.unlink);

router.get('/:provider', byIp('oauth-start', 20), validate({ params: v.providerParamSchema }), c.start);
router.get('/:provider/callback', byIp('oauth-callback', 60), validate({ params: v.providerParamSchema }), c.callback);

export default router;
