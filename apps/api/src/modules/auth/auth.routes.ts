import { Router } from 'express';
import { authenticate } from '@/middlewares/authenticate';
import { bodyIdentifier, rateLimiter } from '@/middlewares/rateLimiter';
import { requireVerified } from '@/middlewares/requireVerified';
import { validate } from '@/middlewares/validate';
import * as c from './auth.controller';
import * as v from './auth.validation';

const HOUR = 60 * 60;
const router = Router();

const byIp = (name: string, max: number, windowSeconds = HOUR) => rateLimiter({ name: `${name}:ip`, max, windowSeconds });
const byAccount = (name: string, max: number, ...fields: string[]) =>
  rateLimiter({ name: `${name}:acct`, max, windowSeconds: HOUR, key: bodyIdentifier(...fields) });

/* ---- public ---- */
router.post('/signup', byIp('signup', 10), validate({ body: v.signupSchema }), c.signup);

router.post('/verify-email', byIp('verify-email', 30), validate({ body: v.verifyEmailSchema }), c.verifyEmail);
router.post('/resend-email-otp', byIp('resend-otp', 10), byAccount('resend-otp', 5, 'email'), validate({ body: v.resendEmailOtpSchema }), c.resendEmailOtp);

router.post('/login', byIp('login', 30, 15 * 60), byAccount('login', 20, 'identifier'), validate({ body: v.loginSchema }), c.login);
router.post('/refresh', byIp('refresh', 120, 15 * 60), c.refresh);

router.post('/forgot-password', byIp('forgot', 10), byAccount('forgot', 5, 'email'), validate({ body: v.forgotPasswordSchema }), c.forgotPassword);
router.post('/reset-password', byIp('reset', 20), validate({ body: v.resetPasswordSchema }), c.resetPassword);

/* ---- authenticated ---- */
router.get('/me', authenticate, c.me);
router.post('/logout', authenticate, c.logout);
router.post('/logout-all', authenticate, validate({ body: v.logoutAllSchema }), c.logoutAll);

router.post('/change-password', authenticate, requireVerified, byIp('change-pw', 10), validate({ body: v.changePasswordSchema }), c.changePassword);

router.post('/phone/send-otp', authenticate, requireVerified, byIp('phone-otp', 10), validate({ body: v.sendPhoneOtpSchema }), c.sendPhoneOtp);
router.post('/phone/verify', authenticate, requireVerified, byIp('phone-verify', 30), validate({ body: v.verifyPhoneOtpSchema }), c.verifyPhone);

router.get('/sessions', authenticate, c.sessions);
router.delete('/sessions/:id', authenticate, validate({ params: v.sessionIdParamSchema }), c.revokeSession);

export default router;
