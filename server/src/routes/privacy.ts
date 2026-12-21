import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../auth/session.js';
import { query, withTransaction } from '../db.js';

export const privacyRouter = Router();
privacyRouter.use(requireAuth);

const deleteDataSchema = z.object({
  confirmDelete: z.literal(true),
});

privacyRouter.get('/summary', async (req, res, next) => {
  try {
    const result = await query<{
      preferences_count: number;
      saved_addresses_count: number;
      history_trips_count: number;
      has_active_trip: boolean;
    }>(
      `SELECT
         (SELECT COUNT(*)::int FROM preferences WHERE user_id = $1) AS preferences_count,
         (SELECT COUNT(*)::int FROM saved_addresses WHERE user_id = $1 AND expires_at > NOW()) AS saved_addresses_count,
         (SELECT COUNT(*)::int FROM trips
           WHERE user_id = $1
             AND history_opt_in = TRUE
             AND status IN ('completed', 'cancelled', 'active')
             AND (expires_at IS NULL OR expires_at > NOW())) AS history_trips_count,
         EXISTS(SELECT 1 FROM trips WHERE user_id = $1 AND status = 'active') AS has_active_trip`,
      [req.authUser!.id]
    );

    const row = result.rows[0];
    res.json({
      preferencesCount: row.preferences_count,
      savedAddressesCount: row.saved_addresses_count,
      historyTripsCount: row.history_trips_count,
      hasActiveTrip: row.has_active_trip,
      retentionDays: {
        historyDefault: 30,
        savedAddressesDefault: 30,
        draftsMinutes: 30,
        placeRefsHours: 2,
      },
    });
  } catch (err) {
    next(err);
  }
});

privacyRouter.delete('/data', async (req, res, next) => {
  try {
    const parsed = deleteDataSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({
        error: 'Explicit confirmDelete=true is required to delete user data.',
      });
      return;
    }

    const userId = req.authUser!.id;

    // Delete strictly user-owned personal records; preserve users, active sessions, and anonymized evaluation_events.
    const deleted = await withTransaction(async (client) => {
      const preferencesRes = await client.query(
        `DELETE FROM preferences WHERE user_id = $1`,
        [userId]
      );
      const savedAddressesRes = await client.query(
        `DELETE FROM saved_addresses WHERE user_id = $1`,
        [userId]
      );
      const tripsRes = await client.query(
        `DELETE FROM trips WHERE user_id = $1`,
        [userId]
      );
      const draftsRes = await client.query(
        `DELETE FROM trip_drafts WHERE user_id = $1`,
        [userId]
      );
      const placeRefsRes = await client.query(
        `DELETE FROM session_place_refs WHERE user_id = $1`,
        [userId]
      );
      const idempotencyRes = await client.query(
        `DELETE FROM idempotency_keys WHERE user_id = $1`,
        [userId]
      );

      return {
        preferences: preferencesRes.rowCount ?? 0,
        savedAddresses: savedAddressesRes.rowCount ?? 0,
        trips: tripsRes.rowCount ?? 0,
        drafts: draftsRes.rowCount ?? 0,
        placeRefs: placeRefsRes.rowCount ?? 0,
        idempotencyKeys: idempotencyRes.rowCount ?? 0,
      };
    });

    res.status(200).json({ deleted });
  } catch (err) {
    next(err);
  }
});
