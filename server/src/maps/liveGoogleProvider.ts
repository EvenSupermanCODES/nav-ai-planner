import { config } from '../config.js';
import { query } from '../db.js';
import {
  MapsError,
  type AccessibilityStatus,
  type MapsProvider,
  type PlaceCandidate,
  type RouteResult,
  type RouteWaypoint,
} from './types.js';

type MapsService = 'geocoding_v4' | 'places_new' | 'compute_routes';

function parseDurationSeconds(raw?: string): number {
  const m = raw?.match(/^(\d+(?:\.\d+)?)s$/);
  return m ? Math.round(Number(m[1])) : 0;
}

function formatConciseAreaLabel(formattedAddress: string): string | null {
  const parts = formattedAddress
    .split(',')
    .map((p) => p.trim().replace(/^\d+[A-Za-z]?(?:-\d+[A-Za-z]?)?\s+/, '').trim())
    .filter((p) => p.length > 0 && !/^\d+[A-Za-z]?(?:-\d+[A-Za-z]?)?$/.test(p));
  if (parts.length === 0) return null;
  const concise = parts.slice(0, 2).join(', ');
  const label = `Near ${concise}`;
  return label.length > 80 ? `${label.slice(0, 77).trimEnd()}...` : label;
}

function mapAccessibility(opts?: {
  wheelchairAccessibleParking?: boolean;
  wheelchairAccessibleEntrance?: boolean;
}): AccessibilityStatus {
  if (!opts) return 'unknown';
  if (opts.wheelchairAccessibleParking === true || opts.wheelchairAccessibleEntrance === true) {
    return 'accessible';
  }
  if (opts.wheelchairAccessibleParking === false && opts.wheelchairAccessibleEntrance === false) {
    return 'not_accessible';
  }
  return 'unknown';
}

export class LiveGoogleMapsProvider implements MapsProvider {
  readonly mode = 'live' as const;

  private async reserveQuota(service: MapsService): Promise<void> {
    const res = await query<{ call_count: number }>(
      `INSERT INTO api_usage_counters (usage_date, service, call_count)
       VALUES (CURRENT_DATE, $1, 1)
       ON CONFLICT (usage_date, service)
       DO UPDATE SET call_count = api_usage_counters.call_count + 1
       WHERE api_usage_counters.call_count < $2
       RETURNING call_count`,
      [service, config.MAPS_DAILY_CALL_CAP]
    );
    if (res.rowCount === 0) {
      throw new MapsError('QUOTA_EXHAUSTED', `Daily quota limit (${config.MAPS_DAILY_CALL_CAP}) reached for ${service}.`, false);
    }
  }

  private async callGoogle<T>(service: MapsService, url: string, init: RequestInit): Promise<T> {
    if (!config.GOOGLE_MAPS_SERVER_KEY) {
      throw new MapsError('PROVIDER_ERROR', 'GOOGLE_MAPS_SERVER_KEY is not configured.', false);
    }
    await this.reserveQuota(service);

    let res: Response;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(7000) });
    } catch {
      throw new MapsError('TRANSIENT', `Maps provider timeout/network error (${service}).`, true);
    }

    if (res.status === 429) {
      throw new MapsError('QUOTA_EXHAUSTED', `Provider rate/quota limit reached (${service}).`, false);
    }
    if (res.status >= 500) {
      throw new MapsError('TRANSIENT', `Provider upstream error ${res.status} (${service}).`, true);
    }
    if (!res.ok) {
      throw new MapsError('PROVIDER_ERROR', `Provider rejected request with status ${res.status} (${service}).`, false);
    }

    return (await res.json()) as T;
  }

  async geocode(rawQuery: string): Promise<PlaceCandidate[]> {
    const url = `https://geocode.googleapis.com/v4/geocode/address/${encodeURIComponent(rawQuery)}`;
    const data = await this.callGoogle<{
      results?: Array<{
        placeId?: string;
        formattedAddress?: string;
        location?: { latitude?: number; longitude?: number };
      }>;
    }>('geocoding_v4', url, {
      method: 'GET',
      headers: {
        'X-Goog-Api-Key': config.GOOGLE_MAPS_SERVER_KEY,
        'X-Goog-FieldMask': 'results.placeId,results.formattedAddress,results.location',
      },
    });

    return (data.results ?? [])
      .filter((r) => r.placeId && r.location?.latitude != null && r.location?.longitude != null)
      .slice(0, 3)
      .map((r) => ({
        placeId: r.placeId!,
        label: r.formattedAddress?.split(',')[0] ?? rawQuery,
        formattedAddress: r.formattedAddress ?? rawQuery,
        lat: r.location!.latitude!,
        lng: r.location!.longitude!,
        source: 'geocoding_v4',
        accessibilityStatus: 'unknown',
      }));
  }

  async reverseGeocode(lat: number, lng: number): Promise<string | null> {
    try {
      const url = `https://geocode.googleapis.com/v4/geocode/location/${lat},${lng}`;
      const data = await this.callGoogle<{
        results?: Array<{ formattedAddress?: string }>;
      }>('geocoding_v4', url, {
        method: 'GET',
        headers: {
          'X-Goog-Api-Key': config.GOOGLE_MAPS_SERVER_KEY,
          'X-Goog-FieldMask': 'results.formattedAddress',
        },
      });
      const formatted = data.results?.[0]?.formattedAddress;
      if (!formatted) return null;
      return formatConciseAreaLabel(formatted);
    } catch {
      return null;
    }
  }

  async searchPlaces(
    rawQuery: string,
    opts?: { maxResults?: number; near?: { lat: number; lng: number } }
  ): Promise<PlaceCandidate[]> {
    const body: Record<string, unknown> = {
      textQuery: rawQuery,
      maxResultCount: Math.min(opts?.maxResults ?? 3, 5),
      regionCode: 'CA',
    };
    if (opts?.near) {
      body.locationBias = {
        circle: {
          center: { latitude: opts.near.lat, longitude: opts.near.lng },
          radius: 10000,
        },
      };
    }

    const data = await this.callGoogle<{
      places?: Array<{
        id?: string;
        displayName?: { text?: string };
        formattedAddress?: string;
        location?: { latitude?: number; longitude?: number };
        accessibilityOptions?: {
          wheelchairAccessibleParking?: boolean;
          wheelchairAccessibleEntrance?: boolean;
        };
      }>;
    }>('places_new', 'https://places.googleapis.com/v1/places:searchText', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': config.GOOGLE_MAPS_SERVER_KEY,
        // Strictly excludes Demo-Key disallowed UGC fields (photos/reviews)
        'X-Goog-FieldMask':
          'places.id,places.displayName,places.formattedAddress,places.location,places.accessibilityOptions',
      },
      body: JSON.stringify(body),
    });

    return (data.places ?? [])
      .filter((p) => p.id && p.location?.latitude != null && p.location?.longitude != null)
      .map((p) => ({
        placeId: p.id!,
        label: p.displayName?.text ?? p.formattedAddress ?? rawQuery,
        formattedAddress: p.formattedAddress ?? '',
        lat: p.location!.latitude!,
        lng: p.location!.longitude!,
        source: 'places_new',
        accessibilityStatus: mapAccessibility(p.accessibilityOptions),
      }));
  }

  private toRouteLocation(wp: RouteWaypoint) {
    if (wp.placeId && !wp.placeId.startsWith('gps_')) {
      return { placeId: wp.placeId };
    }
    return { location: { latLng: { latitude: wp.lat, longitude: wp.lng } } };
  }

  async computeRoute(
    origin: RouteWaypoint,
    stops: RouteWaypoint[],
    destination: RouteWaypoint
  ): Promise<RouteResult> {
    const body: Record<string, unknown> = {
      origin: this.toRouteLocation(origin),
      destination: this.toRouteLocation(destination),
      travelMode: 'DRIVE',
      routingPreference: 'TRAFFIC_UNAWARE',
    };
    if (stops.length > 0) {
      body.intermediates = stops.map((s) => this.toRouteLocation(s));
    }

    const data = await this.callGoogle<{
      routes?: Array<{
        distanceMeters?: number;
        duration?: string;
        polyline?: { encodedPolyline?: string };
        legs?: Array<{ distanceMeters?: number; duration?: string }>;
      }>;
    }>('compute_routes', 'https://routes.googleapis.com/directions/v2:computeRoutes', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Goog-Api-Key': config.GOOGLE_MAPS_SERVER_KEY,
        'X-Goog-FieldMask':
          'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline,routes.legs.distanceMeters,routes.legs.duration',
      },
      body: JSON.stringify(body),
    });

    const route = data.routes?.[0];
    if (!route || route.distanceMeters == null) {
      throw new MapsError('NOT_FOUND', 'No drivable route returned by provider.', false);
    }

    return {
      distanceM: route.distanceMeters,
      driveDurationS: parseDurationSeconds(route.duration),
      encodedPolyline: route.polyline?.encodedPolyline ?? '',
      legs: (route.legs ?? []).map((l) => ({
        distanceM: l.distanceMeters ?? 0,
        durationS: parseDurationSeconds(l.duration),
      })),
      providerMode: 'live',
    };
  }
}