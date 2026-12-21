const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || 'http://localhost:4000').replace(/\/+$/, '');

export type ProviderMode = 'live' | 'fixture';
export type AccessibilityStatus = 'accessible' | 'limited' | 'not_accessible' | 'unknown';

export interface HealthResponse {
  ok: boolean;
  db: 'ok' | 'error';
  mapsMode?: ProviderMode;
  llmMode?: ProviderMode;
}

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
}

export interface OriginGpsRequest {
  lat: number;
  lng: number;
  accuracyM?: number;
  label?: string;
}

export interface OriginGpsResponse {
  originRef: string;
  label: string;
  lat: number;
  lng: number;
}

export interface PlaceCandidate {
  refId: string;
  label: string;
  formattedAddress: string;
  lat: number;
  lng: number;
  accessibilityStatus: AccessibilityStatus;
}

export interface ResolvePlacesRequest {
  query: string;
  kind?: 'geocode' | 'search';
  maxResults?: number;
}

export interface ResolvePlacesResponse {
  providerMode: ProviderMode;
  retries: number;
  candidates: PlaceCandidate[];
}

export interface ManualPlanRequest {
  mode: 'manual';
  originRef: string;
  stops: Array<{ refId: string; visitMinutes: number }>;
  destinationRef: string;
  deadlineUtc?: string | null;
  timezone?: string;
}

export interface PreviewStop {
  refId: string;
  placeId: string;
  label: string;
  formattedAddress: string;
  lat: number;
  lng: number;
  visitMinutes: number;
  accessibilityStatus: AccessibilityStatus;
}

export interface PreviewLeg {
  distanceM: number;
  durationS: number;
}

export interface DraftPreviewPayload {
  origin: {
    refId: string;
    label: string;
    formattedAddress: string;
    lat: number;
    lng: number;
  };
  stops: PreviewStop[];
  destination: {
    refId: string;
    placeId: string;
    label: string;
    formattedAddress: string;
    lat: number;
    lng: number;
    accessibilityStatus: AccessibilityStatus;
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
  legs: PreviewLeg[];
  providerMode: ProviderMode;
  retries: number;
}

export interface PlanTripResponse {
  draft: string;
  version: number;
  mode: 'manual';
  status: 'ready';
  preview: DraftPreviewPayload;
}

export interface ConfirmTripRequest {
  draft: string;
  version: number;
  confirmed: true;
  historyOptIn: boolean;
}

export interface ConfirmTripResponse {
  id: string;
  status: string;
  version: number;
  historyOptIn: boolean;
  preview: DraftPreviewPayload;
}

export interface ActiveTripStop {
  id: string;
  position: number;
  place_ref: string | null;
  label: string;
  formatted_address: string | null;
  lat: number;
  lng: number;
  visit_minutes: number;
  accessibility_status: AccessibilityStatus;
  completed_at: string | null;
}

export interface ActiveTrip {
  id: string;
  version: number;
  status: string;
  origin: { label: string; lat: number; lng: number };
  destination: { label: string; lat: number; lng: number };
  stops: ActiveTripStop[];
  distanceM: number;
  encodedPolyline: string | null;
  providerMode: ProviderMode;
  historyOptIn: boolean;
  driveDurationS: number;
  visitDurationS: number;
  totalDurationS: number;
  etaUtc: string;
  etaLocal: string;
  timezone: string;
  deadlineUtc: string | null;
  deadlineFeasible: boolean | null;
  slackMinutes: number | null;
}

export interface ActiveTripResponse {
  trip: ActiveTrip | null;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: unknown;

  constructor(message: string, status: number, code?: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function apiFetch<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  let res: Response;
  try {
    res = await fetch(`${API_BASE_URL}${path}`, {
      ...options,
      credentials: 'include',
      headers,
    });
  } catch {
    throw new ApiError('Unable to reach navigation server. Check that the backend is running.', 0, 'NETWORK_ERROR');
  }

  if (res.status === 204) {
    return undefined as T;
  }

  let data: unknown = null;
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    try {
      data = await res.json();
    } catch {
      data = null;
    }
  }

  if (!res.ok) {
    const body = (data && typeof data === 'object' ? data : {}) as {
      error?: string;
      code?: string;
      details?: unknown;
    };
    throw new ApiError(
      body.error || `Request failed (${res.status})`,
      res.status,
      body.code,
      body.details
    );
  }

  return data as T;
}

export const api = {
  getHealth(signal?: AbortSignal): Promise<HealthResponse> {
    return apiFetch<HealthResponse>('/api/health', { method: 'GET', signal });
  },

  getMe(signal?: AbortSignal): Promise<{ user: AuthUser }> {
    return apiFetch<{ user: AuthUser }>('/api/auth/me', { method: 'GET', signal });
  },

  demoLogin(username: 'alice' | 'bob'): Promise<{ user: AuthUser }> {
    return apiFetch<{ user: AuthUser }>('/api/auth/demo-login', {
      method: 'POST',
      body: JSON.stringify({ username }),
    });
  },

  logout(): Promise<void> {
    return apiFetch<void>('/api/auth/logout', { method: 'POST' });
  },

  setOriginGps(payload: OriginGpsRequest): Promise<OriginGpsResponse> {
    return apiFetch<OriginGpsResponse>('/api/places/origin-gps', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
  },

  resolvePlaces(payload: ResolvePlacesRequest, signal?: AbortSignal): Promise<ResolvePlacesResponse> {
    return apiFetch<ResolvePlacesResponse>('/api/places/resolve', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    });
  },

  planManualTrip(payload: ManualPlanRequest, signal?: AbortSignal): Promise<PlanTripResponse> {
    return apiFetch<PlanTripResponse>('/api/trips/plan', {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    });
  },

  confirmTrip(
    payload: ConfirmTripRequest,
    idempotencyKey: string = crypto.randomUUID()
  ): Promise<ConfirmTripResponse> {
    return apiFetch<ConfirmTripResponse>('/api/trips/confirm', {
      method: 'POST',
      headers: {
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify(payload),
    });
  },

  getActiveTrip(signal?: AbortSignal): Promise<ActiveTripResponse> {
    return apiFetch<ActiveTripResponse>('/api/trips/active', {
      method: 'GET',
      signal,
    });
  },
};
