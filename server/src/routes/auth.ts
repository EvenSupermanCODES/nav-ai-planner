import { Router } from 'express';
import { z } from 'zod';
import { config } from '../config.js';
import { query } from '../db.js';
import { verifyPassword } from '../auth/password.js';
import {
  clearSessionCookie,
  createSession,
  hashSessionToken,
  requireAuth,
  revokeSession,
  SESSION_COOKIE_NAME,
  setSessionCookie,
} from '../auth/session.js';

export const authRouter = Router();

const loginSchema = z.object({
  username: z.string().trim().min(3).max(40),
  password: z.string().min(1).max(128),
});

const demoLoginSchema = z.object({
  username: z.enum(['alice', 'bob']),
});

authRouter.post('/login', async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: 'Invalid credentials payload.' });
      return;
    }

    const { username, password } = parsed.data;
    const result = await query<{
      id: string;
      username: string;
      display_name: string;
      password_hash: string;
    }>('SELECT id, username, display_name, password_hash FROM users WHERE username = $1', [
      username.toLowerCase(),
    ]);

    const user = result.rows[0];
    if (!user || !verifyPassword(password, user.password_hash)) {
      res.status(401).json({ error: 'Invalid username or password.' });
      return;
    }

    const { rawToken, expiresAt } = await createSession(user.id);
    setSessionCookie(res, rawToken, expiresAt);
    res.json({
      user: { id: user.id, username: user.username, displayName: user.display_name },
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/demo-login', async (req, res, next) => {
  try {
    if (config.NODE_ENV === 'production') {
      res.status(403).json({ error: 'Demo login disabled in production.' });
      return;
    }

    const parsed = demoLoginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: 'Choose alice or bob.' });
      return;
    }

    const result = await query<{ id: string; username: string; display_name: string }>(
      'SELECT id, username, display_name FROM users WHERE username = $1',
      [parsed.data.username]
    );
    const user = result.rows[0];
    if (!user) {
      res.status(404).json({ error: 'Demo user not seeded. Run npm run seed.' });
      return;
    }

    const { rawToken, expiresAt } = await createSession(user.id);
    setSessionCookie(res, rawToken, expiresAt);
    res.json({
      user: { id: user.id, username: user.username, displayName: user.display_name },
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/logout', async (req, res, next) => {
  try {
    const rawToken = req.cookies?.[SESSION_COOKIE_NAME];
    if (typeof rawToken === 'string' && rawToken.length >= 32) {
      await revokeSession(hashSessionToken(rawToken));
    }
    clearSessionCookie(res);
    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

authRouter.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.authUser });
});