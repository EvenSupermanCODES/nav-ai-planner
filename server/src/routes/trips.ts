import { createHash } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../auth/session.js';
import { query, withTransaction } from '../db.js';
import { getMapsProvider, withSingleTransientRetry } from '../maps/index.js';
import { MapsError } from '../maps/types.js';
import { computeEtaSummary, normalizeTimezone } from '../services/eta.js';
import { getOwnedPlaceRefs } from '../services/placeRefs.js';

export const tripsRouter = Router();
tripsRouter.use(requireAuth);

const stopInputSchema = z.union([
  z.string().regex(/^[a-z0-9_-]{2,24}$/),
  z.object({
    refId: z.string().regex(/^[a-z0-9_-]{2,24}$/),
    visitMinutes: z.number().int().min(0).max(180).default(10),
  }),
]);

const manualPlanSchema = z.object({
  mode: z.literal('manual'),
  originRef: z.string().regex(/^[a-z0-9_-]{2,24}$/),
  stops: z.array(stopInputSchema).max(6).default([]),
  destinationRef: z.string().regex(/^[a-z0-9_-]{2,24}$/),
  deadlineUtc: z.string().datetime().nullable().optional(),
  timezone: z.string().max(64).optional(),
});

const confirmSchema = z.object({
  draft: z.string().uuid(),
  version: z.number().int().min(1),
  confirmed: z.literal(true),
  historyOptIn: z.boolean().default(false),
});

interface DraftPreviewPayload {
  origin: { refId: string; label: string; formattedAddress: string; lat: number; lng: number };
  stops: Array<{
    refId: string;
    placeId: string;
    label: string;
    formattedAddress: string;
    lat: number;
    lng: number;
    visitMinutes: number;
    accessibilityStatus: 'accessible' | 'limited' | 'not_accessible' | 'unknown';
  }>;
  destination: {
    refId: string;
    placeId: string;
    label: string;
    formattedAddress: string;
    lat: number;
    lng: number;
    accessibilityStatus: 'accessible' | 'limited' | 'not_accessible' | 'unknown';
  };
  distanceM: number;
  driveDurationS: number;
  visitDurationS: number;
  totalDurationS: number;
  etaUtc: string;
  etaLocal: string;
  timezone: string;
  deadlineUtc: string | null;
  deadlineFeasible: boolean | null;
  slackMinutes: number | null;
  encodedPolyline: string;
  legs: Array<{ distanceM: number; durationS: number }>;
  providerMode: 'live' | 'fixture';
  retries: number;
}

tripsRouter.post('/plan', async (req, res, next) => {
  try {
    if (req.body?.mode !== 'manual') {
      res.status(501).json({ error: 'AI planner mode is scheduled for Day 2; use mode="manual" for Milestone 1.' });
      return;
    }

    const parsed = manualPlanSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: 'Invalid manual plan request.', details: parsed.error.flatten().fieldErrors });
      return;
    }

    const userId = req.authUser!.id;
    const normalizedStops = parsed.data.stops.map((s) =>
      typeof s === 'string' ? { refId: s, visitMinutes: 10 } : s
    );

    const allRefIds = [
      parsed.data.originRef,
      ...normalizedStops.map((s) => s.refId),
      parsed.data.destinationRef,
    ];
    const ownedMap = await getOwnedPlaceRefs(userId, allRefIds);

    const missing = allRefIds.filter((id) => !ownedMap.has(id));
    if (missing.length > 0) {
      res.status(400).json({
        error: 'One or more place references are invalid, expired, or not owned by this session.',
        invalidRefs: missing,
      });
      return;
    }

    const origin = ownedMap.get(parsed.data.originRef)!;
    const destination = ownedMap.get(parsed.data.destinationRef)!;
    const stopRefs = normalizedStops.map((s) => ({
      ...ownedMap.get(s.refId)!,
      visitMinutes: s.visitMinutes,
    }));

    const maps = getMapsProvider();
    const { result: route, retries } = await withSingleTransientRetry(() =>
      maps.computeRoute(
        { placeId: origin.placeId, lat: origin.lat, lng: origin.lng, label: origin.label },
        stopRefs.map((s) => ({ placeId: s.placeId, lat: s.lat, lng: s.lng, label: s.label })),
        { placeId: destination.placeId, lat: destination.lat, lng: destination.lng, label: destination.label }
      )
    );

    const timezone = normalizeTimezone(parsed.data.timezone);
    const eta = computeEtaSummary({
      driveDurationS: route.driveDurationS,
      remainingVisitMinutes: stopRefs.map((s) => s.visitMinutes),
      deadlineUtc: parsed.data.deadlineUtc ?? null,
      timezone,
    });

    const preview: DraftPreviewPayload = {
      origin: {
        refId: origin.refId,
        label: origin.label,
        formattedAddress: origin.formattedAddress,
        lat: origin.lat,
        lng: origin.lng,
      },
      stops: stopRefs.map((s) => ({
        refId: s.refId,
        placeId: s.placeId,
        label: s.label,
        formattedAddress: s.formattedAddress,
        lat: s.lat,
        lng: s.lng,
        visitMinutes: s.visitMinutes,
        accessibilityStatus: s.accessibilityStatus,
      })),
      destination: {
        refId: destination.refId,
        placeId: destination.placeId,
        label: destination.label,
        formattedAddress: destination.formattedAddress,
        lat: destination.lat,
        lng: destination.lng,
        accessibilityStatus: destination.accessibilityStatus,
      },
      distanceM: route.distanceM,
      driveDurationS: eta.driveDurationS,
      visitDurationS: eta.visitDurationS,
      totalDurationS: eta.totalDurationS,
      etaUtc: eta.etaUtc,
      etaLocal: eta.etaLocal,
      timezone: eta.timezone,
      deadlineUtc: eta.deadlineUtc,
      deadlineFeasible: eta.deadlineFeasible,
      slackMinutes: eta.slackMinutes,
      encodedPolyline: route.encodedPolyline,
      legs: route.legs,
      providerMode: route.providerMode,
      retries,
    };

    const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const inserted = await query<{ id: string; version: number }>(
      `INSERT INTO trip_drafts
         (user_id, version, mode, status, origin_ref, destination_ref, resolved_stops_json, deadline_utc, timezone, preview_json, expires_at)
       VALUES ($1, 1, 'manual', 'ready', $2, $3, $4::jsonb, $5, $6, $7::jsonb, $8)
       RETURNING id, version`,
      [
        userId,
        origin.refId,
        destination.refId,
        JSON.stringify(preview.stops),
        eta.deadlineUtc,
        timezone,
        JSON.stringify(preview),
        expiresAt,
      ]
    );

    res.json({
      draft: inserted.rows[0].id,
      version: inserted.rows[0].version,
      mode: 'manual',
      status: 'ready',
      preview,
    });
  } catch (err) {
    if (err instanceof MapsError) {
      const status = err.code === 'QUOTA_EXHAUSTED' ? 503 : 502;
      res.status(status).json({ error: err.message, code: err.code });
      return;
    }
    next(err);
  }
});

tripsRouter.post('/confirm', async (req, res, next) => {
  try {
    const idemKey = req.get('Idempotency-Key')?.trim();
    if (!idemKey || idemKey.length < 8 || idemKey.length > 128) {
      res.status(400).json({ error: 'Header Idempotency-Key (8-128 chars) is required.' });
      return;
    }

    const parsed = confirmSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: 'Invalid confirmation payload.' });
      return;
    }

    const userId = req.authUser!.id;
    const { draft: draftId, version, historyOptIn } = parsed.data;
    const requestHash = createHash('sha256')
      .update(JSON.stringify({ draftId, version, confirmed: true, historyOptIn }))
      .digest('hex');

    const outcome = await withTransaction(async (client) => {
      // Serialize concurrent retries for the same (user, operation, idemKey)
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
        `${userId}:trip_confirm:${idemKey}`,
      ]);

      // 1. Check idempotency record BEFORE stale-version check
      const existingIdem = await client.query<{
        request_hash: string;
        response_status: number;
        response_body: unknown;
      }>(
        `SELECT request_hash, response_status, response_body
         FROM idempotency_keys
         WHERE user_id = $1 AND operation = 'trip_confirm' AND idem_key = $2 AND expires_at > NOW()`,
        [userId, idemKey]
      );

      if (existingIdem.rows[0]) {
        if (existingIdem.rows[0].request_hash !== requestHash) {
          return {
            status: 409,
            body: { error: 'Idempotency-Key reused with a different request payload.' },
          };
        }
        return {
          status: existingIdem.rows[0].response_status,
          body: existingIdem.rows[0].response_body,
        };
      }

      // 2. Lock and verify draft ownership + version
      const draftRes = await client.query<{
        id: string;
        version: number;
        status: string;
        expires_at: Date;
        preview_json: DraftPreviewPayload | null;
      }>(
        `SELECT id, version, status, expires_at, preview_json
         FROM trip_drafts
         WHERE id = $1 AND user_id = $2
         FOR UPDATE`,
        [draftId, userId]
      );

      const draftRow = draftRes.rows[0];
      if (!draftRow) {
        return { status: 404, body: { error: 'Draft not found.' } };
      }
      if (new Date(draftRow.expires_at).getTime() <= Date.now()) {
        await client.query(`UPDATE trip_drafts SET status = 'expired', updated_at = NOW() WHERE id = $1`, [draftId]);
        return { status: 410, body: { error: 'Draft has expired. Please replan.' } };
      }
      if (draftRow.status !== 'ready' || draftRow.version !== version) {
        return { status: 409, body: { error: 'Stale draft version or draft already processed.' } };
      }
      if (!draftRow.preview_json) {
        return { status: 409, body: { error: 'Draft has no verified route preview to confirm.' } };
      }

      const p = draftRow.preview_json;
      const tripExpiresAt = historyOptIn ? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString() : null;

      // Mark any prior active trip as cancelled so only one trip is active at a time
      await client.query(
        `UPDATE trips SET status = 'cancelled', updated_at = NOW()
         WHERE user_id = $1 AND status = 'active'`,
        [userId]
      );

      const tripInsert = await client.query<{ id: string; status: string; version: number }>(
        `INSERT INTO trips (
           user_id, draft_id, version, status,
           origin_label, origin_lat, origin_lng,
           destination_place_id, destination_label, destination_lat, destination_lng,
           deadline_utc, timezone, distance_m, drive_duration_s, visit_duration_s,
           encoded_polyline, provider_mode, history_opt_in, expires_at
         )
         VALUES ($1, $2, 1, 'active', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
         RETURNING id, status, version`,
        [
          userId,
          draftId,
          p.origin.label,
          p.origin.lat,
          p.origin.lng,
          p.destination.placeId,
          p.destination.label,
          p.destination.lat,
          p.destination.lng,
          p.deadlineUtc,
          p.timezone,
          p.distanceM,
          p.driveDurationS,
          p.visitDurationS,
          p.encodedPolyline,
          p.providerMode,
          historyOptIn,
          tripExpiresAt,
        ]
      );

      const trip = tripInsert.rows[0];
      for (let i = 0; i < p.stops.length; i++) {
        const s = p.stops[i];
        await client.query(
          `INSERT INTO trip_stops
             (trip_id, position, place_ref, place_id, label, formatted_address, lat, lng, visit_minutes, accessibility_status)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [trip.id, i + 1, s.refId, s.placeId, s.label, s.formattedAddress, s.lat, s.lng, s.visitMinutes, s.accessibilityStatus]
        );
      }

      await client.query(`UPDATE trip_drafts SET status = 'confirmed', updated_at = NOW() WHERE id = $1`, [draftId]);

      const responseBody = {
        id: trip.id,
        status: trip.status,
        version: trip.version,
        historyOptIn,
        preview: p,
      };

      const idemExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
      await client.query(
        `INSERT INTO idempotency_keys (user_id, operation, idem_key, request_hash, response_status, response_body, expires_at)
         VALUES ($1, 'trip_confirm', $2, $3, 201, $4::jsonb, $5)`,
        [userId, idemKey, requestHash, JSON.stringify(responseBody), idemExpiresAt]
      );

      return { status: 201, body: responseBody };
    });

    res.status(outcome.status).json(outcome.body);
  } catch (err) {
    next(err);
  }
});

tripsRouter.get('/active', async (req, res, next) => {
  try {
    const tripRes = await query<{
      id: string;
      version: number;
      status: string;
      origin_label: string;
      origin_lat: number;
      origin_lng: number;
      destination_label: string;
      destination_lat: number;
      destination_lng: number;
      distance_m: number;
      drive_duration_s: number;
      visit_duration_s: number;
      encoded_polyline: string | null;
      provider_mode: string;
      deadline_utc: Date | null;
      timezone: string;
      history_opt_in: boolean;
    }>(
      `SELECT id, version, status, origin_label, origin_lat, origin_lng,
              destination_label, destination_lat, destination_lng,
              distance_m, drive_duration_s, visit_duration_s,
              encoded_polyline, provider_mode, deadline_utc, timezone, history_opt_in
       FROM trips
       WHERE user_id = $1 AND status = 'active'
       ORDER BY created_at DESC
       LIMIT 1`,
      [req.authUser!.id]
    );

    const trip = tripRes.rows[0];
    if (!trip) {
      res.json({ trip: null });
      return;
    }

    const stopsRes = await query<{
      id: string;
      position: number;
      place_ref: string | null;
      label: string;
      formatted_address: string | null;
      lat: number;
      lng: number;
      visit_minutes: number;
      accessibility_status: string;
      completed_at: Date | null;
    }>(
      `SELECT id, position, place_ref, label, formatted_address, lat, lng, visit_minutes, accessibility_status, completed_at
       FROM trip_stops
       WHERE trip_id = $1
       ORDER BY position ASC`,
      [trip.id]
    );

    const remainingVisitMinutes = stopsRes.rows
      .filter((s) => !s.completed_at)
      .map((s) => s.visit_minutes);

    const eta = computeEtaSummary({
      driveDurationS: trip.drive_duration_s,
      remainingVisitMinutes,
      deadlineUtc: trip.deadline_utc ? new Date(trip.deadline_utc).toISOString() : null,
      timezone: trip.timezone,
    });

    res.json({
      trip: {
        id: trip.id,
        version: trip.version,
        status: trip.status,
        origin: { label: trip.origin_label, lat: trip.origin_lat, lng: trip.origin_lng },
        destination: { label: trip.destination_label, lat: trip.destination_lat, lng: trip.destination_lng },
        stops: stopsRes.rows,
        distanceM: trip.distance_m,
        encodedPolyline: trip.encoded_polyline,
        providerMode: trip.provider_mode,
        historyOptIn: trip.history_opt_in,
        ...eta,
      },
    });
  } catch (err) {
    next(err);
  }
});