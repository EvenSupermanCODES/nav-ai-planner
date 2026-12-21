import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../auth/session.js';
import { query } from '../db.js';

export const preferencesRouter = Router();
preferencesRouter.use(requireAuth);

const preferenceKeySchema = z.enum(['coffeeChain', 'avoidTolls', 'accessibilityNeed']);

const upsertPreferenceBodySchema = z.object({
  value: z.string().trim().min(1).max(80),
  consentConfirmed: z.literal(true),
});

interface PreferenceRow {
  key: 'coffeeChain' | 'avoidTolls' | 'accessibilityNeed';
  value: string;
  consent_given_at: Date;
  updated_at: Date;
}

function serializePreference(row: PreferenceRow) {
  return {
    key: row.key,
    value: row.value,
    consentGivenAt: new Date(row.consent_given_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

preferencesRouter.get('/', async (req, res, next) => {
  try {
    const result = await query<PreferenceRow>(
      `SELECT key, value, consent_given_at, updated_at
       FROM preferences
       WHERE user_id = $1
       ORDER BY key ASC`,
      [req.authUser!.id]
    );

    res.json({
      preferences: result.rows.map(serializePreference),
    });
  } catch (err) {
    next(err);
  }
});

preferencesRouter.put('/:key', async (req, res, next) => {
  try {
    const keyParsed = preferenceKeySchema.safeParse(req.params.key);
    if (!keyParsed.success) {
      res.status(400).json({
        error: 'Invalid preference key. Allowed keys: coffeeChain, avoidTolls, accessibilityNeed.',
      });
      return;
    }

    const bodyParsed = upsertPreferenceBodySchema.safeParse(req.body);
    if (!bodyParsed.success) {
      res.status(422).json({
        error: 'Invalid preference payload. Explicit consentConfirmed=true and value (1-80 chars) are required.',
        details: bodyParsed.error.flatten().fieldErrors,
      });
      return;
    }

    const key = keyParsed.data;
    const { value } = bodyParsed.data;

    if (key === 'avoidTolls' && value !== 'true' && value !== 'false') {
      res.status(422).json({
        error: 'Preference avoidTolls must be "true" or "false".',
      });
      return;
    }

    const result = await query<PreferenceRow>(
      `INSERT INTO preferences (user_id, key, value, consent_given_at, updated_at)
       VALUES ($1, $2, $3, NOW(), NOW())
       ON CONFLICT (user_id, key)
       DO UPDATE SET
         value = EXCLUDED.value,
         consent_given_at = NOW(),
         updated_at = NOW()
       RETURNING key, value, consent_given_at, updated_at`,
      [req.authUser!.id, key, value]
    );

    res.status(200).json({
      preference: serializePreference(result.rows[0]),
    });
  } catch (err) {
    next(err);
  }
});

preferencesRouter.delete('/:key', async (req, res, next) => {
  try {
    const keyParsed = preferenceKeySchema.safeParse(req.params.key);
    if (!keyParsed.success) {
      res.status(400).json({
        error: 'Invalid preference key. Allowed keys: coffeeChain, avoidTolls, accessibilityNeed.',
      });
      return;
    }

    const result = await query(
      `DELETE FROM preferences
       WHERE user_id = $1 AND key = $2`,
      [req.authUser!.id, keyParsed.data]
    );

    if ((result.rowCount ?? 0) === 0) {
      res.status(404).json({ error: 'Preference not found.' });
      return;
    }

    res.status(204).send();
  } catch (err) {
    next(err);
  }
});
