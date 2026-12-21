import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../auth/session.js';
import { getMapsProvider, withSingleTransientRetry } from '../maps/index.js';
import { MapsError } from '../maps/types.js';
import { saveGpsOrigin, saveVerifiedPlaces } from '../services/placeRefs.js';

export const placesRouter = Router();
placesRouter.use(requireAuth);

const gpsOriginSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  accuracyM: z.number().min(0).max(5000).optional(),
  label: z.string().trim().min(1).max(80).optional(),
});

const resolveSchema = z.object({
  query: z.string().trim().min(2).max(140),
  kind: z.enum(['geocode', 'search']).default('search'),
  maxResults: z.number().int().min(1).max(5).default(3),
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

    const maps = getMapsProvider();
    const { result: candidates, retries } = await withSingleTransientRetry(() =>
      parsed.data.kind === 'geocode'
        ? maps.geocode(parsed.data.query)
        : maps.searchPlaces(parsed.data.query, { maxResults: parsed.data.maxResults })
    );

    const saved = await saveVerifiedPlaces(req.authUser!.id, candidates);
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