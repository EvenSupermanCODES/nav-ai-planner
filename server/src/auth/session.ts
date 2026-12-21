import { createHmac, randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { config } from '../config.js';
import { query } from '../db.js';

export const SESSION_COOKIE_NAME = 'hariat_sid';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24h

export function hashSessionToken(rawToken: string): string {
  return createHmac('sha256', config.SESSION_SECRET).update(rawToken).digest('hex');
}

export async function createSession(userId: string): Promise<{ rawToken: string; expiresAt: Date }> {
  const rawToken = randomBytes(32).toString('hex');
  const tokenHash = hashSessionToken(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

  await query(
    `INSERT INTO sessions (token_hash, user_id, expires_at)
     VALUES ($1, $2, $3)`,
    [tokenHash, userId, expiresAt.toISOString()]
  );

  return { rawToken, expiresAt };
}

export async function revokeSession(tokenHash: string): Promise<void> {
  await query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
}

export function setSessionCookie(res: Response, rawToken: string, expiresAt: Date): void {
  res.cookie(SESSION_COOKIE_NAME, rawToken, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.NODE_ENV === 'production',
    path: '/',
    expires: expiresAt,
  });
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.NODE_ENV === 'production',
    path: '/',
  });
}

export function csrfOriginCheck(req: Request, res: Response, next: NextFunction): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
    next();
    return;
  }
  const origin = req.get('origin');
  if (origin && origin !== config.CLIENT_ORIGIN) {
    res.status(403).json({ error: 'Cross-origin request blocked.' });
    return;
  }
  const referer = req.get('referer');
  if (!origin && referer && !referer.startsWith(config.CLIENT_ORIGIN)) {
    res.status(403).json({ error: 'Cross-origin referer blocked.' });
    return;
  }
  next();
}

export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const rawToken = req.cookies?.[SESSION_COOKIE_NAME];
    if (typeof rawToken !== 'string' || rawToken.length < 32) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }

    const tokenHash = hashSessionToken(rawToken);
    const result = await query<{ id: string; username: string; display_name: string }>(
      `SELECT u.id, u.username, u.display_name
       FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = $1 AND s.expires_at > NOW()`,
      [tokenHash]
    );

    const user = result.rows[0];
    if (!user) {
      clearSessionCookie(res);
      res.status(401).json({ error: 'Session expired or invalid.' });
      return;
    }

    req.authUser = {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
    };
    req.sessionTokenHash = tokenHash;
    next();
  } catch (err) {
    next(err);
  }
}