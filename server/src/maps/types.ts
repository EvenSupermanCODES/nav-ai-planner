export type AccessibilityStatus = 'accessible' | 'limited' | 'not_accessible' | 'unknown';
export type PlaceSource = 'geocoding_v4' | 'places_new' | 'gps' | 'fixture';

export interface PlaceCandidate {
  placeId: string;
  label: string;
  formattedAddress: string;
  lat: number;
  lng: number;
  source: PlaceSource;
  accessibilityStatus: AccessibilityStatus;
  untrustedSummary?: string;
}

export interface RouteWaypoint {
  placeId?: string;
  lat: number;
  lng: number;
  label: string;
}

export interface RouteLeg {
  distanceM: number;
  durationS: number;
}

export interface RouteResult {
  distanceM: number;
  driveDurationS: number;
  encodedPolyline: string;
  legs: RouteLeg[];
  providerMode: 'live' | 'fixture';
}

export type MapsErrorCode = 'QUOTA_EXHAUSTED' | 'TRANSIENT' | 'PROVIDER_ERROR' | 'NOT_FOUND';

export class MapsError extends Error {
  constructor(
    public readonly code: MapsErrorCode,
    message: string,
    public readonly retryable: boolean
  ) {
    super(message);
    this.name = 'MapsError';
  }
}

export interface SearchPlacesOptions {
  maxResults?: number;
  near?: { lat: number; lng: number };
  biasOnly?: boolean;
}

export interface MapsProvider {
  readonly mode: 'live' | 'fixture';
  geocode(query: string): Promise<PlaceCandidate[]>;
  reverseGeocode(lat: number, lng: number): Promise<string | null>;
  searchPlaces(query: string, opts?: SearchPlacesOptions): Promise<PlaceCandidate[]>;
  computeRoute(origin: RouteWaypoint, stops: RouteWaypoint[], destination: RouteWaypoint): Promise<RouteResult>;
}