import cookieParser from 'cookie-parser';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { env } from '@/config/env';
import { errorHandler, notFoundHandler } from '@/middlewares/errorHandler';
import authRoutes from '@/modules/auth/auth.routes';

export function createApp(): Express {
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

  app.use('/api/v1/auth', authRoutes);
  // Future modules mount here: /api/v1/swipe, /chat, /listings, /matching ...

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
