import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../auth/session.js';
import { query } from '../db.js';
import { getMapsProvider, withSingleTransientRetry } from '../maps/index.js';
import { MapsError, type SearchPlacesOptions } from '../maps/types.js';
import { getOwnedPlaceRefs, saveGpsOrigin, saveVerifiedPlaces } from '../services/placeRefs.js';

export const placesRouter = Router();
placesRouter.use(requireAuth);

// Default local bias fallback (St. John's, NL) when no user origin is set yet,
// preventing Google Places from falling back to server/VPN IP location.
export const ST_JOHNS_DEFAULT_BIAS = { lat: 47.5615, lng: -52.7126 } as const;

const gpsOriginSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracyM: z.number().min(0).max(5000).optional(),
  label: z.string().trim().min(1).max(80).optional(),
});

const resolveSchema = z.object({
  query: z.string().trim().min(2).max(140),
  kind: z.enum(['geocode', 'search']).default('search'),
  maxResults: z.number().int().min(1).max(5).default(5),
  originRef: z.string().regex(/^[a-z0-9_-]{2,24}$/).optional(),
});

placesRouter.post('/origin-gps', async (req, res, next) => {
  try {
    const parsed = gpsOriginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: 'Invalid GPS coordinates.' });
      return;
    }
    if (parsed.data.accuracyM !== undefined && parsed.data.accuracyM > 150) {
      res.status(422).json({ error: 'GPS reading too inaccurate (>150m). Use manual origin or retry.' });
      return;
    }
    let resolvedLabel = parsed.data.label;
    if (!resolvedLabel) {
      try {
        const maps = getMapsProvider();
        resolvedLabel = (await maps.reverseGeocode(parsed.data.lat, parsed.data.lng)) ?? undefined;
      } catch {
        resolvedLabel = undefined;
      }
      if (!resolvedLabel) {
        resolvedLabel = `GPS (${parsed.data.lat.toFixed(3)}, ${parsed.data.lng.toFixed(3)})`;
      }
    }
    const ref = await saveGpsOrigin(
      req.authUser!.id,
      parsed.data.lat,
      parsed.data.lng,
      resolvedLabel
    );
    res.status(201).json({
      originRef: ref.refId,
      label: ref.label,
      lat: ref.lat,
      lng: ref.lng,
    });
  } catch (err) {
    next(err);
  }
});

placesRouter.post('/resolve', async (req, res, next) => {
  try {
    const parsed = resolveSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: 'Provide a search query (2-140 chars).' });
      return;
    }

    const userId = req.authUser!.id;
    let localOriginCoords: { lat: number; lng: number } | null = null;

    if (parsed.data.originRef) {
      const owned = await getOwnedPlaceRefs(userId, [parsed.data.originRef]);
      const origin = owned.get(parsed.data.originRef);
      if (origin) {
        localOriginCoords = { lat: origin.lat, lng: origin.lng };
      }
    } else {
      const latestGps = await query<{ lat: number; lng: number }>(
        `SELECT lat, lng
         FROM session_place_refs
         WHERE user_id = $1 AND source = 'gps' AND expires_at > NOW()
         ORDER BY created_at DESC
         LIMIT 1`,
        [userId]
      );
      if (latestGps.rows[0]) {
        localOriginCoords = { lat: latestGps.rows[0].lat, lng: latestGps.rows[0].lng };
      }
    }

    const searchOpts: SearchPlacesOptions = localOriginCoords
      ? { maxResults: parsed.data.maxResults, near: localOriginCoords }
      : { maxResults: parsed.data.maxResults, near: ST_JOHNS_DEFAULT_BIAS, biasOnly: true };

    // Always use Places Text Search (searchPlaces) so both named POIs/landmarks
    // (e.g. "queen elizabeth library") and street addresses resolve accurately
    // with up to 5 real matches instead of address-only geocoding.
    const maps = getMapsProvider();
    const { result: candidates, retries } = await withSingleTransientRetry(() =>
      maps.searchPlaces(parsed.data.query, searchOpts)
    );

    const saved = await saveVerifiedPlaces(userId, candidates);
    res.json({
      providerMode: maps.mode,
      retries,
      candidates: saved.map((c) => ({
        refId: c.refId,
        label: c.label,
        formattedAddress: c.formattedAddress,
        lat: c.lat,
        lng: c.lng,
        accessibilityStatus: c.accessibilityStatus,
      })),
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