import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../auth/session.js';
import { config } from '../config.js';
import { query } from '../db.js';
import type { PlaceSource } from '../maps/types.js';
import { getOwnedPlaceRefs, saveVerifiedPlaces } from '../services/placeRefs.js';

export const savedAddressesRouter = Router();
savedAddressesRouter.use(requireAuth);

const uuidParamSchema = z.string().uuid();

const createSavedAddressSchema = z.object({
  label: z.string().trim().min(1).max(60),
  placeRef: z.string().trim().min(1).max(64),
  ttlDays: z.number().int().min(1).max(90).default(30),
});

interface SavedAddressRow {
  id: string;
  label: string;
  place_id: string | null;
  formatted_address: string;
  lat: number | null;
  lng: number | null;
  expires_at: Date;
  created_at: Date;
}

function serializeSavedAddress(row: SavedAddressRow) {
  return {
    id: row.id,
    label: row.label,
    placeId: row.place_id,
    formattedAddress: row.formatted_address,
    lat: row.lat,
    lng: row.lng,
    expiresAt: new Date(row.expires_at).toISOString(),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

savedAddressesRouter.get('/', async (req, res, next) => {
  try {
    const result = await query<SavedAddressRow>(
      `SELECT id, label, place_id, formatted_address, lat, lng, expires_at, created_at
       FROM saved_addresses
       WHERE user_id = $1 AND expires_at > NOW()
       ORDER BY created_at DESC`,
      [req.authUser!.id]
    );

    res.json({
      addresses: result.rows.map(serializeSavedAddress),
    });
  } catch (err) {
    next(err);
  }
});

savedAddressesRouter.post('/', async (req, res, next) => {
  try {
    const parsed = createSavedAddressSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({
        error: 'Invalid saved address payload.',
        details: parsed.error.flatten().fieldErrors,
      });
      return;
    }

    const userId = req.authUser!.id;
    const { label, placeRef, ttlDays } = parsed.data;

    // Never accept raw client lat/lng; resolve strictly from user-owned verified session_place_refs.
    const ownedMap = await getOwnedPlaceRefs(userId, [placeRef]);
    const verified = ownedMap.get(placeRef);
    if (!verified) {
      res.status(400).json({
        error: 'placeRef is invalid, expired, or not owned by this session.',
      });
      return;
    }

    const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000).toISOString();
    const formattedAddress = verified.formattedAddress || verified.label;

    const inserted = await query<SavedAddressRow>(
      `INSERT INTO saved_addresses (user_id, label, place_id, formatted_address, lat, lng, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, label, place_id, formatted_address, lat, lng, expires_at, created_at`,
      [userId, label, verified.placeId, formattedAddress, verified.lat, verified.lng, expiresAt]
    );

    res.status(201).json({
      address: serializeSavedAddress(inserted.rows[0]),
    });
  } catch (err) {
    next(err);
  }
});

savedAddressesRouter.post('/:id/to-ref', async (req, res, next) => {
  try {
    const idParsed = uuidParamSchema.safeParse(req.params.id);
    if (!idParsed.success) {
      res.status(400).json({ error: 'Invalid saved address id.' });
      return;
    }

    const userId = req.authUser!.id;
    const result = await query<SavedAddressRow>(
      `SELECT id, label, place_id, formatted_address, lat, lng, expires_at, created_at
       FROM saved_addresses
       WHERE id = $1 AND user_id = $2 AND expires_at > NOW()`,
      [idParsed.data, userId]
    );

    const row = result.rows[0];
    if (!row) {
      res.status(404).json({ error: 'Saved address not found or expired.' });
      return;
    }

    if (row.lat === null || row.lng === null) {
      res.status(400).json({ error: 'Saved address is missing verified coordinates.' });
      return;
    }

    const source: PlaceSource = row.place_id?.startsWith('gps_')
      ? 'gps'
      : row.place_id?.startsWith('fix_') || config.MAPS_MODE === 'fixture'
        ? 'fixture'
        : 'places_new';

    const [minted] = await saveVerifiedPlaces(userId, [
      {
        placeId: row.place_id ?? `saved_${row.id}`,
        label: row.label,
        formattedAddress: row.formatted_address,
        lat: row.lat,
        lng: row.lng,
        source,
        accessibilityStatus: 'unknown',
      },
    ]);

    res.status(201).json({
      refId: minted.refId,
      label: minted.label,
      formattedAddress: minted.formattedAddress,
      lat: minted.lat,
      lng: minted.lng,
    });
  } catch (err) {
    next(err);
  }
});

savedAddressesRouter.delete('/:id', async (req, res, next) => {
  try {
    const idParsed = uuidParamSchema.safeParse(req.params.id);
    if (!idParsed.success) {
      res.status(400).json({ error: 'Invalid saved address id.' });
      return;
    }

    const result = await query(
      `DELETE FROM saved_addresses
       WHERE id = $1 AND user_id = $2`,
      [idParsed.data, req.authUser!.id]
    );

    if ((result.rowCount ?? 0) === 0) {
      res.status(404).json({ error: 'Saved address not found.' });
      return;
    }

    res.status(204).send();
  } catch (err) {
    next(err);
  }
});
