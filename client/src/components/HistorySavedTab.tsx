import { type FormEvent, useState } from 'react';
import {
  api,
  type PlaceCandidate,
  type SavedAddress,
  type TripHistoryEntry,
} from '../api';
import {
  formatDistanceKm,
  formatDuration,
  formatShortDate,
} from '../utils/format';

interface HistorySavedTabProps {
  savedAddresses: SavedAddress[];
  savedLoading: boolean;
  tripHistory: TripHistoryEntry[];
  historyLoading: boolean;
  onUseSavedAsOrigin: (address: SavedAddress) => Promise<void>;
  onSavedAddressesChanged: () => Promise<void>;
  onTripHistoryChanged: () => Promise<void>;
}

export function HistorySavedTab({
  savedAddresses,
  savedLoading,
  tripHistory,
  historyLoading,
  onUseSavedAsOrigin,
  onSavedAddressesChanged,
  onTripHistoryChanged,
}: HistorySavedTabProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [searchBusy, setSearchBusy] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<PlaceCandidate[]>([]);
  const [selectedCandidate, setSelectedCandidate] = useState<PlaceCandidate | null>(null);
  const [labelInput, setLabelInput] = useState('');
  const [ttlDays, setTtlDays] = useState('30');
  const [saveBusy, setSaveBusy] = useState(false);
  const [savedActionError, setSavedActionError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const [busyAddressId, setBusyAddressId] = useState<string | null>(null);

  const [historyError, setHistoryError] = useState<string | null>(null);
  const [busyHistoryId, setBusyHistoryId] = useState<string | null>(null);

  const handleSearch = async (e: FormEvent) => {
    e.preventDefault();
    const q = searchQuery.trim();
    if (q.length < 2) {
      setSearchError('Enter at least 2 characters to search a verified place.');
      return;
    }
    setSearchBusy(true);
    setSearchError(null);
    setSavedNotice(null);
    try {
      const res = await api.resolvePlaces({ query: q, kind: 'search', maxResults: 5 });
      setCandidates(res.candidates);
      if (res.candidates.length === 0) {
        setSearchError('No verified places found for that query.');
      }
    } catch (err) {
      setSearchError(err instanceof Error ? err.message : 'Place lookup failed.');
    } finally {
      setSearchBusy(false);
    }
  };

  const handlePickCandidate = (candidate: PlaceCandidate) => {
    setSelectedCandidate(candidate);
    setLabelInput(candidate.label.slice(0, 60));
    setCandidates([]);
    setSavedActionError(null);
  };

  const handleSaveAddress = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedCandidate) return;
    const cleanLabel = labelInput.trim();
    if (!cleanLabel) {
      setSavedActionError('Provide a label (e.g., Home, Work, Campus).');
      return;
    }
    const parsedTtl = Number.parseInt(ttlDays, 10);
    const clampedTtl = Number.isNaN(parsedTtl) ? 30 : Math.min(90, Math.max(1, parsedTtl));

    setSaveBusy(true);
    setSavedActionError(null);
    setSavedNotice(null);
    try {
      await api.createSavedAddress(cleanLabel, selectedCandidate.refId, clampedTtl);
      setSelectedCandidate(null);
      setLabelInput('');
      setSearchQuery('');
      setSavedNotice(`Saved "${cleanLabel}" (${clampedTtl}-day retention).`);
      await onSavedAddressesChanged();
    } catch (err) {
      setSavedActionError(err instanceof Error ? err.message : 'Could not save address.');
    } finally {
      setSaveBusy(false);
    }
  };

  const handleDeleteAddress = async (id: string) => {
    setBusyAddressId(id);
    setSavedActionError(null);
    setSavedNotice(null);
    try {
      await api.deleteSavedAddress(id);
      await onSavedAddressesChanged();
    } catch (err) {
      setSavedActionError(err instanceof Error ? err.message : 'Could not delete saved address.');
    } finally {
      setBusyAddressId(null);
    }
  };

  const handleUseOrigin = async (address: SavedAddress) => {
    setBusyAddressId(address.id);
    setSavedActionError(null);
    try {
      await onUseSavedAsOrigin(address);
    } catch (err) {
      setSavedActionError(err instanceof Error ? err.message : 'Could not activate saved origin.');
    } finally {
      setBusyAddressId(null);
    }
  };

  const handleDeleteHistory = async (id: string) => {
    setBusyHistoryId(id);
    setHistoryError(null);
    try {
      await api.deleteTripHistory(id);
      await onTripHistoryChanged();
    } catch (err) {
      setHistoryError(err instanceof Error ? err.message : 'Could not delete history entry.');
    } finally {
      setBusyHistoryId(null);
    }
  };

  return (
    <>
      <section className="card">
        <div className="section-header">
          <h2>Saved Addresses</h2>
          <span className="badge badge-subtle">{savedAddresses.length} saved</span>
        </div>
        <p className="muted tiny">
          Search a verified place and label it for one-click origin selection (1–90 day TTL).
        </p>

        <form onSubmit={handleSearch} className="search-row">
          <input
            type="text"
            className="input"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search place (e.g., Memorial University, Water St)"
            aria-label="Search place to save"
          />
          <button type="submit" className="btn btn-secondary btn-sm" disabled={searchBusy}>
            {searchBusy ? 'Searching...' : 'Find'}
          </button>
        </form>
        {searchError && <div className="field-error">{searchError}</div>}

        {candidates.length > 0 && (
          <ul className="candidate-list">
            {candidates.map((c) => (
              <li key={c.refId} className="candidate-item">
                <div className="candidate-info">
                  <div className="candidate-name">{c.label}</div>
                  <div className="muted tiny">{c.formattedAddress}</div>
                </div>
                <button
                  type="button"
                  className="btn btn-primary btn-xs"
                  onClick={() => handlePickCandidate(c)}
                >
                  Choose
                </button>
              </li>
            ))}
          </ul>
        )}

        {selectedCandidate && (
          <form onSubmit={handleSaveAddress} className="subpanel">
            <div className="muted tiny">
              Selected: <strong>{selectedCandidate.label}</strong> ({selectedCandidate.formattedAddress})
            </div>
            <div className="search-row">
              <input
                type="text"
                className="input"
                maxLength={60}
                value={labelInput}
                onChange={(e) => setLabelInput(e.target.value)}
                placeholder="Label (e.g., Home, Work)"
                aria-label="Saved address label"
              />
              <input
                type="number"
                min={1}
                max={90}
                className="input input-minutes"
                value={ttlDays}
                onChange={(e) => setTtlDays(e.target.value)}
                title="Retention TTL in days (1-90)"
                aria-label="Retention days"
              />
            </div>
            <div className="button-row">
              <button type="submit" className="btn btn-primary btn-xs" disabled={saveBusy}>
                {saveBusy ? 'Saving...' : 'Save Address'}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-xs"
                onClick={() => setSelectedCandidate(null)}
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        {savedNotice && <div className="alert alert-success">{savedNotice}</div>}
        {savedActionError && <div className="alert alert-danger">{savedActionError}</div>}

        {savedLoading ? (
          <p className="muted small">Loading saved addresses...</p>
        ) : savedAddresses.length === 0 ? (
          <p className="muted small">No saved addresses yet.</p>
        ) : (
          <ul className="candidate-list">
            {savedAddresses.map((addr) => {
              const busy = busyAddressId === addr.id;
              return (
                <li key={addr.id} className="saved-address-item">
                  <div className="candidate-info">
                    <div className="candidate-name">{addr.label}</div>
                    <div className="muted tiny">{addr.formattedAddress}</div>
                    <div className="muted tiny">Expires {formatShortDate(addr.expiresAt)}</div>
                  </div>
                  <div className="button-row">
                    <button
                      type="button"
                      className="btn btn-primary btn-xs"
                      disabled={busy}
                      onClick={() => handleUseOrigin(addr)}
                    >
                      {busy ? '...' : 'Use as Origin'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      disabled={busy}
                      onClick={() => handleDeleteAddress(addr.id)}
                    >
                      Delete
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="card">
        <div className="section-header">
          <h2>Opt-In Trip History</h2>
          <span className="badge badge-subtle">{tripHistory.length} trips</span>
        </div>
        <p className="muted tiny">
          Only trips confirmed with &ldquo;Save trip to history (opt-in)&rdquo; are stored here (30-day TTL).
        </p>

        {historyError && <div className="alert alert-danger">{historyError}</div>}

        {historyLoading ? (
          <p className="muted small">Loading trip history...</p>
        ) : tripHistory.length === 0 ? (
          <p className="muted small">No opt-in trip history entries stored.</p>
        ) : (
          <ul className="candidate-list">
            {tripHistory.map((trip) => {
              const statusClass =
                trip.status === 'completed'
                  ? 'badge-accessible'
                  : trip.status === 'active'
                    ? 'badge-live'
                    : 'badge-unknown';
              const isBusy = busyHistoryId === trip.id;
              return (
                <li key={trip.id} className="history-card">
                  <div className="stop-card-top">
                    <div className="badge-row">
                      <span className={`badge ${statusClass}`}>{trip.status.toUpperCase()}</span>
                      <span className="muted tiny">{formatShortDate(trip.createdAt)}</span>
                    </div>
                    <button
                      type="button"
                      className="btn btn-ghost btn-xs"
                      disabled={isBusy}
                      onClick={() => handleDeleteHistory(trip.id)}
                    >
                      {isBusy ? 'Deleting...' : 'Delete'}
                    </button>
                  </div>
                  <div className="history-route">
                    <strong>{trip.origin.label}</strong>
                    {trip.stops.length > 0 && (
                      <span>
                        {' '}
                        → {trip.stops.map((s) => s.label).join(' → ')}
                      </span>
                    )}
                    {' → '}
                    <strong>{trip.destination.label}</strong>
                  </div>
                  <div className="muted tiny">
                    {formatDistanceKm(trip.distanceM)} · Drive {formatDuration(trip.driveDurationS)} · Visit{' '}
                    {formatDuration(trip.visitDurationS)}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </>
  );
}
