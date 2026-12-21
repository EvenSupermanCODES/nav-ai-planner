import express, { type NextFunction, type Request, type Response } from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { rateLimit } from 'express-rate-limit';
import { config } from './config.js';
import { query } from './db.js';
import { csrfOriginCheck } from './auth/session.js';
import { authRouter } from './routes/auth.js';
import { placesRouter } from './routes/places.js';
import { preferencesRouter } from './routes/preferences.js';
import { privacyRouter } from './routes/privacy.js';
import { savedAddressesRouter } from './routes/savedAddresses.js';
import { tripsRouter } from './routes/trips.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(cors({ origin: config.CLIENT_ORIGIN, credentials: true }));
  app.use(express.json({ limit: '64kb' }));
  app.use(cookieParser());
  app.use(
    '/api',
    rateLimit({
      windowMs: 60_000,
      limit: 60,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: 'Rate limit exceeded. Try again shortly.' },
    })
  );
  app.use('/api', csrfOriginCheck);

  app.get('/api/health', async (_req, res) => {
    try {
      await query('SELECT 1');
      res.json({
        ok: true,
        db: 'ok',
        mapsMode: config.MAPS_MODE,
        llmMode: config.LLM_MODE,
      });
    } catch {
      res.status(503).json({ ok: false, db: 'error' });
    }
  });

  app.use('/api/auth', authRouter);
  app.use('/api/places', placesRouter);
  app.use('/api/preferences', preferencesRouter);
  app.use('/api/saved-addresses', savedAddressesRouter);
  app.use('/api/privacy', privacyRouter);
  app.use('/api/trips', tripsRouter);

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const msg = err instanceof Error ? err.message : 'Internal server error';
    console.error('[server-error]', msg);
    res.status(500).json({ error: 'Internal server error.' });
  });

  return app;
}