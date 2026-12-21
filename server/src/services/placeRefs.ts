export type PlaceRefMap = Map<string, VerifiedPlaceRef>;
import { randomBytes } from 'node:crypto';
import { query } from '../db.js';
import type { AccessibilityStatus, PlaceCandidate, PlaceSource } from '../maps/types.js';

export interface VerifiedPlaceRef {
  refId: string;
  placeId: string;
  source: PlaceSource;
  label: string;
  formattedAddress: string;
  lat: number;
  lng: number;
  accessibilityStatus: AccessibilityStatus;
  untrustedSummary: string | null;
}

const REF_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours

function makeRefId(prefix: 'o' | 'p'): string {
  return `${prefix}_${randomBytes(4).toString('hex')}`;
}

export async function saveGpsOrigin(
  userId: string,
  lat: number,
  lng: number,
  label = 'Current GPS Location'
): Promise<VerifiedPlaceRef> {
  const refId = makeRefId('o');
  const placeId = `gps_${randomBytes(4).toString('hex')}`;
  const expiresAt = new Date(Date.now() + REF_TTL_MS).toISOString();

  await query(
    `INSERT INTO session_place_refs
       (user_id, ref_id, place_id, source, label, formatted_address, lat, lng, accessibility_status, expires_at)
     VALUES ($1, $2, $3, 'gps', $4, $5, $6, $7, 'unknown', $8)`,
    [userId, refId, placeId, label, 'Browser GPS Origin', lat, lng, expiresAt]
  );

  return {
    refId,
    placeId,
    source: 'gps',
    label,
    formattedAddress: 'Browser GPS Origin',
    lat,
    lng,
    accessibilityStatus: 'unknown',
    untrustedSummary: null,
  };
}

export async function saveVerifiedPlaces(
  userId: string,
  candidates: PlaceCandidate[]
): Promise<VerifiedPlaceRef[]> {
  const expiresAt = new Date(Date.now() + REF_TTL_MS).toISOString();
  const saved: VerifiedPlaceRef[] = [];

  for (const c of candidates) {
    const refId = makeRefId('p');
    await query(
      `INSERT INTO session_place_refs
         (user_id, ref_id, place_id, source, label, formatted_address, lat, lng, accessibility_status, untrusted_summary, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        userId,
        refId,
        c.placeId,
        c.source,
        c.label,
        c.formattedAddress,
        c.lat,
        c.lng,
        c.accessibilityStatus,
        c.untrustedSummary ?? null,
        expiresAt,
      ]
    );
    saved.push({
      refId,
      placeId: c.placeId,
      source: c.source,
      label: c.label,
      formattedAddress: c.formattedAddress,
      lat: c.lat,
      lng: c.lng,
      accessibilityStatus: c.accessibilityStatus,
      untrustedSummary: c.untrustedSummary ?? null,
    });
  }

  return saved;
}

export async function getOwnedPlaceRefs(
  userId: string,
  refIds: string[]
): Promise<PlaceRefMap> {
  const unique = [...new Set(refIds)];
  if (unique.length === 0) return new Map();

  const res = await query<{
    ref_id: string;
    place_id: string;
    source: PlaceSource;
    label: string;
    formatted_address: string | null;
    lat: number;
    lng: number;
    accessibility_status: AccessibilityStatus;
    untrusted_summary: string | null;
  }>(
    `SELECT ref_id, place_id, source, label, formatted_address, lat, lng, accessibility_status, untrusted_summary
     FROM session_place_refs
     WHERE user_id = $1 AND ref_id = ANY($2::text[]) AND expires_at > NOW()`,
    [userId, unique]
  );

  const map = new Map<string, VerifiedPlaceRef>();
  for (const row of res.rows) {
    map.set(row.ref_id, {
      refId: row.ref_id,
      placeId: row.place_id,
      source: row.source,
      label: row.label,
      formattedAddress: row.formatted_address ?? '',
      lat: row.lat,
      lng: row.lng,
      accessibilityStatus: row.accessibility_status,
      untrustedSummary: row.untrusted_summary,
    });
  }
  return map;
}