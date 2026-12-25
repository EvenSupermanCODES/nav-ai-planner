import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  ApiError,
  type AccessibilityStatus,
  type ActiveTrip,
  type AiClarifyingPlanResponse,
  type AiFallbackManualResponse,
  type AuthUser,
  type CandidatePlaceSummary,
  type HealthResponse,
  type PlaceCandidate,
  type PrivacySummaryResponse,
  type ReadyPlanDraft,
  type SavedAddress,
  type TripHistoryEntry,
  type TripLocationRequest,
  type UserPreference,
} from './api';
import { ActiveTripCard } from './components/ActiveTripCard';
import { HistorySavedTab } from './components/HistorySavedTab';
import { MapView, type MapMarkerPoint } from './components/MapView';
import { PreferencesPrivacyTab } from './components/PreferencesPrivacyTab';
import { RoutePreviewCard } from './components/RoutePreviewCard';
import {
  accessibilityMeta,
  formatPreferenceValue,
  preferenceDisplayLabel,
  providerBadgeClass,
} from './utils/format';

type SidebarTab = 'plan' | 'history' | 'preferences';
type PlannerMode = 'ai' | 'manual';

interface SelectedOrigin {
  refId: string;
  label: string;
  formattedAddress?: string;
  lat: number;
  lng: number;
  source: 'gps' | 'manual' | 'saved';
}

interface SelectedDestination {
  refId: string;
  label: string;
  formattedAddress: string;
  lat?: number;
  lng?: number;
  accessibilityStatus: AccessibilityStatus;
}

interface SelectedStop {
  refId: string;
  label: string;
  formattedAddress: string;
  lat?: number;
  lng?: number;
  visitMinutes: number;
  accessibilityStatus: AccessibilityStatus;
}

const MAX_STOPS = 6;

const AI_EXAMPLE_PROMPTS = [
  'Avalon Mall with gas & coffee',
  'Take me to the mall',
  'Village Shopping Centre with pharmacy and coffee',
] as const;

export function App() {
  // Server health & auth state
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [authLoading, setAuthLoading] = useState<boolean>(true);
  const [authBusy, setAuthBusy] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [accountEpoch, setAccountEpoch] = useState<number>(0);
  const accountSeqRef = useRef<number>(0);
  const accountAbortRef = useRef<AbortController | null>(null);

  // Navigation tabs & planner mode
  const [activeTab, setActiveTab] = useState<SidebarTab>('plan');
  const [plannerMode, setPlannerMode] = useState<PlannerMode>('ai');

  // Origin state (GPS, manual search, or saved address)
  const [origin, setOrigin] = useState<SelectedOrigin | null>(null);
  const [gpsBusy, setGpsBusy] = useState<boolean>(false);
  const [savedOriginBusyId, setSavedOriginBusyId] = useState<string | null>(null);
  const [gpsFallbackBanner, setGpsFallbackBanner] = useState<string | null>(null);
  const [showManualOrigin, setShowManualOrigin] = useState<boolean>(false);
  const [originQuery, setOriginQuery] = useState<string>('');
  const [originCandidates, setOriginCandidates] = useState<PlaceCandidate[]>([]);
  const [originSearchBusy, setOriginSearchBusy] = useState<boolean>(false);
  const [originSearchError, setOriginSearchError] = useState<string | null>(null);
  const manualOriginInputRef = useRef<HTMLInputElement | null>(null);

  // AI Planner state
  const [aiPrompt, setAiPrompt] = useState<string>('');
  const [aiBusy, setAiBusy] = useState<boolean>(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiOriginPrompt, setAiOriginPrompt] = useState<string | null>(null);
  const [aiClarification, setAiClarification] = useState<AiClarifyingPlanResponse | null>(null);
  const [aiReplyText, setAiReplyText] = useState<string>('');
  const [aiFallback, setAiFallback] = useState<AiFallbackManualResponse | null>(null);

  // Manual Destination state (verified via kind: 'geocode')
  const [destQuery, setDestQuery] = useState<string>('');
  const [destCandidates, setDestCandidates] = useState<PlaceCandidate[]>([]);
  const [destSearchBusy, setDestSearchBusy] = useState<boolean>(false);
  const [destSearchError, setDestSearchError] = useState<string | null>(null);
  const [destination, setDestination] = useState<SelectedDestination | null>(null);

  // Manual Intermediate stops state (verified via kind: 'search')
  const [stopQuery, setStopQuery] = useState<string>('');
  const [stopCandidates, setStopCandidates] = useState<PlaceCandidate[]>([]);
  const [stopSearchBusy, setStopSearchBusy] = useState<boolean>(false);
  const [stopSearchError, setStopSearchError] = useState<string | null>(null);
  const [stops, setStops] = useState<SelectedStop[]>([]);

  // Optional arrival deadline input (shared across AI & Manual)
  const [deadlineLocal, setDeadlineLocal] = useState<string>('');

  // Shared Route preview & confirmation state
  const [planDraft, setPlanDraft] = useState<ReadyPlanDraft | null>(null);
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
  const [busyStopId, setBusyStopId] = useState<string | null>(null);
  const [tripActionBusy, setTripActionBusy] = useState<'complete' | 'cancel' | null>(null);
  const [locationBusy, setLocationBusy] = useState<boolean>(false);
  const [locationNotice, setLocationNotice] = useState<string | null>(null);
  const locationRequestSeqRef = useRef<number>(0);

  // Capability D state: preferences, saved addresses, history, privacy summary
  const [preferences, setPreferences] = useState<UserPreference[]>([]);
  const [preferencesLoading, setPreferencesLoading] = useState<boolean>(false);
  const [savedAddresses, setSavedAddresses] = useState<SavedAddress[]>([]);
  const [savedAddressesLoading, setSavedAddressesLoading] = useState<boolean>(false);
  const [tripHistory, setTripHistory] = useState<TripHistoryEntry[]>([]);
  const [historyLoading, setHistoryLoading] = useState<boolean>(false);
  const [privacySummary, setPrivacySummary] = useState<PrivacySummaryResponse | null>(null);
  const [privacyLoading, setPrivacyLoading] = useState<boolean>(false);

  const clearDraftWorkspace = useCallback(() => {
    planRequestSeqRef.current += 1;
    setOrigin(null);
    setGpsBusy(false);
    setSavedOriginBusyId(null);
    setGpsFallbackBanner(null);
    setShowManualOrigin(false);
    setOriginQuery('');
    setOriginCandidates([]);
    setOriginSearchBusy(false);
    setOriginSearchError(null);
    setAiPrompt('');
    setAiBusy(false);
    setAiError(null);
    setAiOriginPrompt(null);
    setAiClarification(null);
    setAiReplyText('');
    setAiFallback(null);
    setDestQuery('');
    setDestCandidates([]);
    setDestSearchBusy(false);
    setDestSearchError(null);
    setDestination(null);
    setStopQuery('');
    setStopCandidates([]);
    setStopSearchBusy(false);
    setStopSearchError(null);
    setStops([]);
    setDeadlineLocal('');
    setPlanDraft(null);
    setPlanBusy(false);
    setPlanError(null);
    setHistoryOptIn(false);
    setConfirmBusy(false);
    setConfirmError(null);
    setConfirmNotice(null);
    setActiveTrip(null);
    setActiveTripError(null);
    setBusyStopId(null);
    setTripActionBusy(null);
    locationRequestSeqRef.current += 1;
    setLocationBusy(false);
    setLocationNotice(null);
  }, []);

  const resetAllAccountState = useCallback(() => {
    accountAbortRef.current?.abort();
    accountAbortRef.current = new AbortController();
    accountSeqRef.current += 1;
    setAccountEpoch((prev) => prev + 1);
    clearDraftWorkspace();
    setPlannerMode('ai');
    setActiveTripLoading(false);
    setPreferences([]);
    setPreferencesLoading(false);
    setSavedAddresses([]);
    setSavedAddressesLoading(false);
    setTripHistory([]);
    setHistoryLoading(false);
    setPrivacySummary(null);
    setPrivacyLoading(false);
  }, [clearDraftWorkspace]);

  const invalidatePreview = useCallback(() => {
    planRequestSeqRef.current += 1;
    setPlanDraft(null);
    setPlanError(null);
    setAiError(null);
    setAiClarification(null);
    setAiReplyText('');
    setConfirmError(null);
    setHistoryOptIn(false);
  }, []);

  const getActiveSignal = useCallback((externalSignal?: AbortSignal): AbortSignal => {
    if (externalSignal) return externalSignal;
    if (!accountAbortRef.current || accountAbortRef.current.signal.aborted) {
      accountAbortRef.current = new AbortController();
    }
    return accountAbortRef.current.signal;
  }, []);

  const hydrateActiveTrip = useCallback(
    async (externalSignal?: AbortSignal) => {
      const seq = accountSeqRef.current;
      const signal = getActiveSignal(externalSignal);
      setActiveTripLoading(true);
      setActiveTripError(null);
      try {
        const res = await api.getActiveTrip(signal);
        if (!signal.aborted && accountSeqRef.current === seq) {
          setActiveTrip(res.trip);
        }
      } catch (err) {
        if (signal.aborted || accountSeqRef.current !== seq) return;
        setActiveTripError(err instanceof Error ? err.message : 'Failed to load active trip.');
      } finally {
        if (!signal.aborted && accountSeqRef.current === seq) {
          setActiveTripLoading(false);
        }
      }
    },
    [getActiveSignal]
  );

  const hydratePreferences = useCallback(
    async (externalSignal?: AbortSignal) => {
      const seq = accountSeqRef.current;
      const signal = getActiveSignal(externalSignal);
      setPreferencesLoading(true);
      try {
        const res = await api.getPreferences(signal);
        if (!signal.aborted && accountSeqRef.current === seq) setPreferences(res.preferences);
      } catch {
        if (!signal.aborted && accountSeqRef.current === seq) setPreferences([]);
      } finally {
        if (!signal.aborted && accountSeqRef.current === seq) setPreferencesLoading(false);
      }
    },
    [getActiveSignal]
  );

  const hydrateSavedAddresses = useCallback(
    async (externalSignal?: AbortSignal) => {
      const seq = accountSeqRef.current;
      const signal = getActiveSignal(externalSignal);
      setSavedAddressesLoading(true);
      try {
        const res = await api.getSavedAddresses(signal);
        if (!signal.aborted && accountSeqRef.current === seq) setSavedAddresses(res.addresses);
      } catch {
        if (!signal.aborted && accountSeqRef.current === seq) setSavedAddresses([]);
      } finally {
        if (!signal.aborted && accountSeqRef.current === seq) setSavedAddressesLoading(false);
      }
    },
    [getActiveSignal]
  );

  const hydrateTripHistory = useCallback(
    async (externalSignal?: AbortSignal) => {
      const seq = accountSeqRef.current;
      const signal = getActiveSignal(externalSignal);
      setHistoryLoading(true);
      try {
        const res = await api.getTripHistory(signal);
        if (!signal.aborted && accountSeqRef.current === seq) setTripHistory(res.trips);
      } catch {
        if (!signal.aborted && accountSeqRef.current === seq) setTripHistory([]);
      } finally {
        if (!signal.aborted && accountSeqRef.current === seq) setHistoryLoading(false);
      }
    },
    [getActiveSignal]
  );

  const hydratePrivacySummary = useCallback(
    async (externalSignal?: AbortSignal) => {
      const seq = accountSeqRef.current;
      const signal = getActiveSignal(externalSignal);
      setPrivacyLoading(true);
      try {
        const res = await api.getPrivacySummary(signal);
        if (!signal.aborted && accountSeqRef.current === seq) setPrivacySummary(res);
      } catch {
        if (!signal.aborted && accountSeqRef.current === seq) setPrivacySummary(null);
      } finally {
        if (!signal.aborted && accountSeqRef.current === seq) setPrivacyLoading(false);
      }
    },
    [getActiveSignal]
  );

  const hydrateAllUserData = useCallback(
    async (signal?: AbortSignal) => {
      await Promise.all([
        hydrateActiveTrip(signal),
        hydratePreferences(signal),
        hydrateSavedAddresses(signal),
        hydrateTripHistory(signal),
        hydratePrivacySummary(signal),
      ]);
    },
    [
      hydrateActiveTrip,
      hydratePreferences,
      hydrateSavedAddresses,
      hydrateTripHistory,
      hydratePrivacySummary,
    ]
  );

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
        await hydrateAllUserData(controller.signal);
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
  }, [hydrateAllUserData]);

  const handleDemoLogin = async (username: 'alice' | 'bob') => {
    setAuthBusy(true);
    setAuthError(null);
    resetAllAccountState();
    const switchSeq = accountSeqRef.current;
    try {
      const res = await api.demoLogin(username);
      if (accountSeqRef.current !== switchSeq) return;
      setUser(res.user);
      await hydrateAllUserData();
    } catch (err) {
      if (accountSeqRef.current !== switchSeq) return;
      setAuthError(err instanceof Error ? err.message : 'Demo login failed.');
    } finally {
      if (accountSeqRef.current === switchSeq) {
        setAuthBusy(false);
      }
    }
  };

  const handleLogout = async () => {
    setAuthBusy(true);
    setAuthError(null);
    resetAllAccountState();
    setActiveTab('plan');
    const switchSeq = accountSeqRef.current;
    try {
      await api.logout();
      if (accountSeqRef.current !== switchSeq) return;
      setUser(null);
    } catch (err) {
      if (accountSeqRef.current !== switchSeq) return;
      setAuthError(err instanceof Error ? err.message : 'Sign out failed.');
    } finally {
      if (accountSeqRef.current === switchSeq) {
        setAuthBusy(false);
      }
    }
  };

  const parseDeadlineUtc = (): { ok: true; value: string | null } | { ok: false; error: string } => {
    if (!deadlineLocal.trim()) {
      return { ok: true, value: null };
    }
    const parsed = new Date(deadlineLocal);
    if (Number.isNaN(parsed.getTime())) {
      return { ok: false, error: 'Invalid arrival deadline date/time.' };
    }
    return { ok: true, value: parsed.toISOString() };
  };

  // Origin: Browser GPS with graceful fallback preserving entered prompt/stops/destination
  const handleUseBrowserGps = () => {
    setGpsFallbackBanner(null);
    setOriginSearchError(null);
    setConfirmNotice(null);
    setAiOriginPrompt(null);

    if (!navigator.geolocation) {
      setShowManualOrigin(true);
      setGpsFallbackBanner(
        'Browser geolocation is not supported. Search for a manual origin below — your route inputs are preserved.'
      );
      setTimeout(() => manualOriginInputRef.current?.focus(), 0);
      return;
    }

    const sessionSeq = accountSeqRef.current;
    setGpsBusy(true);
    navigator.geolocation.getCurrentPosition(
      async (position) => {
        if (accountSeqRef.current !== sessionSeq) return;
        const { latitude, longitude, accuracy } = position.coords;
        const roundedAccuracy = Number.isFinite(accuracy) ? Math.round(accuracy) : undefined;

        if (roundedAccuracy !== undefined && roundedAccuracy > 150) {
          setGpsBusy(false);
          setShowManualOrigin(true);
          setGpsFallbackBanner(
            `GPS accuracy (${roundedAccuracy}m) exceeds the 150m limit. Pick a manual or saved origin — your route inputs are preserved.`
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
          if (accountSeqRef.current !== sessionSeq) return;
          invalidatePreview();
          setOrigin({
            refId: saved.originRef,
            label: saved.label,
            lat: saved.lat,
            lng: saved.lng,
            source: 'gps',
          });
          setAiOriginPrompt(null);
          setShowManualOrigin(false);
          setOriginCandidates([]);
          setGpsFallbackBanner(null);
        } catch (err) {
          if (accountSeqRef.current !== sessionSeq) return;
          setShowManualOrigin(true);
          setGpsFallbackBanner(
            `${err instanceof Error ? err.message : 'Could not verify GPS origin.'} Use manual or saved origin below.`
          );
          setTimeout(() => manualOriginInputRef.current?.focus(), 0);
        } finally {
          if (accountSeqRef.current === sessionSeq) {
            setGpsBusy(false);
          }
        }
      },
      (geoErr) => {
        if (accountSeqRef.current !== sessionSeq) return;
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
          `${reason} Pick a saved address or search manually below — your inputs are preserved.`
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

  const handleUseSavedAddressAsOrigin = async (address: SavedAddress, switchToPlanTab = false) => {
    const sessionSeq = accountSeqRef.current;
    setSavedOriginBusyId(address.id);
    setOriginSearchError(null);
    setGpsFallbackBanner(null);
    setConfirmNotice(null);
    setAiOriginPrompt(null);
    try {
      const minted = await api.savedAddressToRef(address.id);
      if (accountSeqRef.current !== sessionSeq) return;
      invalidatePreview();
      setOrigin({
        refId: minted.refId,
        label: minted.label,
        formattedAddress: minted.formattedAddress,
        lat: minted.lat,
        lng: minted.lng,
        source: 'saved',
      });
      setAiOriginPrompt(null);
      setShowManualOrigin(false);
      setOriginCandidates([]);
      if (switchToPlanTab) {
        setActiveTab('plan');
      }
    } catch (err) {
      if (accountSeqRef.current !== sessionSeq) return;
      setOriginSearchError(
        err instanceof Error ? err.message : 'Could not activate saved address as origin.'
      );
      throw err;
    } finally {
      if (accountSeqRef.current === sessionSeq) {
        setSavedOriginBusyId(null);
      }
    }
  };

  // Manual Origin search (POST /api/places/resolve)
  const handleSearchOrigin = async (e: FormEvent) => {
    e.preventDefault();
    const q = originQuery.trim();
    if (q.length < 2) {
      setOriginSearchError('Enter at least 2 characters to search for an origin.');
      return;
    }
    const sessionSeq = accountSeqRef.current;
    setOriginSearchBusy(true);
    setOriginSearchError(null);
    try {
      const res = await api.resolvePlaces({
        query: q,
        kind: 'search',
        maxResults: 5,
        ...(origin ? { originRef: origin.refId } : {}),
      });
      if (accountSeqRef.current !== sessionSeq) return;
      setOriginCandidates(res.candidates);
      if (res.candidates.length === 0) {
        setOriginSearchError('No matching verified places found.');
      }
    } catch (err) {
      if (accountSeqRef.current !== sessionSeq) return;
      setOriginSearchError(err instanceof Error ? err.message : 'Origin lookup failed.');
    } finally {
      if (accountSeqRef.current === sessionSeq) {
        setOriginSearchBusy(false);
      }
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
    setAiOriginPrompt(null);
    setOriginCandidates([]);
    setShowManualOrigin(false);
    setGpsFallbackBanner(null);
    setConfirmNotice(null);
  };

  // AI Planner execution (initial plan, candidate pick, or clarification reply)
  const runAiPlan = async (params: {
    prompt: string;
    draftId?: string;
    selectedRefId?: string;
  }) => {
    if (!origin) {
      setAiError(null);
      setAiOriginPrompt(
        'Select a starting origin above (Use Browser GPS, Manual Origin, or a Saved address) before planning with AI.'
      );
      return;
    }
    const cleanPrompt = params.prompt.trim();
    if (!cleanPrompt) {
      setAiOriginPrompt(null);
      setAiError('Describe your trip (e.g., "Avalon Mall with gas & coffee").');
      return;
    }

    const deadlineCheck = parseDeadlineUtc();
    if (!deadlineCheck.ok) {
      setAiError(deadlineCheck.error);
      return;
    }

    const requestSeq = ++planRequestSeqRef.current;
    setAiBusy(true);
    setAiError(null);
    setAiOriginPrompt(null);
    setPlanError(null);
    setConfirmError(null);
    setConfirmNotice(null);
    setHistoryOptIn(false);

    if (!params.draftId) {
      setAiClarification(null);
      setAiReplyText('');
      setAiFallback(null);
    }

    const browserTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/St_Johns';

    try {
      const res = await api.planTripAi({
        originRef: origin.refId,
        prompt: cleanPrompt,
        draftId: params.draftId,
        selectedRefId: params.selectedRefId,
        deadlineUtc: deadlineCheck.value,
        timezone: browserTz,
      });

      // Ignore late responses superseded by newer user actions
      if (planRequestSeqRef.current !== requestSeq) {
        return;
      }

      if (res.status === 'fallback_manual') {
        setAiClarification(null);
        setPlanDraft(null);
        setAiFallback(res);
        const serverPreserved =
          'preservedDestination' in res && typeof res.preservedDestination === 'string'
            ? res.preservedDestination.trim()
            : '';
        const fallbackQuery = serverPreserved || aiPrompt.trim();
        if (fallbackQuery) {
          setDestQuery((prev) => (prev.trim() ? prev : fallbackQuery));
        }
        setPlannerMode('manual');
        return;
      }

      setAiFallback(null);
      if (res.status === 'clarifying') {
        setPlanDraft(null);
        setAiClarification(res);
        setAiReplyText('');
      } else {
        setAiClarification(null);
        setAiReplyText('');
        setPlanDraft(res);
      }
    } catch (err) {
      if (planRequestSeqRef.current !== requestSeq) {
        return;
      }
      setAiError(err instanceof Error ? err.message : 'AI planning request failed.');
    } finally {
      if (planRequestSeqRef.current === requestSeq) {
        setAiBusy(false);
      }
    }
  };

  const handleAiPlanSubmit = async (e: FormEvent) => {
    e.preventDefault();
    await runAiPlan({ prompt: aiPrompt });
  };

  const handleAiSelectCandidate = async (candidate: CandidatePlaceSummary) => {
    if (!aiClarification) return;
    await runAiPlan({
      prompt: `Selected ${candidate.label}`,
      draftId: aiClarification.draft,
      selectedRefId: candidate.refId,
    });
  };

  const handleAiReplySubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!aiClarification) return;
    await runAiPlan({
      prompt: aiReplyText,
      draftId: aiClarification.draft,
    });
  };

  // Manual Destination search (POST /api/places/resolve with kind: 'search')
  const handleSearchDestination = async (e: FormEvent) => {
    e.preventDefault();
    const q = destQuery.trim();
    if (q.length < 2) {
      setDestSearchError('Enter at least 2 characters to search for a destination.');
      return;
    }
    const sessionSeq = accountSeqRef.current;
    setDestSearchBusy(true);
    setDestSearchError(null);
    try {
      const res = await api.resolvePlaces({
        query: q,
        kind: 'search',
        maxResults: 5,
        ...(origin ? { originRef: origin.refId } : {}),
      });
      if (accountSeqRef.current !== sessionSeq) return;
      setDestCandidates(res.candidates);
      if (res.candidates.length === 0) {
        setDestSearchError('No verified destination matched your query.');
      }
    } catch (err) {
      if (accountSeqRef.current !== sessionSeq) return;
      setDestSearchError(err instanceof Error ? err.message : 'Destination lookup failed.');
    } finally {
      if (accountSeqRef.current === sessionSeq) {
        setDestSearchBusy(false);
      }
    }
  };

  const handleSelectDestination = (candidate: SelectedDestination) => {
    invalidatePreview();
    setDestination(candidate);
    setDestQuery('');
    setDestCandidates([]);
    setDestSearchError(null);
    setConfirmNotice(null);
  };

  // Manual Intermediate stop search (POST /api/places/resolve with kind: 'search')
  const handleSearchStops = async (e: FormEvent) => {
    e.preventDefault();
    const q = stopQuery.trim();
    if (q.length < 2) {
      setStopSearchError('Enter at least 2 characters to search for a stop.');
      return;
    }
    const sessionSeq = accountSeqRef.current;
    setStopSearchBusy(true);
    setStopSearchError(null);
    try {
      const res = await api.resolvePlaces({
        query: q,
        kind: 'search',
        maxResults: 5,
        ...(origin ? { originRef: origin.refId } : {}),
      });
      if (accountSeqRef.current !== sessionSeq) return;
      setStopCandidates(res.candidates);
      if (res.candidates.length === 0) {
        setStopSearchError('No verified stops found for that query.');
      }
    } catch (err) {
      if (accountSeqRef.current !== sessionSeq) return;
      setStopSearchError(err instanceof Error ? err.message : 'Stop search failed.');
    } finally {
      if (accountSeqRef.current === sessionSeq) {
        setStopSearchBusy(false);
      }
    }
  };

  const handleAddStop = (candidate: SelectedDestination) => {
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

  // Manual Preview Route (POST /api/trips/plan, mode: 'manual')
  const handlePreviewRoute = async () => {
    if (!origin || !destination) {
      setPlanError('Select both a verified origin and a verified destination first.');
      return;
    }

    const deadlineCheck = parseDeadlineUtc();
    if (!deadlineCheck.ok) {
      setPlanError(deadlineCheck.error);
      return;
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
        deadlineUtc: deadlineCheck.value,
        timezone: browserTz,
      });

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

  // Confirm Trip (POST /api/trips/confirm with Idempotency-Key)
  const handleConfirmTrip = async () => {
    if (!planDraft) return;
    const sessionSeq = accountSeqRef.current;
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
      if (accountSeqRef.current !== sessionSeq) return;
      setPlanDraft(null);
      setAiClarification(null);
      setAiFallback(null);
      setHistoryOptIn(false);
      locationRequestSeqRef.current += 1;
      setLocationNotice(null);
      setConfirmNotice(
        `Trip confirmed (${confirmed.preview.providerMode.toUpperCase()}). ${
          confirmed.historyOptIn ? 'Saved to opt-in history (30-day TTL).' : 'Not saved to history.'
        }`
      );
      await Promise.all([hydrateActiveTrip(), hydrateTripHistory(), hydratePrivacySummary()]);
    } catch (err) {
      if (accountSeqRef.current !== sessionSeq) return;
      setConfirmError(err instanceof Error ? err.message : 'Could not confirm trip.');
    } finally {
      if (accountSeqRef.current === sessionSeq) {
        setConfirmBusy(false);
      }
    }
  };

  // Active Trip Actions: Mark Stop Done, Complete Trip, Cancel Trip
  const handleCompleteStop = async (tripId: string, stopId: string) => {
    const sessionSeq = accountSeqRef.current;
    setBusyStopId(stopId);
    setActiveTripError(null);
    try {
      const res = await api.completeTripStop(tripId, stopId);
      if (accountSeqRef.current !== sessionSeq) return;
      setActiveTrip(res.trip);
    } catch (err) {
      if (accountSeqRef.current !== sessionSeq) return;
      setActiveTripError(err instanceof Error ? err.message : 'Could not mark stop done.');
    } finally {
      if (accountSeqRef.current === sessionSeq) {
        setBusyStopId(null);
      }
    }
  };

  const handleSimulateOffRoute = async (tripId: string, payload: TripLocationRequest) => {
    const requestSeq = ++locationRequestSeqRef.current;
    setLocationBusy(true);
    setActiveTripError(null);
    try {
      const res = await api.postTripLocation(tripId, payload);
      if (locationRequestSeqRef.current !== requestSeq) {
        return;
      }
      setActiveTrip(res.trip);
      if (res.status === 'rerouted') {
        setLocationNotice(
          res.simulated
            ? `Off-route detected (${res.distanceFromRouteM}m) — route & ETA recalculated (Simulated GPS)`
            : `Off-route detected (${res.distanceFromRouteM}m) — route & ETA recalculated`
        );
      } else {
        setLocationNotice(
          `On route (${res.distanceFromRouteM}m from path) — route & ETA unchanged.`
        );
      }
    } catch (err) {
      if (locationRequestSeqRef.current !== requestSeq) {
        return;
      }
      setActiveTripError(err instanceof Error ? err.message : 'Could not update trip location.');
    } finally {
      if (locationRequestSeqRef.current === requestSeq) {
        setLocationBusy(false);
      }
    }
  };

  const handleCompleteTrip = async (tripId: string) => {
    const sessionSeq = accountSeqRef.current;
    setTripActionBusy('complete');
    setActiveTripError(null);
    try {
      const res = await api.completeTrip(tripId);
      if (accountSeqRef.current !== sessionSeq) return;
      locationRequestSeqRef.current += 1;
      setLocationBusy(false);
      setLocationNotice(null);
      setActiveTrip(null);
      setConfirmNotice(
        res.retainedInHistory
          ? 'Trip completed and saved in your opt-in history.'
          : 'Trip completed and cleared (not opted into history).'
      );
      await Promise.all([hydrateTripHistory(), hydratePrivacySummary()]);
    } catch (err) {
      if (accountSeqRef.current !== sessionSeq) return;
      setActiveTripError(err instanceof Error ? err.message : 'Could not complete trip.');
    } finally {
      if (accountSeqRef.current === sessionSeq) {
        setTripActionBusy(null);
      }
    }
  };

  const handleCancelTrip = async (tripId: string) => {
    const sessionSeq = accountSeqRef.current;
    setTripActionBusy('cancel');
    setActiveTripError(null);
    try {
      const res = await api.cancelTrip(tripId);
      if (accountSeqRef.current !== sessionSeq) return;
      locationRequestSeqRef.current += 1;
      setLocationBusy(false);
      setLocationNotice(null);
      setActiveTrip(null);
      setConfirmNotice(
        res.retainedInHistory
          ? 'Trip cancelled (retained in opt-in history).'
          : 'Trip cancelled and cleared.'
      );
      await Promise.all([hydrateTripHistory(), hydratePrivacySummary()]);
    } catch (err) {
      if (accountSeqRef.current !== sessionSeq) return;
      setActiveTripError(err instanceof Error ? err.message : 'Could not cancel trip.');
    } finally {
      if (accountSeqRef.current === sessionSeq) {
        setTripActionBusy(null);
      }
    }
  };

  const handlePrivacyPurged = async () => {
    clearDraftWorkspace();
    await hydrateAllUserData();
  };

  const mapsMode = health?.mapsMode;
  const llmMode = health?.llmMode;

  const deadlineIsPast = (() => {
    if (!deadlineLocal.trim()) return false;
    const parsed = new Date(deadlineLocal);
    return !Number.isNaN(parsed.getTime()) && parsed.getTime() < Date.now();
  })();

  const draftStopsWithCoords: MapMarkerPoint[] = stops
    .filter((s): s is SelectedStop & { lat: number; lng: number } =>
      typeof s.lat === 'number' && typeof s.lng === 'number'
    )
    .map((s) => ({ lat: s.lat, lng: s.lng, label: s.label }));

  const draftDestWithCoords: MapMarkerPoint | null =
    destination && typeof destination.lat === 'number' && typeof destination.lng === 'number'
      ? { lat: destination.lat, lng: destination.lng, label: destination.label }
      : null;

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="header-brand">
          <h1>Hariat Nav AI</h1>
          <div className="badge-row">
            {mapsMode ? (
              <span
                className={`badge ${providerBadgeClass(mapsMode)}`}
                title={`Maps provider mode: ${mapsMode}`}
              >
                MAPS: {mapsMode.toUpperCase()}
              </span>
            ) : healthError ? (
              <span className="badge badge-danger" title={healthError}>
                SERVER OFFLINE
              </span>
            ) : (
              <span className="badge badge-unknown">CHECKING...</span>
            )}
            {llmMode && (
              <span
                className={`badge ${providerBadgeClass(llmMode)}`}
                title={`LLM provider mode: ${llmMode}`}
              >
                LLM: {llmMode.toUpperCase()}
              </span>
            )}
          </div>
        </div>

        <div className="header-auth">
          {authLoading ? (
            <span className="muted small">Checking session...</span>
          ) : user ? (
            <>
              <span className="user-pill">
                <strong>{user.displayName}</strong> ({user.username})
              </span>
              <button
                type="button"
                className={`btn btn-xs ${user.username === 'alice' ? 'btn-active-user' : 'btn-secondary'}`}
                disabled={authBusy}
                onClick={() => handleDemoLogin('alice')}
              >
                Alice
              </button>
              <button
                type="button"
                className={`btn btn-xs ${user.username === 'bob' ? 'btn-active-user' : 'btn-secondary'}`}
                disabled={authBusy}
                onClick={() => handleDemoLogin('bob')}
              >
                Bob
              </button>
              <button
                type="button"
                className="btn btn-xs btn-ghost"
                disabled={authBusy}
                onClick={handleLogout}
              >
                Sign out
              </button>
            </>
          ) : (
            <>
              <span className="muted small">Demo:</span>
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={authBusy}
                onClick={() => handleDemoLogin('alice')}
              >
                Sign in as Alice
              </button>
              <button
                type="button"
                className="btn btn-xs btn-secondary"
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

          {!authLoading && !user ? (
            <section className="card">
              <h2>Sign in to Plan a Route</h2>
              <p className="muted small">
                Choose a demo account (Alice or Bob) to plan multi-stop routes with AI orchestration,
                manual fallback, explicit preferences, and privacy controls.
              </p>
              <div className="button-row">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={authBusy}
                  onClick={() => handleDemoLogin('alice')}
                >
                  Continue as Alice
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={authBusy}
                  onClick={() => handleDemoLogin('bob')}
                >
                  Continue as Bob
                </button>
              </div>
            </section>
          ) : (
            <>
              {/* 3-Tab Navigation */}
              <nav className="tab-bar" role="tablist" aria-label="Navigation sections">
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'plan'}
                  className={`tab-btn ${activeTab === 'plan' ? 'tab-btn-active' : ''}`}
                  onClick={() => setActiveTab('plan')}
                >
                  Plan
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'history'}
                  className={`tab-btn ${activeTab === 'history' ? 'tab-btn-active' : ''}`}
                  onClick={() => {
                    setActiveTab('history');
                    hydrateSavedAddresses();
                    hydrateTripHistory();
                  }}
                >
                  History &amp; Saved
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeTab === 'preferences'}
                  className={`tab-btn ${activeTab === 'preferences' ? 'tab-btn-active' : ''}`}
                  onClick={() => {
                    setActiveTab('preferences');
                    hydratePreferences();
                    hydratePrivacySummary();
                  }}
                >
                  Prefs &amp; Privacy
                </button>
              </nav>

              {confirmNotice && <div className="alert alert-success">{confirmNotice}</div>}

              {activeTab === 'plan' && (
                <>
                  {/* Compact Origin Selector */}
                  <section className="card">
                    <div className="section-header">
                      <h2>Origin</h2>
                      <div className="button-row">
                        <button
                          type="button"
                          className="btn btn-primary btn-xs"
                          onClick={handleUseBrowserGps}
                          disabled={gpsBusy || !user}
                        >
                          {gpsBusy ? 'Locating...' : 'Use Browser GPS'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          onClick={() => {
                            setShowManualOrigin((prev) => !prev);
                            setTimeout(() => manualOriginInputRef.current?.focus(), 0);
                          }}
                          disabled={!user}
                        >
                          {showManualOrigin ? 'Hide Search' : 'Manual Origin'}
                        </button>
                      </div>
                    </div>

                    {savedAddresses.length > 0 && (
                      <div className="saved-quick-row">
                        <span className="muted tiny">Saved:</span>
                        <div className="chip-row">
                          {savedAddresses.map((addr) => (
                            <button
                              key={addr.id}
                              type="button"
                              className="chip"
                              disabled={savedOriginBusyId === addr.id}
                              onClick={() => {
                                void handleUseSavedAddressAsOrigin(addr, false).catch(() => {});
                              }}
                              title={addr.formattedAddress}
                            >
                              {savedOriginBusyId === addr.id ? 'Loading...' : addr.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    )}

                    {gpsFallbackBanner && (
                      <div className="alert alert-warn" role="status">
                        <strong>GPS Fallback:</strong> {gpsFallbackBanner}
                      </div>
                    )}

                    {origin ? (
                      <div className="selected-place">
                        <div className="min-w-0">
                          <div className="place-title">
                            <span className="marker-pill marker-origin">S</span>
                            <strong>{origin.label}</strong>
                            <span className="badge badge-subtle">
                              {origin.source === 'gps'
                                ? 'GPS'
                                : origin.source === 'saved'
                                  ? 'Saved'
                                  : 'Manual'}
                            </span>
                          </div>
                          {origin.formattedAddress && (
                            <div className="muted tiny">{origin.formattedAddress}</div>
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
                      <p className="muted tiny">
                        Select Browser GPS, Manual Origin, or a saved address to begin.
                      </p>
                    )}

                    {originSearchError && !showManualOrigin && (
                      <div className="field-error">{originSearchError}</div>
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
                            placeholder="Search starting place (e.g., Memorial University)"
                            aria-label="Manual origin search"
                          />
                          <button
                            type="submit"
                            className="btn btn-secondary btn-xs"
                            disabled={originSearchBusy}
                          >
                            {originSearchBusy ? '...' : 'Search'}
                          </button>
                        </form>
                        {originSearchError && <div className="field-error">{originSearchError}</div>}
                        {originCandidates.length > 0 && (
                          <ul className="candidate-list">
                            {originCandidates.map((c) => (
                              <li key={c.refId} className="candidate-item">
                                <div className="candidate-info">
                                  <div className="candidate-name">{c.label}</div>
                                  <div className="muted tiny">{c.formattedAddress}</div>
                                </div>
                                <button
                                  type="button"
                                  className="btn btn-primary btn-xs"
                                  onClick={() => handleSelectManualOrigin(c)}
                                >
                                  Set
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                  </section>

                  {/* Planner Mode Toggle + Active Planner Panel */}
                  <section className="card">
                    <div className="mode-toggle" role="group" aria-label="Planner mode">
                      <button
                        type="button"
                        className={`mode-btn ${plannerMode === 'ai' ? 'mode-btn-active' : ''}`}
                        onClick={() => setPlannerMode('ai')}
                      >
                        AI Assistant
                      </button>
                      <button
                        type="button"
                        className={`mode-btn ${plannerMode === 'manual' ? 'mode-btn-active' : ''}`}
                        onClick={() => setPlannerMode('manual')}
                      >
                        Manual Multi-Stop
                      </button>
                    </div>

                    {plannerMode === 'ai' ? (
                      <div className="planner-panel">
                        <form onSubmit={handleAiPlanSubmit} className="form-group">
                          <label className="field-label" htmlFor="ai-prompt-input">
                            Where would you like to go?
                          </label>
                          <div className="chip-row">
                            {AI_EXAMPLE_PROMPTS.map((example) => (
                              <button
                                key={example}
                                type="button"
                                className="chip"
                                onClick={() => {
                                  setAiPrompt(example);
                                  setAiError(null);
                                  setAiClarification(null);
                                  setAiReplyText('');
                                  setAiFallback(null);
                                }}
                              >
                                {example}
                              </button>
                            ))}
                          </div>
                          <textarea
                            id="ai-prompt-input"
                            className="input textarea"
                            rows={2}
                            maxLength={500}
                            value={aiPrompt}
                            onChange={(e) => {
                              setAiPrompt(e.target.value);
                              if (aiClarification) {
                                setAiClarification(null);
                                setAiReplyText('');
                              }
                            }}
                            placeholder="e.g., Avalon Mall with gas & coffee"
                          />

                          <div className="form-group">
                            <label className="field-label" htmlFor="ai-deadline-input">
                              Arrival Deadline (optional)
                            </label>
                            <div className="search-row">
                              <input
                                id="ai-deadline-input"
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
                                  className="btn btn-ghost btn-xs"
                                  onClick={() => {
                                    invalidatePreview();
                                    setDeadlineLocal('');
                                  }}
                                >
                                  Clear
                                </button>
                              )}
                            </div>
                            {deadlineIsPast && (
                              <div className="alert alert-warn" role="status">
                                This arrival deadline is in the past — the planned route will be
                                flagged as missing the deadline.
                              </div>
                            )}
                          </div>

                          {aiOriginPrompt && !origin && (
                            <div className="alert alert-warn" role="status">
                              {aiOriginPrompt}
                            </div>
                          )}

                          {aiError && <div className="alert alert-danger">{aiError}</div>}

                          <button
                            type="submit"
                            className="btn btn-primary btn-sm btn-full"
                            disabled={!aiPrompt.trim() || aiBusy}
                          >
                            {aiBusy ? 'Planning with AI...' : 'Plan with AI'}
                          </button>
                        </form>

                        {/* Clarifying Question Panel */}
                        {aiClarification && (
                          <div className="clarify-box" role="region" aria-label="AI Clarification">
                            <div className="section-header">
                              <span className="badge badge-warn">Clarification Needed</span>
                              <button
                                type="button"
                                className="btn btn-ghost btn-xs"
                                onClick={() => {
                                  setAiClarification(null);
                                  setAiReplyText('');
                                }}
                              >
                                Reset
                              </button>
                            </div>
                            <p className="clarify-question">{aiClarification.question}</p>

                            {aiClarification.activePreferences.length > 0 && (
                              <div className="pref-badges-row">
                                <span className="muted tiny">Active prefs:</span>
                                {aiClarification.activePreferences.map((pref) => (
                                  <span key={pref.key} className="badge badge-pref">
                                    {preferenceDisplayLabel(pref.key)}:{' '}
                                    {formatPreferenceValue(pref.key, pref.value)}
                                  </span>
                                ))}
                              </div>
                            )}

                            {aiClarification.candidateRefs.length > 0 && (
                              <ul className="candidate-list">
                                {aiClarification.candidateRefs.map((cand) => {
                                  const acc = accessibilityMeta(cand.accessibilityStatus);
                                  return (
                                    <li key={cand.refId} className="candidate-item">
                                      <div className="candidate-info">
                                        <div className="candidate-name">
                                          {cand.label}{' '}
                                          <span className={`badge ${acc.className}`}>
                                            Access: {acc.label}
                                          </span>
                                        </div>
                                        <div className="muted tiny">{cand.formattedAddress}</div>
                                      </div>
                                      <button
                                        type="button"
                                        className="btn btn-primary btn-xs"
                                        disabled={aiBusy}
                                        onClick={() => handleAiSelectCandidate(cand)}
                                      >
                                        Choose
                                      </button>
                                    </li>
                                  );
                                })}
                              </ul>
                            )}

                            <form onSubmit={handleAiReplySubmit} className="search-row">
                              <input
                                type="text"
                                className="input"
                                value={aiReplyText}
                                onChange={(e) => setAiReplyText(e.target.value)}
                                placeholder="Or type a short reply..."
                                aria-label="Clarification reply"
                              />
                              <button
                                type="submit"
                                className="btn btn-secondary btn-xs"
                                disabled={!aiReplyText.trim() || aiBusy}
                              >
                                {aiBusy ? '...' : 'Reply'}
                              </button>
                            </form>
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="planner-panel">
                        {/* AI Fallback Banner (when 503 fallback_manual occurred) */}
                        {aiFallback && (
                          <div className="alert alert-warn" role="status">
                            <div className="section-header">
                              <strong>AI Planner Fallback ({aiFallback.code})</strong>
                              <button
                                type="button"
                                className="btn btn-ghost btn-xs"
                                onClick={() => setAiFallback(null)}
                              >
                                Dismiss
                              </button>
                            </div>
                            <p className="small" style={{ margin: '0.2rem 0 0' }}>
                              {aiFallback.message ||
                                'AI trip planning is unavailable. Your selected origin is preserved for manual planning.'}
                            </p>
                            {aiFallback.candidateRefs.length > 0 && (
                              <div className="fallback-candidates">
                                <div className="muted tiny" style={{ marginBottom: '0.25rem' }}>
                                  Discovered verified places:
                                </div>
                                <ul className="candidate-list fallback-candidates-list">
                                  {aiFallback.candidateRefs.map((c) => {
                                    const acc = accessibilityMeta(c.accessibilityStatus);
                                    const isSelectedDest = destination?.refId === c.refId;
                                    const isAddedStop = stops.some((s) => s.refId === c.refId);
                                    return (
                                      <li key={c.refId} className="candidate-item">
                                        <div className="candidate-info">
                                          <div className="candidate-name">
                                            {c.label}{' '}
                                            <span className={`badge ${acc.className}`}>
                                              Access: {acc.label}
                                            </span>
                                          </div>
                                          <div className="muted tiny">{c.formattedAddress}</div>
                                        </div>
                                        <div className="button-row">
                                          <button
                                            type="button"
                                            className={`btn btn-xs ${isSelectedDest ? 'btn-checked' : 'btn-primary'}`}
                                            disabled={isSelectedDest}
                                            aria-pressed={isSelectedDest}
                                            onClick={() => handleSelectDestination(c)}
                                          >
                                            {isSelectedDest ? 'Dest ✓' : 'Dest'}
                                          </button>
                                          <button
                                            type="button"
                                            className={`btn btn-xs ${isAddedStop ? 'btn-checked' : 'btn-secondary'}`}
                                            disabled={isAddedStop}
                                            aria-pressed={isAddedStop}
                                            onClick={() => handleAddStop(c)}
                                          >
                                            {isAddedStop ? 'Added ✓' : '+ Stop'}
                                          </button>
                                        </div>
                                      </li>
                                    );
                                  })}
                                </ul>
                              </div>
                            )}
                          </div>
                        )}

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
                              placeholder="Search destination (e.g., Avalon Mall)"
                            />
                            <button
                              type="submit"
                              className="btn btn-secondary btn-xs"
                              disabled={destSearchBusy}
                            >
                              {destSearchBusy ? '...' : 'Find'}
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
                                      <div className="muted tiny">{c.formattedAddress}</div>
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
                              <div className="min-w-0">
                                <div className="place-title">
                                  <span className="marker-pill marker-dest">D</span>
                                  <strong>{destination.label}</strong>
                                  <span
                                    className={`badge ${accessibilityMeta(destination.accessibilityStatus).className}`}
                                  >
                                    Access: {accessibilityMeta(destination.accessibilityStatus).label}
                                  </span>
                                </div>
                                <div className="muted tiny">{destination.formattedAddress}</div>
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
                              className="btn btn-secondary btn-xs"
                              disabled={stopSearchBusy || stops.length >= MAX_STOPS}
                            >
                              {stopSearchBusy ? '...' : 'Search'}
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
                                      <div className="muted tiny">{c.formattedAddress}</div>
                                    </div>
                                    <button
                                      type="button"
                                      className="btn btn-primary btn-xs"
                                      onClick={() => handleAddStop(c)}
                                    >
                                      + Add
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
                                    <div className="muted tiny">{stop.formattedAddress}</div>
                                    <div className="stop-card-meta">
                                      <span className={`badge ${acc.className}`}>
                                        Access: {acc.label}
                                      </span>
                                      <label className="visit-input-label">
                                        Visit (min):
                                        <input
                                          type="number"
                                          min={0}
                                          max={180}
                                          value={stop.visitMinutes}
                                          onChange={(e) =>
                                            handleUpdateStopMinutes(stop.refId, e.target.value)
                                          }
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
                          <label className="field-label" htmlFor="manual-deadline-input">
                            Arrival Deadline (optional)
                          </label>
                          <div className="search-row">
                            <input
                              id="manual-deadline-input"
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
                                className="btn btn-ghost btn-xs"
                                onClick={() => {
                                  invalidatePreview();
                                  setDeadlineLocal('');
                                }}
                              >
                                Clear
                              </button>
                            )}
                          </div>
                          {deadlineIsPast && (
                            <div className="alert alert-warn" role="status">
                              This arrival deadline is in the past — the planned route will be
                              flagged as missing the deadline.
                            </div>
                          )}
                        </div>

                        {!origin && destination && (
                          <div className="alert alert-warn" role="status">
                            Select a starting origin above before previewing your manual route.
                          </div>
                        )}

                        {planError && <div className="alert alert-danger">{planError}</div>}

                        <button
                          type="button"
                          className="btn btn-primary btn-sm btn-full"
                          onClick={handlePreviewRoute}
                          disabled={!origin || !destination || planBusy}
                        >
                          {planBusy ? 'Calculating Route...' : 'Preview Route'}
                        </button>
                      </div>
                    )}
                  </section>

                  {/* Shared Route Preview Card */}
                  {planDraft && (
                    <RoutePreviewCard
                      planDraft={planDraft}
                      hasActiveTrip={Boolean(activeTrip)}
                      historyOptIn={historyOptIn}
                      onHistoryOptInChange={setHistoryOptIn}
                      confirmBusy={confirmBusy}
                      confirmError={confirmError}
                      onConfirm={handleConfirmTrip}
                      onCancel={invalidatePreview}
                    />
                  )}

                  {/* Active Trip Card */}
                  <ActiveTripCard
                    activeTrip={activeTrip}
                    loading={activeTripLoading}
                    error={activeTripError}
                    busyStopId={busyStopId}
                    tripActionBusy={tripActionBusy}
                    locationBusy={locationBusy}
                    locationNotice={locationNotice}
                    onCompleteStop={handleCompleteStop}
                    onSimulateOffRoute={handleSimulateOffRoute}
                    onCompleteTrip={handleCompleteTrip}
                    onCancelTrip={handleCancelTrip}
                  />
                </>
              )}

              {activeTab === 'history' && (
                <HistorySavedTab
                  key={`${user?.id ?? 'anon'}-${accountEpoch}`}
                  savedAddresses={savedAddresses}
                  savedLoading={savedAddressesLoading}
                  tripHistory={tripHistory}
                  historyLoading={historyLoading}
                  onUseSavedAsOrigin={(addr) => handleUseSavedAddressAsOrigin(addr, true)}
                  onSavedAddressesChanged={async () => {
                    await Promise.all([hydrateSavedAddresses(), hydratePrivacySummary()]);
                  }}
                  onTripHistoryChanged={async () => {
                    await Promise.all([hydrateTripHistory(), hydratePrivacySummary()]);
                  }}
                />
              )}

              {activeTab === 'preferences' && (
                <PreferencesPrivacyTab
                  key={`${user?.id ?? 'anon'}-${accountEpoch}`}
                  preferences={preferences}
                  preferencesLoading={preferencesLoading}
                  privacySummary={privacySummary}
                  privacyLoading={privacyLoading}
                  onPreferencesChanged={async () => {
                    await Promise.all([hydratePreferences(), hydratePrivacySummary()]);
                  }}
                  onPrivacyDataPurged={handlePrivacyPurged}
                />
              )}
            </>
          )}
        </aside>

        <section className="map-column" aria-label="Route Map">
          <MapView
            preview={planDraft?.preview ?? null}
            activeTrip={activeTrip}
            draftOrigin={origin ? { lat: origin.lat, lng: origin.lng, label: origin.label } : null}
            draftStops={draftStopsWithCoords}
            draftDestination={draftDestWithCoords}
          />
        </section>
      </main>
    </div>
  );
}

export default App;
