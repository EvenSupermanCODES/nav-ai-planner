const API_BASE_URL = (import.meta.env.VITE_API_BASE_URL || 'http://localhost:4000').replace(/\/+$/, '');

export type ProviderMode = 'live' | 'fixture';
export type ProviderModeSummary = 'live' | 'fixture' | 'mixed';
export type AccessibilityStatus = 'accessible' | 'limited' | 'not_accessible' | 'unknown';
export type PreferenceKey = 'coffeeChain' | 'avoidTolls' | 'accessibilityNeed';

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

export interface CandidatePlaceSummary {
  refId: string;
  label: string;
  formattedAddress: string;
  accessibilityStatus: AccessibilityStatus;
}

export interface ResolvePlacesRequest {
  query: string;
  kind?: 'geocode' | 'search';
  maxResults?: number;
  originRef?: string;
}

export interface ResolvePlacesResponse {
  providerMode: ProviderMode;
  retries: number;
  candidates: PlaceCandidate[];
}

export interface ActivePreference {
  key: PreferenceKey;
  value: string;
}

export interface ToolCallTelemetry {
  round: number;
  toolName: string;
  outcome: 'ok' | 'rejected' | 'error';
  elapsedMs: number;
  retries: number;
  errorCode?: string;
}

export interface LlmUsageStats {
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}

export interface ManualPlanRequest {
  mode: 'manual';
  originRef: string;
  stops: Array<{ refId: string; visitMinutes: number }>;
  destinationRef: string;
  deadlineUtc?: string | null;
  timezone?: string;
}

export interface AiPlanRequest {
  originRef: string;
  prompt: string;
  draftId?: string;
  selectedRefId?: string;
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
  selectionRationale?: string;
}

export interface PreviewLeg {
  distanceM: number;
  durationS: number;
  displayDistanceKm?: string;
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
  displayDistanceKm?: string;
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

export interface AiClarifyingPlanResponse {
  draft: string;
  version: number;
  mode: 'ai';
  status: 'clarifying';
  question: string;
  candidateRefs: CandidatePlaceSummary[];
  activePreferences: ActivePreference[];
  promptVersion: string;
  providerMode: ProviderModeSummary;
  toolTelemetry: ToolCallTelemetry[];
  usage: LlmUsageStats;
}

export interface AiReadyPlanResponse {
  draft: string;
  version: number;
  mode: 'ai';
  status: 'ready';
  summary: string;
  activePreferences: ActivePreference[];
  candidateRefs: CandidatePlaceSummary[];
  preview: DraftPreviewPayload;
  promptVersion: string;
  providerMode: ProviderModeSummary;
  toolTelemetry: ToolCallTelemetry[];
  usage: LlmUsageStats;
}

export interface AiFallbackManualResponse {
  status: 'fallback_manual';
  fallbackToManual: true;
  code: 'AI_TIMEOUT' | 'AI_UNAVAILABLE';
  message: string;
  preservedOriginRef: string;
  candidateRefs: CandidatePlaceSummary[];
}

export type AiPlanTripResponse =
  | AiClarifyingPlanResponse
  | AiReadyPlanResponse
  | AiFallbackManualResponse;

export type ReadyPlanDraft = PlanTripResponse | AiReadyPlanResponse;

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

export interface EtaSummary {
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

export interface ActiveTrip {
  id: string;
  version: number;
  status: string;
  origin: { label: string; lat: number; lng: number };
  destination: {
    label: string;
    lat: number;
    lng: number;
    accessibilityStatus?: AccessibilityStatus;
  };
  stops: ActiveTripStop[];
  distanceM: number;
  encodedPolyline: string | null;
  providerMode: ProviderMode;
  historyOptIn: boolean;
  etaSummary?: EtaSummary;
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

export interface TripLocationRequest {
  lat: number;
  lng: number;
  accuracyM: number;
  simulated?: boolean;
}

export type TripLocationResponse =
  | {
      status: 'on_route';
      offRoute: false;
      distanceFromRouteM: number;
      trip: ActiveTrip;
    }
  | {
      status: 'rerouted';
      offRoute: true;
      distanceFromRouteM: number;
      simulated: boolean;
      trip: ActiveTrip;
    };

export interface ActiveTripResponse {
  trip: ActiveTrip | null;
}

export interface TripStopCompleteResponse {
  trip: ActiveTrip;
}

export interface TripFinishResponse {
  id: string;
  status: 'completed' | 'cancelled';
  retainedInHistory: boolean;
}

export interface TripHistoryEntry {
  id: string;
  version: number;
  status: string;
  origin: { label: string; lat: number; lng: number };
  destination: {
    label: string;
    lat: number;
    lng: number;
    accessibilityStatus?: AccessibilityStatus;
  };
  stops: ActiveTripStop[];
  distanceM: number;
  driveDurationS: number;
  visitDurationS: number;
  encodedPolyline: string | null;
  providerMode: ProviderMode;
  timezone: string;
  deadlineUtc: string | null;
  historyOptIn: boolean;
  expiresAt: string | null;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TripHistoryResponse {
  trips: TripHistoryEntry[];
}

export interface UserPreference {
  key: PreferenceKey;
  value: string;
  consentGivenAt: string;
  updatedAt: string;
}

export interface PreferencesResponse {
  preferences: UserPreference[];
}

export interface SavePreferenceResponse {
  preference: UserPreference;
}

export interface SavedAddress {
  id: string;
  label: string;
  placeId: string | null;
  formattedAddress: string;
  lat: number | null;
  lng: number | null;
  expiresAt: string;
  createdAt: string;
}

export interface SavedAddressesResponse {
  addresses: SavedAddress[];
}

export interface CreateSavedAddressResponse {
  address: SavedAddress;
}

export interface SavedAddressRefResponse {
  refId: string;
  label: string;
  formattedAddress: string;
  lat: number;
  lng: number;
}

export interface PrivacySummaryResponse {
  preferencesCount: number;
  savedAddressesCount: number;
  historyTripsCount: number;
  hasActiveTrip: boolean;
  retentionDays: {
    historyDefault: number;
    savedAddressesDefault: number;
    draftsMinutes: number;
    placeRefsHours: number;
  };
}

export interface PurgePrivacyDataResponse {
  deleted: {
    preferences: number;
    savedAddresses: number;
    trips: number;
    drafts: number;
    placeRefs: number;
    idempotencyKeys: number;
  };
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

async function parseJsonSafe(res: Response): Promise<unknown> {
  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return null;
  }
  try {
    return await res.json();
  } catch {
    return null;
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

  const data = await parseJsonSafe(res);

  if (!res.ok) {
    const body = (data && typeof data === 'object' ? data : {}) as {
      error?: string;
      message?: string;
      code?: string;
      details?: unknown;
    };
    throw new ApiError(
      body.error || body.message || `Request failed (${res.status})`,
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

  async planTripAi(payload: AiPlanRequest, signal?: AbortSignal): Promise<AiPlanTripResponse> {
    let res: Response;
    try {
      res = await fetch(`${API_BASE_URL}/api/trips/plan`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'ai',
          originRef: payload.originRef,
          prompt: payload.prompt,
          ...(payload.draftId ? { draftId: payload.draftId } : {}),
          ...(payload.selectedRefId ? { selectedRefId: payload.selectedRefId } : {}),
          ...(payload.deadlineUtc !== undefined ? { deadlineUtc: payload.deadlineUtc } : {}),
          ...(payload.timezone ? { timezone: payload.timezone } : {}),
        }),
        signal,
      });
    } catch {
      throw new ApiError('Unable to reach navigation server. Check that the backend is running.', 0, 'NETWORK_ERROR');
    }

    const data = await parseJsonSafe(res);

    // Handle HTTP 503 structured AI fallback without discarding fallback payload
    if (
      res.status === 503 &&
      data &&
      typeof data === 'object' &&
      (data as { status?: string }).status === 'fallback_manual'
    ) {
      return data as AiFallbackManualResponse;
    }

    if (!res.ok) {
      const body = (data && typeof data === 'object' ? data : {}) as {
        error?: string;
        message?: string;
        code?: string;
        details?: unknown;
      };
      throw new ApiError(
        body.error || body.message || `AI planning failed (${res.status})`,
        res.status,
        body.code,
        body.details
      );
    }

    return data as AiClarifyingPlanResponse | AiReadyPlanResponse;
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

  completeTripStop(tripId: string, stopId: string): Promise<TripStopCompleteResponse> {
    return apiFetch<TripStopCompleteResponse>(
      `/api/trips/${encodeURIComponent(tripId)}/stops/${encodeURIComponent(stopId)}/complete`,
      { method: 'POST' }
    );
  },

  postTripLocation(
    tripId: string,
    payload: TripLocationRequest
  ): Promise<TripLocationResponse> {
    return apiFetch<TripLocationResponse>(
      `/api/trips/${encodeURIComponent(tripId)}/location`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
  },

  completeTrip(tripId: string): Promise<TripFinishResponse> {
    return apiFetch<TripFinishResponse>(`/api/trips/${encodeURIComponent(tripId)}/complete`, {
      method: 'POST',
    });
  },

  cancelTrip(tripId: string): Promise<TripFinishResponse> {
    return apiFetch<TripFinishResponse>(`/api/trips/${encodeURIComponent(tripId)}/cancel`, {
      method: 'POST',
    });
  },

  getTripHistory(signal?: AbortSignal): Promise<TripHistoryResponse> {
    return apiFetch<TripHistoryResponse>('/api/trips/history', {
      method: 'GET',
      signal,
    });
  },

  deleteTripHistory(id: string): Promise<void> {
    return apiFetch<void>(`/api/trips/history/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  getPreferences(signal?: AbortSignal): Promise<PreferencesResponse> {
    return apiFetch<PreferencesResponse>('/api/preferences', {
      method: 'GET',
      signal,
    });
  },

  savePreference(
    key: PreferenceKey,
    value: string,
    consentConfirmed: true
  ): Promise<SavePreferenceResponse> {
    return apiFetch<SavePreferenceResponse>(`/api/preferences/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: JSON.stringify({ value, consentConfirmed }),
    });
  },

  deletePreference(key: PreferenceKey): Promise<void> {
    return apiFetch<void>(`/api/preferences/${encodeURIComponent(key)}`, {
      method: 'DELETE',
    });
  },

  getSavedAddresses(signal?: AbortSignal): Promise<SavedAddressesResponse> {
    return apiFetch<SavedAddressesResponse>('/api/saved-addresses', {
      method: 'GET',
      signal,
    });
  },

  createSavedAddress(
    label: string,
    placeRef: string,
    ttlDays?: number
  ): Promise<CreateSavedAddressResponse> {
    return apiFetch<CreateSavedAddressResponse>('/api/saved-addresses', {
      method: 'POST',
      body: JSON.stringify({
        label,
        placeRef,
        ...(ttlDays !== undefined ? { ttlDays } : {}),
      }),
    });
  },

  savedAddressToRef(id: string): Promise<SavedAddressRefResponse> {
    return apiFetch<SavedAddressRefResponse>(
      `/api/saved-addresses/${encodeURIComponent(id)}/to-ref`,
      { method: 'POST' }
    );
  },

  deleteSavedAddress(id: string): Promise<void> {
    return apiFetch<void>(`/api/saved-addresses/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  getPrivacySummary(signal?: AbortSignal): Promise<PrivacySummaryResponse> {
    return apiFetch<PrivacySummaryResponse>('/api/privacy/summary', {
      method: 'GET',
      signal,
    });
  },

  purgeAllPrivacyData(): Promise<PurgePrivacyDataResponse> {
    return apiFetch<PurgePrivacyDataResponse>('/api/privacy/data', {
      method: 'DELETE',
      body: JSON.stringify({ confirmDelete: true }),
    });
  },
};

export function postTripLocation(
  tripId: string,
  payload: TripLocationRequest
): Promise<TripLocationResponse> {
  return api.postTripLocation(tripId, payload);
}
