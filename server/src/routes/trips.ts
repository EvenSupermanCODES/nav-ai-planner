import { createHash } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { runTripOrchestrator } from '../ai/orchestrator.js';
import type {
  ActivePreference,
  CandidatePlaceSummary,
  DraftPreviewPayload,
} from '../ai/types.js';
import { requireAuth } from '../auth/session.js';
import { config } from '../config.js';
import { query, withTransaction } from '../db.js';
import { fixtureMapsProvider, getMapsProvider, withSingleTransientRetry } from '../maps/index.js';
import { MapsError, type AccessibilityStatus } from '../maps/types.js';
import { computeEtaSummary, normalizeTimezone, reconcileLegDistancesKm } from '../services/eta.js';
import { getOwnedPlaceRefs } from '../services/placeRefs.js';
import {
  computeDistanceFromRouteM,
  MAX_GPS_ACCURACY_M,
  OFF_ROUTE_THRESHOLD_M,
  type LatLng,
} from '../services/routeGeometry.js';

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

const aiPlanSchema = z.object({
  mode: z.literal('ai'),
  originRef: z.string().regex(/^[a-z0-9_-]{2,24}$/),
  prompt: z.string().trim().min(1).max(500),
  draftId: z.string().uuid().optional(),
  selectedRefId: z.string().regex(/^[a-z0-9_-]{2,24}$/).optional(),
  deadlineUtc: z.string().datetime().nullable().optional(),
  timezone: z.string().max(64).optional(),
  simulateTransientRouteFailure: z.boolean().optional(),
});

const confirmSchema = z.object({
  draft: z.string().uuid(),
  version: z.number().int().min(1),
  confirmed: z.literal(true),
  historyOptIn: z.boolean().default(false),
});

const tripLocationSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  accuracyM: z.number().finite().min(0),
  simulated: z.boolean().optional(),
});

const uuidParamSchema = z.string().uuid();

interface ActiveTripRow {
  id: string;
  version: number;
  status: string;
  origin_label: string;
  origin_lat: number;
  origin_lng: number;
  destination_label: string;
  destination_lat: number;
  destination_lng: number;
  destination_accessibility_status: string | null;
  distance_m: number;
  drive_duration_s: number;
  visit_duration_s: number;
  encoded_polyline: string | null;
  provider_mode: string;
  deadline_utc: Date | null;
  timezone: string;
  history_opt_in: boolean;
}

function normalizeAccessibilityStatus(raw: string | null | undefined): AccessibilityStatus {
  if (raw === 'accessible' || raw === 'limited' || raw === 'not_accessible') {
    return raw;
  }
  return 'unknown';
}

interface TripStopRow {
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
}

function buildActiveTripPayload(trip: ActiveTripRow, stops: TripStopRow[]) {
  const remainingVisitMinutes = stops
    .filter((s) => !s.completed_at)
    .map((s) => s.visit_minutes);

  const eta = computeEtaSummary({
    driveDurationS: trip.drive_duration_s,
    remainingVisitMinutes,
    deadlineUtc: trip.deadline_utc ? new Date(trip.deadline_utc).toISOString() : null,
    timezone: trip.timezone,
  });

  return {
    trip: {
      id: trip.id,
      version: trip.version,
      status: trip.status,
      origin: { label: trip.origin_label, lat: trip.origin_lat, lng: trip.origin_lng },
      destination: {
        label: trip.destination_label,
        lat: trip.destination_lat,
        lng: trip.destination_lng,
        accessibilityStatus: normalizeAccessibilityStatus(trip.destination_accessibility_status),
      },
      stops,
      distanceM: trip.distance_m,
      encodedPolyline: trip.encoded_polyline,
      providerMode: trip.provider_mode,
      historyOptIn: trip.history_opt_in,
      etaSummary: eta,
      ...eta,
    },
    eta,
  };
}

tripsRouter.post('/plan', async (req, res, next) => {
  try {
    if (req.body?.mode === 'ai') {
      const parsed = aiPlanSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(422).json({
          error: 'Invalid AI plan request.',
          details: parsed.error.flatten().fieldErrors,
        });
        return;
      }

      if (parsed.data.simulateTransientRouteFailure) {
        if (config.MAPS_MODE !== 'fixture') {
          res.status(400).json({
            error: 'simulateTransientRouteFailure is only permitted when MAPS_MODE=fixture.',
          });
          return;
        }
        fixtureMapsProvider.armTransientRouteFailureOnce();
      }

      const userId = req.authUser!.id;
      const refsToVerify = [parsed.data.originRef];
      if (parsed.data.selectedRefId) {
        refsToVerify.push(parsed.data.selectedRefId);
      }

      const ownedMap = await getOwnedPlaceRefs(userId, refsToVerify);
      const missingRefs = refsToVerify.filter((id) => !ownedMap.has(id));
      if (missingRefs.length > 0) {
        res.status(400).json({
          error: 'One or more place references are invalid, expired, or not owned by this session.',
          invalidRefs: missingRefs,
        });
        return;
      }

      const origin = ownedMap.get(parsed.data.originRef)!;

      let priorContext:
        | {
            draftId: string;
            pendingQuestion: string | null;
            candidateRefs: CandidatePlaceSummary[];
            pendingQueries: string[];
            selectedRefId?: string;
          }
        | undefined;
      let effectiveDeadlineUtc: string | null = parsed.data.deadlineUtc ?? null;
      let effectiveTimezone = normalizeTimezone(parsed.data.timezone);

      if (parsed.data.draftId) {
        const draftRes = await query<{
          id: string;
          version: number;
          status: string;
          pending_question: string | null;
          candidate_refs_json: CandidatePlaceSummary[] | null;
          pending_queries_json: string[] | null;
          deadline_utc: Date | null;
          timezone: string;
          expires_at: Date;
        }>(
          `SELECT id, version, status, pending_question, candidate_refs_json, pending_queries_json, deadline_utc, timezone, expires_at
           FROM trip_drafts
           WHERE id = $1 AND user_id = $2`,
          [parsed.data.draftId, userId]
        );

        const draftRow = draftRes.rows[0];
        if (!draftRow) {
          res.status(404).json({ error: 'Draft not found.' });
          return;
        }
        if (new Date(draftRow.expires_at).getTime() <= Date.now()) {
          await query(
            `UPDATE trip_drafts SET status = 'expired', updated_at = NOW() WHERE id = $1`,
            [draftRow.id]
          );
          res.status(410).json({ error: 'Draft has expired. Please start a new plan.' });
          return;
        }
        if (draftRow.status !== 'clarifying') {
          res.status(409).json({ error: 'Draft is not awaiting clarification.' });
          return;
        }

        const candidateRefs: CandidatePlaceSummary[] = Array.isArray(draftRow.candidate_refs_json)
          ? [...draftRow.candidate_refs_json]
          : [];

        if (
          parsed.data.selectedRefId &&
          !candidateRefs.some((c) => c.refId === parsed.data.selectedRefId)
        ) {
          const selected = ownedMap.get(parsed.data.selectedRefId)!;
          candidateRefs.push({
            refId: selected.refId,
            label: selected.label,
            formattedAddress: selected.formattedAddress,
            accessibilityStatus: selected.accessibilityStatus,
          });
        }

        const pendingQueries = Array.isArray(draftRow.pending_queries_json)
          ? draftRow.pending_queries_json.filter((q): q is string => typeof q === 'string')
          : [];

        if (parsed.data.deadlineUtc === undefined && draftRow.deadline_utc) {
          effectiveDeadlineUtc = new Date(draftRow.deadline_utc).toISOString();
        }
        if (!parsed.data.timezone && draftRow.timezone) {
          effectiveTimezone = normalizeTimezone(draftRow.timezone);
        }

        priorContext = {
          draftId: draftRow.id,
          pendingQuestion: draftRow.pending_question,
          candidateRefs,
          pendingQueries,
          selectedRefId: parsed.data.selectedRefId,
        };
      }

      const result = await runTripOrchestrator({
        userId,
        originRef: origin.refId,
        originLabel: origin.label,
        originCoords: { lat: origin.lat, lng: origin.lng },
        prompt: parsed.data.prompt,
        deadlineUtc: effectiveDeadlineUtc,
        timezone: effectiveTimezone,
        priorContext,
      });

      if (result.status === 'fallback_manual') {
        res.status(503).json({
          status: 'fallback_manual',
          fallbackToManual: true,
          code: result.code,
          message: result.message,
          preservedOriginRef: result.preservedOriginRef,
          candidateRefs: result.candidateRefs,
        });
        return;
      }

      const expiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();

      if (parsed.data.draftId) {
        const updated = await query<{ id: string; version: number }>(
          `UPDATE trip_drafts
           SET version = version + 1,
               status = $1,
               origin_ref = $2,
               destination_ref = $3,
               pending_queries_json = $4::jsonb,
               resolved_stops_json = $5::jsonb,
               candidate_refs_json = $6::jsonb,
               active_preferences_json = $7::jsonb,
               pending_question = $8,
               deadline_utc = $9,
               timezone = $10,
               preview_json = $11::jsonb,
               expires_at = $12,
               updated_at = NOW()
           WHERE id = $13 AND user_id = $14 AND status = 'clarifying'
           RETURNING id, version`,
          [
            result.status,
            origin.refId,
            result.status === 'ready' ? result.destinationRef : null,
            JSON.stringify(result.status === 'clarifying' ? result.pendingQueries : []),
            JSON.stringify(result.status === 'ready' ? result.preview.stops : []),
            JSON.stringify(result.candidateRefs),
            JSON.stringify(result.activePreferences),
            result.status === 'clarifying' ? result.question : null,
            result.status === 'ready' ? result.preview.deadlineUtc : effectiveDeadlineUtc,
            effectiveTimezone,
            result.status === 'ready' ? JSON.stringify(result.preview) : null,
            expiresAt,
            parsed.data.draftId,
            userId,
          ]
        );

        if (updated.rowCount === 0) {
          res.status(409).json({ error: 'Draft state changed concurrently. Please retry.' });
          return;
        }

        if (result.status === 'clarifying') {
          res.json({
            draft: updated.rows[0].id,
            version: updated.rows[0].version,
            mode: 'ai',
            status: 'clarifying',
            question: result.question,
            candidateRefs: result.candidateRefs,
            activePreferences: result.activePreferences,
            promptVersion: result.promptVersion,
            providerMode: result.providerMode,
            toolTelemetry: result.toolTelemetry,
            usage: result.usage,
          });
          return;
        }

        res.json({
          draft: updated.rows[0].id,
          version: updated.rows[0].version,
          mode: 'ai',
          status: 'ready',
          summary: result.summary,
          activePreferences: result.activePreferences,
          candidateRefs: result.candidateRefs,
          preview: result.preview,
          promptVersion: result.promptVersion,
          providerMode: result.providerMode,
          toolTelemetry: result.toolTelemetry,
          usage: result.usage,
        });
        return;
      }

      const inserted = await query<{ id: string; version: number }>(
        `INSERT INTO trip_drafts
           (user_id, version, mode, status, origin_ref, destination_ref, pending_queries_json, resolved_stops_json, candidate_refs_json, active_preferences_json, pending_question, deadline_utc, timezone, preview_json, expires_at)
         VALUES ($1, 1, 'ai', $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb, $9, $10, $11, $12::jsonb, $13)
         RETURNING id, version`,
        [
          userId,
          result.status,
          origin.refId,
          result.status === 'ready' ? result.destinationRef : null,
          JSON.stringify(result.status === 'clarifying' ? result.pendingQueries : []),
          JSON.stringify(result.status === 'ready' ? result.preview.stops : []),
          JSON.stringify(result.candidateRefs),
          JSON.stringify(result.activePreferences),
          result.status === 'clarifying' ? result.question : null,
          result.status === 'ready' ? result.preview.deadlineUtc : effectiveDeadlineUtc,
          effectiveTimezone,
          result.status === 'ready' ? JSON.stringify(result.preview) : null,
          expiresAt,
        ]
      );

      if (result.status === 'clarifying') {
        res.json({
          draft: inserted.rows[0].id,
          version: inserted.rows[0].version,
          mode: 'ai',
          status: 'clarifying',
          question: result.question,
          candidateRefs: result.candidateRefs,
          activePreferences: result.activePreferences,
          promptVersion: result.promptVersion,
          providerMode: result.providerMode,
          toolTelemetry: result.toolTelemetry,
          usage: result.usage,
        });
        return;
      }

      res.json({
        draft: inserted.rows[0].id,
        version: inserted.rows[0].version,
        mode: 'ai',
        status: 'ready',
        summary: result.summary,
        activePreferences: result.activePreferences,
        candidateRefs: result.candidateRefs,
        preview: result.preview,
        promptVersion: result.promptVersion,
        providerMode: result.providerMode,
        toolTelemetry: result.toolTelemetry,
        usage: result.usage,
      });
      return;
    }

    if (req.body?.mode !== 'manual') {
      res.status(422).json({ error: 'Invalid plan mode. Use mode="manual" or mode="ai".' });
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
    const reconciledDistances = reconcileLegDistancesKm(
      route.distanceM,
      route.legs.map((l) => l.distanceM)
    );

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
      displayDistanceKm: reconciledDistances.totalKm,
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
      legs: route.legs.map((leg, idx) => ({
        ...leg,
        displayDistanceKm: reconciledDistances.legKms[idx],
      })),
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
        active_preferences_json: ActivePreference[] | null;
      }>(
        `SELECT id, version, status, expires_at, preview_json, active_preferences_json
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

      // Close out any prior active trip: delete immediately if history_opt_in = FALSE, else mark cancelled
      await client.query(
        `DELETE FROM trips
         WHERE user_id = $1 AND status = 'active' AND history_opt_in = FALSE`,
        [userId]
      );
      await client.query(
        `UPDATE trips SET status = 'cancelled', version = version + 1, updated_at = NOW()
         WHERE user_id = $1 AND status = 'active' AND history_opt_in = TRUE`,
        [userId]
      );

      const tripInsert = await client.query<{ id: string; status: string; version: number }>(
        `INSERT INTO trips (
           user_id, draft_id, version, status,
           origin_label, origin_lat, origin_lng,
           destination_place_id, destination_label, destination_lat, destination_lng,
           deadline_utc, timezone, distance_m, drive_duration_s, visit_duration_s,
           encoded_polyline, provider_mode, active_preferences_json, history_opt_in, expires_at
         )
         VALUES ($1, $2, 1, 'active', $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb, $18, $19)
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
          JSON.stringify(draftRow.active_preferences_json ?? []),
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
    const tripRes = await query<ActiveTripRow>(
      `SELECT t.id, t.version, t.status, t.origin_label, t.origin_lat, t.origin_lng,
              t.destination_label, t.destination_lat, t.destination_lng,
              COALESCE(td.preview_json->'destination'->>'accessibilityStatus', 'unknown') AS destination_accessibility_status,
              t.distance_m, t.drive_duration_s, t.visit_duration_s,
              t.encoded_polyline, t.provider_mode, t.deadline_utc, t.timezone, t.history_opt_in
       FROM trips t
       LEFT JOIN trip_drafts td ON td.id = t.draft_id
       WHERE t.user_id = $1 AND t.status = 'active'
       ORDER BY t.created_at DESC
       LIMIT 1`,
      [req.authUser!.id]
    );

    const trip = tripRes.rows[0];
    if (!trip) {
      res.json({ trip: null });
      return;
    }

    const stopsRes = await query<TripStopRow>(
      `SELECT id, position, place_ref, label, formatted_address, lat, lng, visit_minutes, accessibility_status, completed_at
       FROM trip_stops
       WHERE trip_id = $1
       ORDER BY position ASC`,
      [trip.id]
    );

    const { trip: payload } = buildActiveTripPayload(trip, stopsRes.rows);
    res.json({ trip: payload });
  } catch (err) {
    next(err);
  }
});

tripsRouter.get('/history', async (req, res, next) => {
  try {
    const tripsRes = await query<
      ActiveTripRow & {
        expires_at: Date | null;
        completed_at: Date | null;
        created_at: Date;
        updated_at: Date;
      }
    >(
      `SELECT t.id, t.version, t.status, t.origin_label, t.origin_lat, t.origin_lng,
              t.destination_label, t.destination_lat, t.destination_lng,
              COALESCE(td.preview_json->'destination'->>'accessibilityStatus', 'unknown') AS destination_accessibility_status,
              t.distance_m, t.drive_duration_s, t.visit_duration_s,
              t.encoded_polyline, t.provider_mode, t.deadline_utc, t.timezone, t.history_opt_in,
              t.expires_at, t.completed_at, t.created_at, t.updated_at
       FROM trips t
       LEFT JOIN trip_drafts td ON td.id = t.draft_id
       WHERE t.user_id = $1
         AND t.history_opt_in = TRUE
         AND t.status IN ('completed', 'cancelled', 'active')
         AND (t.expires_at IS NULL OR t.expires_at > NOW())
       ORDER BY t.created_at DESC
       LIMIT 20`,
      [req.authUser!.id]
    );

    if (tripsRes.rows.length === 0) {
      res.json({ trips: [] });
      return;
    }

    const tripIds = tripsRes.rows.map((t) => t.id);
    const stopsRes = await query<TripStopRow & { trip_id: string }>(
      `SELECT id, trip_id, position, place_ref, label, formatted_address, lat, lng, visit_minutes, accessibility_status, completed_at
       FROM trip_stops
       WHERE trip_id = ANY($1::uuid[])
       ORDER BY trip_id, position ASC`,
      [tripIds]
    );

    const stopsByTrip = new Map<string, TripStopRow[]>();
    for (const row of stopsRes.rows) {
      const { trip_id: tripId, ...stop } = row;
      const list = stopsByTrip.get(tripId) ?? [];
      list.push(stop);
      stopsByTrip.set(tripId, list);
    }

    res.json({
      trips: tripsRes.rows.map((trip) => ({
        id: trip.id,
        version: trip.version,
        status: trip.status,
        origin: { label: trip.origin_label, lat: trip.origin_lat, lng: trip.origin_lng },
        destination: {
          label: trip.destination_label,
          lat: trip.destination_lat,
          lng: trip.destination_lng,
          accessibilityStatus: normalizeAccessibilityStatus(trip.destination_accessibility_status),
        },
        stops: stopsByTrip.get(trip.id) ?? [],
        distanceM: trip.distance_m,
        driveDurationS: trip.drive_duration_s,
        visitDurationS: trip.visit_duration_s,
        encodedPolyline: trip.encoded_polyline,
        providerMode: trip.provider_mode,
        timezone: trip.timezone,
        deadlineUtc: trip.deadline_utc ? new Date(trip.deadline_utc).toISOString() : null,
        historyOptIn: trip.history_opt_in,
        expiresAt: trip.expires_at ? new Date(trip.expires_at).toISOString() : null,
        completedAt: trip.completed_at ? new Date(trip.completed_at).toISOString() : null,
        createdAt: new Date(trip.created_at).toISOString(),
        updatedAt: new Date(trip.updated_at).toISOString(),
      })),
    });
  } catch (err) {
    next(err);
  }
});

tripsRouter.delete('/history/:id', async (req, res, next) => {
  try {
    const idParsed = uuidParamSchema.safeParse(req.params.id);
    if (!idParsed.success) {
      res.status(400).json({ error: 'Invalid trip id.' });
      return;
    }

    const result = await query(
      `DELETE FROM trips
       WHERE id = $1 AND user_id = $2 AND history_opt_in = TRUE`,
      [idParsed.data, req.authUser!.id]
    );

    if ((result.rowCount ?? 0) === 0) {
      res.status(404).json({ error: 'Trip history entry not found.' });
      return;
    }

    res.status(204).send();
  } catch (err) {
    next(err);
  }
});

tripsRouter.post('/:id/stops/:stopId/complete', async (req, res, next) => {
  try {
    const tripIdParsed = uuidParamSchema.safeParse(req.params.id);
    const stopIdParsed = uuidParamSchema.safeParse(req.params.stopId);
    if (!tripIdParsed.success || !stopIdParsed.success) {
      res.status(400).json({ error: 'Invalid trip id or stop id.' });
      return;
    }

    const userId = req.authUser!.id;
    const tripId = tripIdParsed.data;
    const stopId = stopIdParsed.data;

    const outcome = await withTransaction(async (client) => {
      const tripRes = await client.query<ActiveTripRow>(
        `SELECT t.id, t.version, t.status, t.origin_label, t.origin_lat, t.origin_lng,
                t.destination_label, t.destination_lat, t.destination_lng,
                COALESCE(td.preview_json->'destination'->>'accessibilityStatus', 'unknown') AS destination_accessibility_status,
                t.distance_m, t.drive_duration_s, t.visit_duration_s,
                t.encoded_polyline, t.provider_mode, t.deadline_utc, t.timezone, t.history_opt_in
         FROM trips t
         LEFT JOIN trip_drafts td ON td.id = t.draft_id
         WHERE t.id = $1 AND t.user_id = $2
         FOR UPDATE OF t`,
        [tripId, userId]
      );

      const trip = tripRes.rows[0];
      if (!trip) {
        return { status: 404, body: { error: 'Trip not found.' } };
      }
      if (trip.status !== 'active') {
        return { status: 409, body: { error: 'Trip is not active.' } };
      }

      const stopUpdate = await client.query<{ id: string }>(
        `UPDATE trip_stops
         SET completed_at = COALESCE(completed_at, NOW())
         WHERE id = $1 AND trip_id = $2
         RETURNING id`,
        [stopId, trip.id]
      );
      if ((stopUpdate.rowCount ?? 0) === 0) {
        return { status: 404, body: { error: 'Trip stop not found.' } };
      }

      const stopsRes = await client.query<TripStopRow>(
        `SELECT id, position, place_ref, label, formatted_address, lat, lng, visit_minutes, accessibility_status, completed_at
         FROM trip_stops
         WHERE trip_id = $1
         ORDER BY position ASC`,
        [trip.id]
      );

      const { eta } = buildActiveTripPayload(trip, stopsRes.rows);

      const updatedTripRes = await client.query<{ version: number }>(
        `UPDATE trips
         SET version = version + 1,
             visit_duration_s = $1,
             updated_at = NOW()
         WHERE id = $2
         RETURNING version`,
        [eta.visitDurationS, trip.id]
      );

      const updatedTrip: ActiveTripRow = {
        ...trip,
        version: updatedTripRes.rows[0].version,
        visit_duration_s: eta.visitDurationS,
      };
      const { trip: payload } = buildActiveTripPayload(updatedTrip, stopsRes.rows);

      return { status: 200, body: { trip: payload } };
    });

    res.status(outcome.status).json(outcome.body);
  } catch (err) {
    next(err);
  }
});

tripsRouter.post('/:id/location', async (req, res, next) => {
  try {
    const tripIdParsed = uuidParamSchema.safeParse(req.params.id);
    if (!tripIdParsed.success) {
      res.status(400).json({ error: 'Invalid trip id.' });
      return;
    }

    const parsed = tripLocationSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({
        error: 'Invalid location update payload.',
        details: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const { lat, lng, accuracyM, simulated } = parsed.data;
    if (accuracyM > MAX_GPS_ACCURACY_M) {
      res.status(422).json({ error: 'GPS accuracy too low (>150m)' });
      return;
    }

    const userId = req.authUser!.id;
    const tripId = tripIdParsed.data;

    const tripRes = await query<ActiveTripRow & { destination_place_id: string | null }>(
      `SELECT t.id, t.version, t.status, t.origin_label, t.origin_lat, t.origin_lng,
              t.destination_place_id, t.destination_label, t.destination_lat, t.destination_lng,
              COALESCE(td.preview_json->'destination'->>'accessibilityStatus', 'unknown') AS destination_accessibility_status,
              t.distance_m, t.drive_duration_s, t.visit_duration_s,
              t.encoded_polyline, t.provider_mode, t.deadline_utc, t.timezone, t.history_opt_in
       FROM trips t
       LEFT JOIN trip_drafts td ON td.id = t.draft_id
       WHERE t.id = $1 AND t.user_id = $2`,
      [tripId, userId]
    );

    const trip = tripRes.rows[0];
    if (!trip) {
      res.status(404).json({ error: 'Trip not found.' });
      return;
    }
    if (trip.status !== 'active') {
      res.status(409).json({ error: 'Trip is not active.' });
      return;
    }

    const stopsRes = await query<TripStopRow & { place_id: string | null }>(
      `SELECT id, position, place_ref, place_id, label, formatted_address, lat, lng, visit_minutes, accessibility_status, completed_at
       FROM trip_stops
       WHERE trip_id = $1
       ORDER BY position ASC`,
      [trip.id]
    );

    const publicStops: TripStopRow[] = stopsRes.rows.map(({ place_id: _placeId, ...stop }) => stop);
    const remainingStopsWithIds = stopsRes.rows.filter((s) => !s.completed_at);

    const fallbackPoints: LatLng[] = [];
    if (Number.isFinite(trip.origin_lat) && Number.isFinite(trip.origin_lng)) {
      fallbackPoints.push({ lat: trip.origin_lat, lng: trip.origin_lng });
    }
    const nextStop = remainingStopsWithIds[0];
    if (nextStop && Number.isFinite(nextStop.lat) && Number.isFinite(nextStop.lng)) {
      fallbackPoints.push({ lat: nextStop.lat, lng: nextStop.lng });
    } else if (Number.isFinite(trip.destination_lat) && Number.isFinite(trip.destination_lng)) {
      fallbackPoints.push({ lat: trip.destination_lat, lng: trip.destination_lng });
    }

    const distanceFromRouteM = computeDistanceFromRouteM(
      { lat, lng },
      trip.encoded_polyline,
      fallbackPoints
    );
    const roundedDistanceM = Math.round(distanceFromRouteM);

    if (distanceFromRouteM <= OFF_ROUTE_THRESHOLD_M) {
      const { trip: payload } = buildActiveTripPayload(trip, publicStops);
      res.json({
        status: 'on_route',
        offRoute: false,
        distanceFromRouteM: roundedDistanceM,
        trip: payload,
      });
      return;
    }

    const maps = getMapsProvider();
    const { result: route } = await withSingleTransientRetry(() =>
      maps.computeRoute(
        { lat, lng, label: 'Current Location' },
        remainingStopsWithIds.map((s) => ({
          placeId: s.place_id ?? undefined,
          lat: s.lat,
          lng: s.lng,
          label: s.label,
        })),
        {
          placeId: trip.destination_place_id ?? undefined,
          lat: trip.destination_lat,
          lng: trip.destination_lng,
          label: trip.destination_label,
        }
      )
    );

    const outcome = await withTransaction(async (client) => {
      const lockedRes = await client.query<ActiveTripRow>(
        `SELECT t.id, t.version, t.status, t.origin_label, t.origin_lat, t.origin_lng,
                t.destination_label, t.destination_lat, t.destination_lng,
                COALESCE(td.preview_json->'destination'->>'accessibilityStatus', 'unknown') AS destination_accessibility_status,
                t.distance_m, t.drive_duration_s, t.visit_duration_s,
                t.encoded_polyline, t.provider_mode, t.deadline_utc, t.timezone, t.history_opt_in
         FROM trips t
         LEFT JOIN trip_drafts td ON td.id = t.draft_id
         WHERE t.id = $1 AND t.user_id = $2
         FOR UPDATE OF t`,
        [tripId, userId]
      );

      const lockedTrip = lockedRes.rows[0];
      if (!lockedTrip) {
        return { status: 404, body: { error: 'Trip not found.' } };
      }
      if (lockedTrip.status !== 'active') {
        return { status: 409, body: { error: 'Trip is not active.' } };
      }

      const latestStopsRes = await client.query<TripStopRow>(
        `SELECT id, position, place_ref, label, formatted_address, lat, lng, visit_minutes, accessibility_status, completed_at
         FROM trip_stops
         WHERE trip_id = $1
         ORDER BY position ASC`,
        [lockedTrip.id]
      );

      const remainingVisitMinutes = latestStopsRes.rows
        .filter((s) => !s.completed_at)
        .map((s) => s.visit_minutes);

      const eta = computeEtaSummary({
        driveDurationS: route.driveDurationS,
        remainingVisitMinutes,
        deadlineUtc: lockedTrip.deadline_utc ? new Date(lockedTrip.deadline_utc).toISOString() : null,
        timezone: lockedTrip.timezone,
      });

      const updatedRes = await client.query<{ version: number }>(
        `UPDATE trips
         SET version = version + 1,
             distance_m = $1,
             drive_duration_s = $2,
             visit_duration_s = $3,
             encoded_polyline = $4,
             updated_at = NOW()
         WHERE id = $5
         RETURNING version`,
        [route.distanceM, eta.driveDurationS, eta.visitDurationS, route.encodedPolyline, lockedTrip.id]
      );

      const updatedTrip: ActiveTripRow = {
        ...lockedTrip,
        version: updatedRes.rows[0].version,
        distance_m: route.distanceM,
        drive_duration_s: eta.driveDurationS,
        visit_duration_s: eta.visitDurationS,
        encoded_polyline: route.encodedPolyline,
      };
      const { trip: payload } = buildActiveTripPayload(updatedTrip, latestStopsRes.rows);

      return {
        status: 200,
        body: {
          status: 'rerouted' as const,
          offRoute: true as const,
          distanceFromRouteM: roundedDistanceM,
          simulated: Boolean(simulated),
          trip: payload,
        },
      };
    });

    res.status(outcome.status).json(outcome.body);
  } catch (err) {
    if (err instanceof MapsError) {
      const status = err.code === 'QUOTA_EXHAUSTED' ? 503 : 502;
      res.status(status).json({ error: err.message, code: err.code });
      return;
    }
    next(err);
  }
});

tripsRouter.post('/:id/complete', async (req, res, next) => {
  try {
    const tripIdParsed = uuidParamSchema.safeParse(req.params.id);
    if (!tripIdParsed.success) {
      res.status(400).json({ error: 'Invalid trip id.' });
      return;
    }

    const userId = req.authUser!.id;
    const tripId = tripIdParsed.data;

    const outcome = await withTransaction(async (client) => {
      const tripRes = await client.query<{
        id: string;
        status: string;
        history_opt_in: boolean;
      }>(
        `SELECT id, status, history_opt_in
         FROM trips
         WHERE id = $1 AND user_id = $2
         FOR UPDATE`,
        [tripId, userId]
      );

      const trip = tripRes.rows[0];
      if (!trip) {
        return { status: 404, body: { error: 'Trip not found.' } };
      }
      if (trip.status !== 'active') {
        return { status: 409, body: { error: 'Trip is not active.' } };
      }

      if (trip.history_opt_in) {
        await client.query(
          `UPDATE trips
           SET status = 'completed',
               completed_at = NOW(),
               version = version + 1,
               updated_at = NOW()
           WHERE id = $1`,
          [trip.id]
        );
        return {
          status: 200,
          body: { id: trip.id, status: 'completed', retainedInHistory: true },
        };
      }

      await client.query(`DELETE FROM trips WHERE id = $1 AND user_id = $2`, [trip.id, userId]);
      return {
        status: 200,
        body: { id: trip.id, status: 'completed', retainedInHistory: false },
      };
    });

    res.status(outcome.status).json(outcome.body);
  } catch (err) {
    next(err);
  }
});

tripsRouter.post('/:id/cancel', async (req, res, next) => {
  try {
    const tripIdParsed = uuidParamSchema.safeParse(req.params.id);
    if (!tripIdParsed.success) {
      res.status(400).json({ error: 'Invalid trip id.' });
      return;
    }

    const userId = req.authUser!.id;
    const tripId = tripIdParsed.data;

    const outcome = await withTransaction(async (client) => {
      const tripRes = await client.query<{
        id: string;
        status: string;
        history_opt_in: boolean;
      }>(
        `SELECT id, status, history_opt_in
         FROM trips
         WHERE id = $1 AND user_id = $2
         FOR UPDATE`,
        [tripId, userId]
      );

      const trip = tripRes.rows[0];
      if (!trip) {
        return { status: 404, body: { error: 'Trip not found.' } };
      }
      if (trip.status !== 'active') {
        return { status: 409, body: { error: 'Trip is not active.' } };
      }

      if (trip.history_opt_in) {
        await client.query(
          `UPDATE trips
           SET status = 'cancelled',
               version = version + 1,
               updated_at = NOW()
           WHERE id = $1`,
          [trip.id]
        );
        return {
          status: 200,
          body: { id: trip.id, status: 'cancelled', retainedInHistory: true },
        };
      }

      await client.query(`DELETE FROM trips WHERE id = $1 AND user_id = $2`, [trip.id, userId]);
      return {
        status: 200,
        body: { id: trip.id, status: 'cancelled', retainedInHistory: false },
      };
    });

    res.status(outcome.status).json(outcome.body);
  } catch (err) {
    next(err);
  }
});