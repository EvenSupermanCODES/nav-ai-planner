import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  ApiError,
  type AccessibilityStatus,
  type ActiveTrip,
  type AuthUser,
  type HealthResponse,
  type PlaceCandidate,
  type PlanTripResponse,
} from './api';
import { MapView } from './components/MapView';

interface SelectedOrigin {
  refId: string;
  label: string;
  formattedAddress?: string;
  lat: number;
  lng: number;
  source: 'gps' | 'manual';
}

interface SelectedStop {
  refId: string;
  label: string;
  formattedAddress: string;
  lat: number;
  lng: number;
  visitMinutes: number;
  accessibilityStatus: AccessibilityStatus;
}

const MAX_STOPS = 6;

function formatDistanceKm(meters: number): string {
  return `${(meters / 1000).toFixed(1)} km`;
}

function formatDuration(seconds: number): string {
  const totalMins = Math.max(0, Math.round(seconds / 60));
  if (totalMins < 60) {
    return `${totalMins} min`;
  }
  const hrs = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  return mins > 0 ? `${hrs} hr ${mins} min` : `${hrs} hr`;
}

function accessibilityMeta(status: AccessibilityStatus): { label: string; className: string } {
  switch (status) {
    case 'accessible':
      return { label: 'Accessible', className: 'badge-accessible' };
    case 'limited':
      return { label: 'Limited Access', className: 'badge-warn' };
    case 'not_accessible':
      return { label: 'Not Accessible', className: 'badge-danger' };
    default:
      return { label: 'Unknown', className: 'badge-unknown' };
  }
}

export function App() {
  // Server health & auth state
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authLoading, setAuthLoading] = useState<boolean>(true);
  const [authBusy, setAuthBusy] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(null);

  // Origin state (GPS or manual fallback)
  const [origin, setOrigin] = useState<SelectedOrigin | null>(null);
  const [gpsBusy, setGpsBusy] = useState<boolean>(false);
  const [gpsFallbackBanner, setGpsFallbackBanner] = useState<string | null>(null);
  const [showManualOrigin, setShowManualOrigin] = useState<boolean>(false);
  const [originQuery, setOriginQuery] = useState<string>('');
  const [originCandidates, setOriginCandidates] = useState<PlaceCandidate[]>([]);
  const [originSearchBusy, setOriginSearchBusy] = useState<boolean>(false);
  const [originSearchError, setOriginSearchError] = useState<string | null>(null);
  const manualOriginInputRef = useRef<HTMLInputElement | null>(null);

  // Destination state (verified via kind: 'geocode')
  const [destQuery, setDestQuery] = useState<string>('');
  const [destCandidates, setDestCandidates] = useState<PlaceCandidate[]>([]);
  const [destSearchBusy, setDestSearchBusy] = useState<boolean>(false);
  const [destSearchError, setDestSearchError] = useState<string | null>(null);
  const [destination, setDestination] = useState<PlaceCandidate | null>(null);

  // Intermediate stops state (verified via kind: 'search')
  const [stopQuery, setStopQuery] = useState<string>('');
  const [stopCandidates, setStopCandidates] = useState<PlaceCandidate[]>([]);
  const [stopSearchBusy, setStopSearchBusy] = useState<boolean>(false);
  const [stopSearchError, setStopSearchError] = useState<string | null>(null);
  const [stops, setStops] = useState<SelectedStop[]>([]);

  // Optional deadline input (local datetime string)
  const [deadlineLocal, setDeadlineLocal] = useState<string>('');

  // Route preview & confirmation state
  const [planDraft, setPlanDraft] = useState<PlanTripResponse | null>(null);
  const [planBusy, setPlanBusy] = useState<boolean>(false);
  const [planError, setPlanError] = useState<string | null>(null);
  const [historyOptIn, setHistoryOptIn] = useState<boolean>(false);
  const [confirmBusy, setConfirmBusy] = useState<boolean>(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [confirmNotice, setConfirmNotice] = useState<string | null>(null);
  const planRequestSeqRef = useRef<number>(0);

  // Active trip state
  const [activeTrip, setActiveTrip] = useState<ActiveTrip | null>(null);
  const [activeTripLoading, setActiveTripLoading] = useState<boolean>(false);
  const [activeTripError, setActiveTripError] = useState<string | null>(null);

  const resetSessionDraftState = useCallback(() => {
    planRequestSeqRef.current += 1;
    setOrigin(null);
    setGpsFallbackBanner(null);
    setShowManualOrigin(false);
    setOriginQuery('');
    setOriginCandidates([]);
    setOriginSearchError(null);
    setDestQuery('');
    setDestCandidates([]);
    setDestSearchError(null);
    setDestination(null);
    setStopQuery('');
    setStopCandidates([]);
    setStopSearchError(null);
    setStops([]);
    setDeadlineLocal('');
    setPlanDraft(null);
    setPlanError(null);
    setHistoryOptIn(false);
    setConfirmError(null);
    setConfirmNotice(null);
    setActiveTrip(null);
    setActiveTripError(null);
  }, []);

  const invalidatePreview = useCallback(() => {
    planRequestSeqRef.current += 1;
    setPlanDraft(null);
    setPlanError(null);
    setConfirmError(null);
    setHistoryOptIn(false);
  }, []);

  const hydrateActiveTrip = useCallback(async (signal?: AbortSignal) => {
    setActiveTripLoading(true);
    setActiveTripError(null);
    try {
      const res = await api.getActiveTrip(signal);
      if (!signal?.aborted) {
        setActiveTrip(res.trip);
      }
    } catch (err) {
      if (signal?.aborted) return;
      const msg = err instanceof Error ? err.message : 'Failed to load active trip.';
      setActiveTripError(msg);
    } finally {
      if (!signal?.aborted) {
        setActiveTripLoading(false);
      }
    }
  }, []);

  // Initial load: health check + session hydration
  useEffect(() => {
    const controller = new AbortController();

    api
      .getHealth(controller.signal)
      .then((res) => {
        if (!controller.signal.aborted) {
          setHealth(res);
          setHealthError(null);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setHealthError(err instanceof Error ? err.message : 'Server health check failed.');
        }
      });

    api
      .getMe(controller.signal)
      .then(async (res) => {
        if (controller.signal.aborted) return;
        setUser(res.user);
        setAuthLoading(false);
        await hydrateActiveTrip(controller.signal);
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && err.status === 401) {
          setUser(null);
        } else {
          setAuthError(err instanceof Error ? err.message : 'Failed to check session.');
        }
        setAuthLoading(false);
      });

    return () => controller.abort();
  }, [hydrateActiveTrip]);

  const handleDemoLogin = async (username: 'alice' | 'bob') => {
    setAuthBusy(true);
    setAuthError(null);
    try {
      const res = await api.demoLogin(username);
      resetSessionDraftState();
      setUser(res.user);
      await hydrateActiveTrip();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Demo login failed.');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogout = async () => {
    setAuthBusy(true);
    setAuthError(null);
    try {
      await api.logout();
      resetSessionDraftState();
      setUser(null);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Sign out failed.');
    } finally {
      setAuthBusy(false);
    }
  };

  // Origin: Browser GPS with graceful fallback that preserves entered stops & destination
  const handleUseBrowserGps = () => {
    setGpsFallbackBanner(null);
    setOriginSearchError(null);
    setConfirmNotice(null);

    if (!navigator.geolocation) {
      setShowManualOrigin(true);
      setGpsFallbackBanner(
        'Browser geolocation is not supported here. Search for a manual starting location below — your stops and destination are preserved.'
      );
      setTimeout(() => manualOriginInputRef.current?.focus(), 0);
      return;
    }

    setGpsBusy(true);
    navigator.geolocation.getCurrentPosition(
      async (position) => {
        const { latitude, longitude, accuracy } = position.coords;
        const roundedAccuracy = Number.isFinite(accuracy) ? Math.round(accuracy) : undefined;

        if (roundedAccuracy !== undefined && roundedAccuracy > 150) {
          setGpsBusy(false);
          setShowManualOrigin(true);
          setGpsFallbackBanner(
            `GPS accuracy (${roundedAccuracy}m) is outside the 150m limit. Enter a manual starting location below — your stops and destination are preserved.`
          );
          setTimeout(() => manualOriginInputRef.current?.focus(), 0);
          return;
        }

        try {
          const saved = await api.setOriginGps({
            lat: latitude,
            lng: longitude,
            accuracyM: roundedAccuracy,
          });
          invalidatePreview();
          setOrigin({
            refId: saved.originRef,
            label: saved.label,
            lat: saved.lat,
            lng: saved.lng,
            source: 'gps',
          });
          setShowManualOrigin(false);
          setOriginCandidates([]);
          setGpsFallbackBanner(null);
        } catch (err) {
          setShowManualOrigin(true);
          setGpsFallbackBanner(
            `${err instanceof Error ? err.message : 'Could not verify GPS origin.'} Use manual origin search below — your stops and destination are preserved.`
          );
          setTimeout(() => manualOriginInputRef.current?.focus(), 0);
        } finally {
          setGpsBusy(false);
        }
      },
      (geoErr) => {
        setGpsBusy(false);
        setShowManualOrigin(true);
        let reason = 'Location could not be determined.';
        if (geoErr.code === geoErr.PERMISSION_DENIED) {
          reason = 'Browser GPS permission was denied.';
        } else if (geoErr.code === geoErr.POSITION_UNAVAILABLE) {
          reason = 'Browser GPS position is currently unavailable.';
        } else if (geoErr.code === geoErr.TIMEOUT) {
          reason = 'Browser GPS request timed out.';
        }
        setGpsFallbackBanner(
          `${reason} Enter a manual origin below — any stops and destination you already entered are preserved.`
        );
        setTimeout(() => manualOriginInputRef.current?.focus(), 0);
      },
      {
        enableHighAccuracy: true,
        timeout: 8000,
        maximumAge: 30000,
      }
    );
  };

  // Manual Origin search (POST /api/places/resolve)
  const handleSearchOrigin = async (e: FormEvent) => {
    e.preventDefault();
    const q = originQuery.trim();
    if (q.length < 2) {
      setOriginSearchError('Enter at least 2 characters to search for an origin.');
      return;
    }
    setOriginSearchBusy(true);
    setOriginSearchError(null);
    try {
      const res = await api.resolvePlaces({ query: q, kind: 'geocode', maxResults: 5 });
      setOriginCandidates(res.candidates);
      if (res.candidates.length === 0) {
        setOriginSearchError('No matching verified places found. Try a street address or landmark.');
      }
    } catch (err) {
      setOriginSearchError(err instanceof Error ? err.message : 'Origin lookup failed.');
    } finally {
      setOriginSearchBusy(false);
    }
  };

  const handleSelectManualOrigin = (candidate: PlaceCandidate) => {
    invalidatePreview();
    setOrigin({
      refId: candidate.refId,
      label: candidate.label,
      formattedAddress: candidate.formattedAddress,
      lat: candidate.lat,
      lng: candidate.lng,
      source: 'manual',
    });
    setOriginCandidates([]);
    setGpsFallbackBanner(null);
    setConfirmNotice(null);
  };

  // Destination search (POST /api/places/resolve with kind: 'geocode')
  const handleSearchDestination = async (e: FormEvent) => {
    e.preventDefault();
    const q = destQuery.trim();
    if (q.length < 2) {
      setDestSearchError('Enter at least 2 characters to search for a destination.');
      return;
    }
    setDestSearchBusy(true);
    setDestSearchError(null);
    try {
      const res = await api.resolvePlaces({ query: q, kind: 'geocode', maxResults: 5 });
      setDestCandidates(res.candidates);
      if (res.candidates.length === 0) {
        setDestSearchError('No verified destination matched your query.');
      }
    } catch (err) {
      setDestSearchError(err instanceof Error ? err.message : 'Destination lookup failed.');
    } finally {
      setDestSearchBusy(false);
    }
  };

  const handleSelectDestination = (candidate: PlaceCandidate) => {
    invalidatePreview();
    setDestination(candidate);
    setDestCandidates([]);
    setConfirmNotice(null);
  };

  // Intermediate stop search (POST /api/places/resolve with kind: 'search')
  const handleSearchStops = async (e: FormEvent) => {
    e.preventDefault();
    const q = stopQuery.trim();
    if (q.length < 2) {
      setStopSearchError('Enter at least 2 characters to search for a stop.');
      return;
    }
    setStopSearchBusy(true);
    setStopSearchError(null);
    try {
      const res = await api.resolvePlaces({ query: q, kind: 'search', maxResults: 5 });
      setStopCandidates(res.candidates);
      if (res.candidates.length === 0) {
        setStopSearchError('No verified stops found for that query.');
      }
    } catch (err) {
      setStopSearchError(err instanceof Error ? err.message : 'Stop search failed.');
    } finally {
      setStopSearchBusy(false);
    }
  };

  const handleAddStop = (candidate: PlaceCandidate) => {
    if (stops.length >= MAX_STOPS) {
      setStopSearchError(`Maximum of ${MAX_STOPS} intermediate stops allowed.`);
      return;
    }
    if (stops.some((s) => s.refId === candidate.refId)) {
      setStopSearchError('That stop is already in your route.');
      return;
    }
    invalidatePreview();
    setStops((prev) => [
      ...prev,
      {
        refId: candidate.refId,
        label: candidate.label,
        formattedAddress: candidate.formattedAddress,
        lat: candidate.lat,
        lng: candidate.lng,
        visitMinutes: 10,
        accessibilityStatus: candidate.accessibilityStatus,
      },
    ]);
    setStopCandidates([]);
    setStopQuery('');
    setStopSearchError(null);
    setConfirmNotice(null);
  };

  const handleRemoveStop = (refId: string) => {
    invalidatePreview();
    setStops((prev) => prev.filter((s) => s.refId !== refId));
  };

  const handleUpdateStopMinutes = (refId: string, rawValue: string) => {
    const parsed = Number.parseInt(rawValue, 10);
    const clamped = Number.isNaN(parsed) ? 0 : Math.min(180, Math.max(0, parsed));
    invalidatePreview();
    setStops((prev) =>
      prev.map((s) => (s.refId === refId ? { ...s, visitMinutes: clamped } : s))
    );
  };

  // Preview Route (POST /api/trips/plan, mode: 'manual')
  const handlePreviewRoute = async () => {
    if (!origin || !destination) {
      setPlanError('Select both a verified origin and a verified destination first.');
      return;
    }

    let deadlineUtc: string | null = null;
    if (deadlineLocal.trim()) {
      const parsed = new Date(deadlineLocal);
      if (Number.isNaN(parsed.getTime())) {
        setPlanError('Invalid arrival deadline date/time.');
        return;
      }
      deadlineUtc = parsed.toISOString();
    }

    const requestSeq = ++planRequestSeqRef.current;
    setPlanBusy(true);
    setPlanError(null);
    setConfirmError(null);
    setConfirmNotice(null);
    setHistoryOptIn(false);

    const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/St_Johns';

    try {
      const result = await api.planManualTrip({
        mode: 'manual',
        originRef: origin.refId,
        stops: stops.map((s) => ({ refId: s.refId, visitMinutes: s.visitMinutes })),
        destinationRef: destination.refId,
        deadlineUtc,
        timezone: browserTz,
      });

      // Ignore stale/late response if inputs or newer plan superseded it
      if (planRequestSeqRef.current !== requestSeq) {
        return;
      }
      setPlanDraft(result);
    } catch (err) {
      if (planRequestSeqRef.current !== requestSeq) {
        return;
      }
      setPlanError(err instanceof Error ? err.message : 'Failed to preview route.');
    } finally {
      if (planRequestSeqRef.current === requestSeq) {
        setPlanBusy(false);
      }
    }
  };

  // Confirm Trip (POST /api/trips/confirm with Idempotency-Key: crypto.randomUUID())
  const handleConfirmTrip = async () => {
    if (!planDraft) return;
    setConfirmBusy(true);
    setConfirmError(null);
    try {
      const confirmed = await api.confirmTrip(
        {
          draft: planDraft.draft,
          version: planDraft.version,
          confirmed: true,
          historyOptIn,
        },
        crypto.randomUUID()
      );
      setPlanDraft(null);
      setHistoryOptIn(false);
      setConfirmNotice(
        `Trip confirmed (${confirmed.preview.providerMode.toUpperCase()} mode). ${
          confirmed.historyOptIn ? 'Saved to opt-in history (30-day retention).' : 'Not saved to history.'
        }`
      );
      await hydrateActiveTrip();
    } catch (err) {
      setConfirmError(err instanceof Error ? err.message : 'Could not confirm trip.');
    } finally {
      setConfirmBusy(false);
    }
  };

  const handleCancelPreview = () => {
    invalidatePreview();
  };

  const providerBadgeMode = health?.mapsMode;

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="header-brand">
          <h1>Hariat Nav AI</h1>
          <span className="subtitle">Milestone 1 · Manual Multi-Stop Navigation</span>
          {providerBadgeMode ? (
            <span
              className={`badge ${providerBadgeMode === 'live' ? 'badge-live' : 'badge-fixture'}`}
              title={`Maps provider: ${providerBadgeMode}`}
            >
              {providerBadgeMode.toUpperCase()}
            </span>
          ) : healthError ? (
            <span className="badge badge-danger" title={healthError}>
              SERVER OFFLINE
            </span>
          ) : (
            <span className="badge badge-unknown">CHECKING...</span>
          )}
        </div>

        <div className="header-auth">
          {authLoading ? (
            <span className="muted small">Checking session...</span>
          ) : user ? (
            <>
              <span className="user-pill">
                Signed in as <strong>{user.displayName}</strong> ({user.username})
              </span>
              <button
                type="button"
                className={`btn btn-sm ${user.username === 'alice' ? 'btn-active-user' : 'btn-secondary'}`}
                disabled={authBusy}
                onClick={() => handleDemoLogin('alice')}
              >
                Alice
              </button>
              <button
                type="button"
                className={`btn btn-sm ${user.username === 'bob' ? 'btn-active-user' : 'btn-secondary'}`}
                disabled={authBusy}
                onClick={() => handleDemoLogin('bob')}
              >
                Bob
              </button>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={authBusy}
                onClick={handleLogout}
              >
                Sign out
              </button>
            </>
          ) : (
            <>
              <span className="muted small">Demo accounts:</span>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={authBusy}
                onClick={() => handleDemoLogin('alice')}
              >
                Sign in as Alice
              </button>
              <button
                type="button"
                className="btn btn-sm btn-secondary"
                disabled={authBusy}
                onClick={() => handleDemoLogin('bob')}
              >
                Sign in as Bob
              </button>
            </>
          )}
        </div>
      </header>

      <main className="main-grid">
        <aside className="controls-column">
          {authError && <div className="alert alert-danger">{authError}</div>}
          {healthError && <div className="alert alert-danger">{healthError}</div>}
          {confirmNotice && <div className="alert alert-success">{confirmNotice}</div>}

          {!authLoading && !user ? (
            <section className="card">
              <h2>Sign in to Plan a Route</h2>
              <p className="muted">
                Choose a demo account in the header (Alice or Bob) to start planning multi-stop routes with browser GPS or manual origin lookup.
              </p>
              <div className="button-row">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={authBusy}
                  onClick={() => handleDemoLogin('alice')}
                >
                  Continue as Alice
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  disabled={authBusy}
                  onClick={() => handleDemoLogin('bob')}
                >
                  Continue as Bob
                </button>
              </div>
            </section>
          ) : (
            <>
              {/* 1. Origin Panel */}
              <section className="card">
                <div className="section-header">
                  <h2>1. Origin</h2>
                  <div className="button-row">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={handleUseBrowserGps}
                      disabled={gpsBusy || !user}
                    >
                      {gpsBusy ? 'Locating...' : 'Use Browser GPS'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        setShowManualOrigin((prev) => !prev);
                        setTimeout(() => manualOriginInputRef.current?.focus(), 0);
                      }}
                      disabled={!user}
                    >
                      {showManualOrigin ? 'Hide Manual Search' : 'Manual Origin'}
                    </button>
                  </div>
                </div>

                {gpsFallbackBanner && (
                  <div className="alert alert-warn" role="status">
                    <strong>GPS Fallback:</strong> {gpsFallbackBanner}
                  </div>
                )}

                {origin ? (
                  <div className="selected-place">
                    <div>
                      <div className="place-title">
                        <span className="marker-pill marker-origin">O</span>
                        <strong>{origin.label}</strong>
                        <span className="badge badge-subtle">
                          {origin.source === 'gps' ? 'Browser GPS' : 'Manual'}
                        </span>
                      </div>
                      {origin.formattedAddress && (
                        <div className="muted small">{origin.formattedAddress}</div>
                      )}
                    </div>
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      onClick={() => {
                        invalidatePreview();
                        setOrigin(null);
                      }}
                    >
                      Clear
                    </button>
                  </div>
                ) : (
                  <p className="muted small">
                    No origin selected yet. Use Browser GPS or search manually.
                  </p>
                )}

                {showManualOrigin && (
                  <div className="subpanel">
                    <form onSubmit={handleSearchOrigin} className="search-row">
                      <input
                        ref={manualOriginInputRef}
                        type="text"
                        className="input"
                        value={originQuery}
                        onChange={(e) => setOriginQuery(e.target.value)}
                        placeholder="Search starting place (e.g., Memorial University, Water St)"
                        aria-label="Manual origin search"
                      />
                      <button
                        type="submit"
                        className="btn btn-secondary btn-sm"
                        disabled={originSearchBusy}
                      >
                        {originSearchBusy ? 'Searching...' : 'Search'}
                      </button>
                    </form>
                    {originSearchError && <div className="field-error">{originSearchError}</div>}
                    {originCandidates.length > 0 && (
                      <ul className="candidate-list">
                        {originCandidates.map((c) => (
                          <li key={c.refId} className="candidate-item">
                            <div className="candidate-info">
                              <div className="candidate-name">{c.label}</div>
                              <div className="muted small">{c.formattedAddress}</div>
                            </div>
                            <button
                              type="button"
                              className="btn btn-primary btn-xs"
                              onClick={() => handleSelectManualOrigin(c)}
                            >
                              Set Origin
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </section>

              {/* 2. Manual Multi-Stop Form */}
              <section className="card">
                <h2>2. Multi-Stop Route</h2>

                {/* Destination (kind: 'geocode') */}
                <div className="form-group">
                  <label className="field-label" htmlFor="dest-search-input">
                    Verified Destination
                  </label>
                  <form onSubmit={handleSearchDestination} className="search-row">
                    <input
                      id="dest-search-input"
                      type="text"
                      className="input"
                      value={destQuery}
                      onChange={(e) => setDestQuery(e.target.value)}
                      placeholder="Search destination (e.g., Avalon Mall, Village Shopping Centre)"
                    />
                    <button
                      type="submit"
                      className="btn btn-secondary btn-sm"
                      disabled={destSearchBusy}
                    >
                      {destSearchBusy ? 'Searching...' : 'Find'}
                    </button>
                  </form>
                  {destSearchError && <div className="field-error">{destSearchError}</div>}

                  {destCandidates.length > 0 && (
                    <ul className="candidate-list">
                      {destCandidates.map((c) => {
                        const acc = accessibilityMeta(c.accessibilityStatus);
                        return (
                          <li key={c.refId} className="candidate-item">
                            <div className="candidate-info">
                              <div className="candidate-name">
                                {c.label}{' '}
                                <span className={`badge ${acc.className}`}>
                                  Access: {acc.label}
                                </span>
                              </div>
                              <div className="muted small">{c.formattedAddress}</div>
                            </div>
                            <button
                              type="button"
                              className="btn btn-primary btn-xs"
                              onClick={() => handleSelectDestination(c)}
                            >
                              Select
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}

                  {destination && (
                    <div className="selected-place">
                      <div>
                        <div className="place-title">
                          <span className="marker-pill marker-dest">D</span>
                          <strong>{destination.label}</strong>
                          <span
                            className={`badge ${accessibilityMeta(destination.accessibilityStatus).className}`}
                          >
                            Access: {accessibilityMeta(destination.accessibilityStatus).label}
                          </span>
                        </div>
                        <div className="muted small">{destination.formattedAddress}</div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-ghost btn-xs"
                        onClick={() => {
                          invalidatePreview();
                          setDestination(null);
                        }}
                      >
                        Clear
                      </button>
                    </div>
                  )}
                </div>

                {/* Intermediate Stops (kind: 'search') */}
                <div className="form-group">
                  <label className="field-label" htmlFor="stop-search-input">
                    Intermediate Stops ({stops.length}/{MAX_STOPS})
                  </label>
                  <form onSubmit={handleSearchStops} className="search-row">
                    <input
                      id="stop-search-input"
                      type="text"
                      className="input"
                      value={stopQuery}
                      onChange={(e) => setStopQuery(e.target.value)}
                      placeholder="Add stop (e.g., coffee, gas, pharmacy)"
                      disabled={stops.length >= MAX_STOPS}
                    />
                    <button
                      type="submit"
                      className="btn btn-secondary btn-sm"
                      disabled={stopSearchBusy || stops.length >= MAX_STOPS}
                    >
                      {stopSearchBusy ? 'Searching...' : 'Search Stops'}
                    </button>
                  </form>
                  {stopSearchError && <div className="field-error">{stopSearchError}</div>}

                  {stopCandidates.length > 0 && (
                    <ul className="candidate-list">
                      {stopCandidates.map((c) => {
                        const acc = accessibilityMeta(c.accessibilityStatus);
                        return (
                          <li key={c.refId} className="candidate-item">
                            <div className="candidate-info">
                              <div className="candidate-name">
                                {c.label}{' '}
                                <span className={`badge ${acc.className}`}>
                                  Access: {acc.label}
                                </span>
                              </div>
                              <div className="muted small">{c.formattedAddress}</div>
                            </div>
                            <button
                              type="button"
                              className="btn btn-primary btn-xs"
                              onClick={() => handleAddStop(c)}
                            >
                              + Add Stop
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}

                  {stops.length > 0 && (
                    <ol className="stops-list">
                      {stops.map((stop, idx) => {
                        const acc = accessibilityMeta(stop.accessibilityStatus);
                        return (
                          <li key={stop.refId} className="stop-card">
                            <div className="stop-card-top">
                              <div className="place-title">
                                <span className="marker-pill marker-stop">{idx + 1}</span>
                                <strong>{stop.label}</strong>
                              </div>
                              <button
                                type="button"
                                className="btn btn-ghost btn-xs"
                                onClick={() => handleRemoveStop(stop.refId)}
                              >
                                Remove
                              </button>
                            </div>
                            <div className="muted small">{stop.formattedAddress}</div>
                            <div className="stop-card-meta">
                              <span className={`badge ${acc.className}`}>
                                Accessibility: {acc.label}
                              </span>
                              <label className="visit-input-label">
                                Visit (min):
                                <input
                                  type="number"
                                  min={0}
                                  max={180}
                                  value={stop.visitMinutes}
                                  onChange={(e) => handleUpdateStopMinutes(stop.refId, e.target.value)}
                                  className="input input-minutes"
                                />
                              </label>
                            </div>
                          </li>
                        );
                      })}
                    </ol>
                  )}
                </div>

                {/* Optional Arrival Deadline */}
                <div className="form-group">
                  <label className="field-label" htmlFor="deadline-input">
                    Arrival Deadline (optional)
                  </label>
                  <div className="search-row">
                    <input
                      id="deadline-input"
                      type="datetime-local"
                      className="input"
                      value={deadlineLocal}
                      onChange={(e) => {
                        invalidatePreview();
                        setDeadlineLocal(e.target.value);
                      }}
                    />
                    {deadlineLocal && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => {
                          invalidatePreview();
                          setDeadlineLocal('');
                        }}
                      >
                        Clear
                      </button>
                    )}
                  </div>
                </div>

                {planError && <div className="alert alert-danger">{planError}</div>}

                <button
                  type="button"
                  className="btn btn-primary btn-full"
                  onClick={handlePreviewRoute}
                  disabled={!origin || !destination || planBusy}
                >
                  {planBusy ? 'Calculating Route...' : 'Preview Route'}
                </button>
              </section>

              {/* 3. Route Preview Card */}
              {planDraft && (
                <section className="card card-highlight" aria-label="Route Preview">
                  <div className="section-header">
                    <h2>Route Preview</h2>
                    <div className="badge-row">
                      <span
                        className={`badge ${
                          planDraft.preview.providerMode === 'live'
                            ? 'badge-live'
                            : 'badge-fixture'
                        }`}
                      >
                        {planDraft.preview.providerMode.toUpperCase()}
                      </span>
                      <span className="badge badge-subtle">v{planDraft.version}</span>
                    </div>
                  </div>

                  <div className="metrics-grid">
                    <div className="metric-box">
                      <span className="metric-label">Total Distance</span>
                      <strong className="metric-value">
                        {formatDistanceKm(planDraft.preview.distanceM)}
                      </strong>
                    </div>
                    <div className="metric-box">
                      <span className="metric-label">Driving Time</span>
                      <strong className="metric-value">
                        {formatDuration(planDraft.preview.driveDurationS)}
                      </strong>
                    </div>
                    <div className="metric-box">
                      <span className="metric-label">Stop Visit Time</span>
                      <strong className="metric-value">
                        {formatDuration(planDraft.preview.visitDurationS)}
                      </strong>
                    </div>
                    <div className="metric-box">
                      <span className="metric-label">Local ETA</span>
                      <strong className="metric-value">{planDraft.preview.etaLocal}</strong>
                    </div>
                  </div>

                  {planDraft.preview.deadlineUtc && (
                    <div className="deadline-row">
                      <span
                        className={`badge ${
                          planDraft.preview.deadlineFeasible ? 'badge-accessible' : 'badge-danger'
                        }`}
                      >
                        {planDraft.preview.deadlineFeasible
                          ? 'On Time (Feasible)'
                          : 'Misses Deadline'}
                      </span>
                      {planDraft.preview.slackMinutes !== null && (
                        <span className="muted small">
                          {planDraft.preview.slackMinutes >= 0
                            ? `${planDraft.preview.slackMinutes} min buffer`
                            : `${Math.abs(planDraft.preview.slackMinutes)} min late`}
                        </span>
                      )}
                    </div>
                  )}

                  {/* Per-leg breakdown */}
                  <div className="legs-section">
                    <h3>Per-Leg Breakdown</h3>
                    <ol className="legs-list">
                      {planDraft.preview.legs.map((leg, index) => {
                        const waypointLabels = [
                          planDraft.preview.origin.label,
                          ...planDraft.preview.stops.map((s) => s.label),
                          planDraft.preview.destination.label,
                        ];
                        const fromLabel = waypointLabels[index] || `Point ${index + 1}`;
                        const toLabel = waypointLabels[index + 1] || `Point ${index + 2}`;
                        return (
                          <li key={index} className="leg-item">
                            <span className="leg-route">
                              {fromLabel} → {toLabel}
                            </span>
                            <span className="leg-stats">
                              {formatDistanceKm(leg.distanceM)} · {formatDuration(leg.durationS)}
                            </span>
                          </li>
                        );
                      })}
                    </ol>
                  </div>

                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={historyOptIn}
                      onChange={(e) => setHistoryOptIn(e.target.checked)}
                    />
                    <span>Save trip to history (opt-in)</span>
                  </label>

                  {confirmError && <div className="alert alert-danger">{confirmError}</div>}

                  <div className="button-row">
                    <button
                      type="button"
                      className="btn btn-success"
                      onClick={handleConfirmTrip}
                      disabled={confirmBusy}
                    >
                      {confirmBusy ? 'Confirming...' : 'Confirm Trip'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={handleCancelPreview}
                      disabled={confirmBusy}
                    >
                      Cancel
                    </button>
                  </div>
                </section>
              )}

              {/* 4. Active Trip Panel */}
              <section className="card">
                <div className="section-header">
                  <h2>Active Trip</h2>
                  {activeTrip && (
                    <span
                      className={`badge ${
                        activeTrip.providerMode === 'live' ? 'badge-live' : 'badge-fixture'
                      }`}
                    >
                      {activeTrip.providerMode.toUpperCase()}
                    </span>
                  )}
                </div>

                {activeTripLoading ? (
                  <p className="muted small">Loading active trip...</p>
                ) : activeTripError ? (
                  <div className="alert alert-danger">{activeTripError}</div>
                ) : !activeTrip ? (
                  <p className="muted small">
                    No active trip yet. Preview and confirm a route above to start navigating.
                  </p>
                ) : (
                  <div className="active-trip-body">
                    <div className="metrics-grid">
                      <div className="metric-box">
                        <span className="metric-label">Distance</span>
                        <strong className="metric-value">
                          {formatDistanceKm(activeTrip.distanceM)}
                        </strong>
                      </div>
                      <div className="metric-box">
                        <span className="metric-label">Drive / Visit</span>
                        <strong className="metric-value">
                          {formatDuration(activeTrip.driveDurationS)} /{' '}
                          {formatDuration(activeTrip.visitDurationS)}
                        </strong>
                      </div>
                      <div className="metric-box">
                        <span className="metric-label">Local ETA</span>
                        <strong className="metric-value">{activeTrip.etaLocal}</strong>
                      </div>
                      <div className="metric-box">
                        <span className="metric-label">History</span>
                        <strong className="metric-value">
                          {activeTrip.historyOptIn ? 'Opted in' : 'Not saved'}
                        </strong>
                      </div>
                    </div>

                    {activeTrip.deadlineUtc && (
                      <div className="deadline-row">
                        <span
                          className={`badge ${
                            activeTrip.deadlineFeasible ? 'badge-accessible' : 'badge-danger'
                          }`}
                        >
                          {activeTrip.deadlineFeasible
                            ? 'On Time (Feasible)'
                            : 'Misses Deadline'}
                        </span>
                        {activeTrip.slackMinutes !== null && (
                          <span className="muted small">
                            {activeTrip.slackMinutes >= 0
                              ? `${activeTrip.slackMinutes} min buffer`
                              : `${Math.abs(activeTrip.slackMinutes)} min late`}
                          </span>
                        )}
                      </div>
                    )}

                    <ul className="active-waypoints">
                      <li>
                        <span className="marker-pill marker-origin">O</span>
                        <span>{activeTrip.origin.label}</span>
                      </li>
                      {activeTrip.stops.map((stop) => {
                        const acc = accessibilityMeta(stop.accessibility_status);
                        return (
                          <li key={stop.id}>
                            <span className="marker-pill marker-stop">{stop.position}</span>
                            <div className="active-stop-text">
                              <span>
                                {stop.label} ({stop.visit_minutes} min)
                              </span>
                              <span className={`badge ${acc.className}`}>
                                Access: {acc.label}
                              </span>
                            </div>
                          </li>
                        );
                      })}
                      <li>
                        <span className="marker-pill marker-dest">D</span>
                        <span>{activeTrip.destination.label}</span>
                      </li>
                    </ul>
                  </div>
                )}
              </section>
            </>
          )}
        </aside>

        <section className="map-column" aria-label="Route Map">
          <MapView
            preview={planDraft?.preview ?? null}
            activeTrip={activeTrip}
            draftOrigin={origin ? { lat: origin.lat, lng: origin.lng, label: origin.label } : null}
            draftStops={stops.map((s) => ({ lat: s.lat, lng: s.lng, label: s.label }))}
            draftDestination={
              destination
                ? { lat: destination.lat, lng: destination.lng, label: destination.label }
                : null
            }
          />
        </section>
      </main>
    </div>
  );
}
export default App;
