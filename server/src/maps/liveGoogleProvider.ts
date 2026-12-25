import { config } from '../config.js';
import { query } from '../db.js';
import {
  MapsError,
  type AccessibilityStatus,
  type MapsProvider,
  type PlaceCandidate,
  type RouteResult,
  type RouteWaypoint,
  type SearchPlacesOptions,
} from './types.js';

type MapsService = 'geocoding_v4' | 'places_new' | 'compute_routes';

export const DEFAULT_LOCAL_SEARCH_RADIUS_KM = 35;
const FALLBACK_LOCATION_BIAS_RADIUS_M = 50_000;

const PROVINCE_OR_POSTAL_RE =
  /^(?:[A-Z]{2}(?:\s+[A-Z]\d[A-Z]\s*\d[A-Z]\d|\s+\d{5}(?:-\d{4})?)?|[A-Z]\d[A-Z]\s*\d[A-Z]\d|\d{5}(?:-\d{4})?)$/;
const COUNTRY_RE = /^(?:canada|united states|usa|us|uk|united kingdom)$/i;

function parseDurationSeconds(raw?: string): number {
  const m = raw?.match(/^(\d+(?:\.\d+)?)s$/);
  return m ? Math.round(Number(m[1])) : 0;
}

export function buildLocalViewportRectangle(
  near: { lat: number; lng: number },
  radiusKm = DEFAULT_LOCAL_SEARCH_RADIUS_KM
): {
  low: { latitude: number; longitude: number };
  high: { latitude: number; longitude: number };
} {
  const latDelta = radiusKm / 111.32;
  const lngDelta = radiusKm / (111.32 * Math.max(0.1, Math.cos((near.lat * Math.PI) / 180)));
  const lowLat = Math.max(-90, near.lat - latDelta);
  const highLat = Math.min(90, near.lat + latDelta);
  const lowLng = Math.max(-180, near.lng - lngDelta);
  const highLng = Math.min(180, near.lng + lngDelta);
  return {
    low: {
      latitude: Number(lowLat.toFixed(6)),
      longitude: Number(lowLng.toFixed(6)),
    },
    high: {
      latitude: Number(highLat.toFixed(6)),
      longitude: Number(highLng.toFixed(6)),
    },
  };
}

export function formatConciseAreaLabel(
  formattedAddress: string,
  locality?: string | null
): string | null {
  const parts = formattedAddress
    .split(',')
    .map((p) => p.trim().replace(/^\d+[A-Za-z]?(?:-\d+[A-Za-z]?)?\s+/, '').trim())
    .filter((p) => p.length > 0 && !/^\d+[A-Za-z]?(?:-\d+[A-Za-z]?)?$/.test(p));
  if (parts.length === 0) return null;

  const selected = parts.slice(0, 2);

  let city = locality?.trim() || null;
  if (!city && parts.length >= 3) {
    const candidateCity = parts
      .slice(2)
      .find((part) => !PROVINCE_OR_POSTAL_RE.test(part) && !COUNTRY_RE.test(part));
    if (candidateCity) {
      city = candidateCity;
    }
  }

  if (city && !selected.some((part) => part.toLowerCase().includes(city!.toLowerCase()))) {
    selected.push(city);
  }

  const label = `Near ${selected.join(', ')}`;
  if (label.length <= 80) return label;
  if (city && selected.length === 3) {
    const withCity = `Near ${selected[0]}, ${city}`;
    if (withCity.length <= 80) return withCity;
  }
  return `${label.slice(0, 77).trimEnd()}...`;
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
        results?: Array<{
          formattedAddress?: string;
          addressComponents?: Array<{
            longText?: string;
            shortText?: string;
            types?: string[];
          }>;
        }>;
      }>('geocoding_v4', url, {
        method: 'GET',
        headers: {
          'X-Goog-Api-Key': config.GOOGLE_MAPS_SERVER_KEY,
          'X-Goog-FieldMask': 'results.formattedAddress,results.addressComponents',
        },
      });
      const first = data.results?.[0];
      const formatted = first?.formattedAddress;
      if (!formatted) return null;
      const components = first?.addressComponents ?? [];
      const localityComp =
        components.find((c) => c.types?.includes('locality')) ??
        components.find((c) => c.types?.includes('postal_town')) ??
        components.find((c) => c.types?.includes('sublocality_level_1'));
      const locality = localityComp?.longText ?? localityComp?.shortText ?? null;
      return formatConciseAreaLabel(formatted, locality);
    } catch {
      return null;
    }
  }

  private async executeSearchText(
    rawQuery: string,
    body: Record<string, unknown>
  ): Promise<PlaceCandidate[]> {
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

  async searchPlaces(
    rawQuery: string,
    opts?: SearchPlacesOptions
  ): Promise<PlaceCandidate[]> {
    const baseBody: Record<string, unknown> = {
      textQuery: rawQuery,
      maxResultCount: Math.min(opts?.maxResults ?? 3, 5),
      regionCode: 'CA',
    };

    if (opts?.near && !opts.biasOnly) {
      // Hard local containment (~35 km half-width rectangle). Never send both
      // locationRestriction and locationBias in the same request (Google returns 400).
      const restrictedResults = await this.executeSearchText(rawQuery, {
        ...baseBody,
        locationRestriction: {
          rectangle: buildLocalViewportRectangle(opts.near),
        },
      });
      if (restrictedResults.length > 0) {
        return restrictedResults;
      }
      // Fallback for intentional out-of-town queries: retry once with soft locationBias only.
      return this.executeSearchText(rawQuery, {
        ...baseBody,
        locationBias: {
          circle: {
            center: { latitude: opts.near.lat, longitude: opts.near.lng },
            radius: FALLBACK_LOCATION_BIAS_RADIUS_M,
          },
        },
      });
    }

    if (opts?.near && opts.biasOnly) {
      return this.executeSearchText(rawQuery, {
        ...baseBody,
        locationBias: {
          circle: {
            center: { latitude: opts.near.lat, longitude: opts.near.lng },
            radius: FALLBACK_LOCATION_BIAS_RADIUS_M,
          },
        },
      });
    }

    return this.executeSearchText(rawQuery, baseBody);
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