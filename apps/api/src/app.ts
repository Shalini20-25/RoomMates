import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { env } from '@/config/env';
import { errorHandler, notFoundHandler } from '@/middlewares/errorHandler';
import { registerAuditListeners } from '@/modules/audit/audit.listeners';
import adminRoutes from '@/modules/admin/admin.routes';
import authRoutes from '@/modules/auth/auth.routes';
import oauthRoutes from '@/modules/auth/oauth/oauth.routes';
import { matchingRouter } from '@/modules/matching/matching.routes';
import { onboardingRouter } from '@/modules/onboarding/onboarding.routes';
import { profileRouter } from '@/modules/profile/profile.routes';
import { occupationRouter } from '@/modules/occupation/occupation-verification.routes';

export function createApp(): Express {
  registerAuditListeners(); // audit is always on, for every entry point that builds the app
  const app = express();

  app.set('trust proxy', 1); // behind one reverse proxy / load balancer, so req.ip is the real client
  app.disable('x-powered-by');

  app.use(helmet());
  app.use(cors({ origin: env.CLIENT_URL, credentials: true }));
  app.use(express.json({ limit: '10kb' }));
  app.use(cookieParser());

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  app.use('/api/v1/auth/oauth', oauthRoutes);
  app.use('/api/v1/auth', authRoutes);
  app.use('/api/v1/occupation', occupationRouter);
  app.use('/api/v1/profile', profileRouter);
  app.use('/api/v1/onboarding', onboardingRouter);
  app.use('/api/v1/matches', matchingRouter);
  app.use('/api/v1/admin', adminRoutes);
  // Future modules mount here: /api/v1/swipe, /chat, /listings, /matching ...

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
