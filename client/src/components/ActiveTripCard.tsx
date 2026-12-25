import type { ActiveTrip, TripLocationRequest } from '../api';
import {
  accessibilityMeta,
  formatDistanceKm,
  formatDuration,
  providerBadgeClass,
} from '../utils/format';

interface ActiveTripCardProps {
  activeTrip: ActiveTrip | null;
  loading: boolean;
  error: string | null;
  busyStopId: string | null;
  tripActionBusy: 'complete' | 'cancel' | null;
  locationBusy: boolean;
  locationNotice: string | null;
  onCompleteStop: (tripId: string, stopId: string) => void;
  onSimulateOffRoute: (tripId: string, payload: TripLocationRequest) => void;
  onCompleteTrip: (tripId: string) => void;
  onCancelTrip: (tripId: string) => void;
}

export function ActiveTripCard({
  activeTrip,
  loading,
  error,
  busyStopId,
  tripActionBusy,
  locationBusy,
  locationNotice,
  onCompleteStop,
  onSimulateOffRoute,
  onCompleteTrip,
  onCancelTrip,
}: ActiveTripCardProps) {
  return (
    <section className="card" aria-label="Active Trip">
      <div className="section-header">
        <h2>Active Trip</h2>
        {activeTrip && (
          <div className="badge-row">
            <span className={`badge ${providerBadgeClass(activeTrip.providerMode)}`}>
              {activeTrip.providerMode.toUpperCase()}
            </span>
            <span className="badge badge-subtle">v{activeTrip.version}</span>
          </div>
        )}
      </div>

      {loading ? (
        <p className="muted small">Loading active trip...</p>
      ) : error ? (
        <div className="alert alert-danger">{error}</div>
      ) : !activeTrip ? (
        <p className="muted small">
          No active trip. Plan and confirm a route above to start navigating.
        </p>
      ) : (
        <div className="active-trip-body">
          {locationNotice && (
            <div className="alert alert-warn" role="status">
              {locationNotice}
            </div>
          )}

          <div className="metrics-grid">
            <div className="metric-box">
              <span className="metric-label">Distance</span>
              <strong className="metric-value">
                {formatDistanceKm(activeTrip.distanceM)}
              </strong>
            </div>
            <div className="metric-box">
              <span className="metric-label">Drive / Rem. Visit</span>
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
            <div className="deadline-row" role="status">
              <span
                className={`badge ${
                  activeTrip.deadlineFeasible ? 'badge-accessible' : 'badge-danger'
                }`}
              >
                {activeTrip.deadlineFeasible
                  ? 'On Time (Feasible)'
                  : new Date(activeTrip.deadlineUtc).getTime() < Date.now()
                    ? 'Deadline in Past'
                    : 'Misses Deadline'}
              </span>
              {activeTrip.slackMinutes !== null && (
                <span className="muted small">
                  {activeTrip.deadlineFeasible
                    ? `${Math.max(0, activeTrip.slackMinutes)} min buffer`
                    : `${Math.max(1, Math.abs(activeTrip.slackMinutes))} min after deadline`}
                </span>
              )}
            </div>
          )}

          <ul className="active-waypoints">
            <li>
              <span className="marker-pill marker-origin">S</span>
              <span className="active-stop-text">
                <strong>{activeTrip.origin.label}</strong>
              </span>
            </li>
            {activeTrip.stops.map((stop) => {
              const acc = accessibilityMeta(stop.accessibility_status);
              const isDone = Boolean(stop.completed_at);
              const isStopBusy = busyStopId === stop.id;
              return (
                <li key={stop.id} className={isDone ? 'waypoint-done' : ''}>
                  <span className="marker-pill marker-stop">{stop.position}</span>
                  <div className="active-stop-row">
                    <div className="active-stop-text">
                      <span className={isDone ? 'text-strike' : ''}>
                        {stop.label}{' '}
                        <span className="muted tiny">({stop.visit_minutes} min)</span>
                      </span>
                      <span className={`badge ${acc.className}`}>Access: {acc.label}</span>
                      {isDone && <span className="badge badge-accessible">Done</span>}
                    </div>
                    {!isDone && (
                      <button
                        type="button"
                        className="btn btn-secondary btn-xs"
                        disabled={isStopBusy || tripActionBusy !== null || locationBusy}
                        onClick={() => onCompleteStop(activeTrip.id, stop.id)}
                      >
                        {isStopBusy ? 'Saving...' : 'Mark Done'}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
            {(() => {
              const destAcc = accessibilityMeta(
                activeTrip.destination.accessibilityStatus ?? 'unknown'
              );
              return (
                <li>
                  <span className="marker-pill marker-dest">D</span>
                  <div className="active-stop-text">
                    <strong>{activeTrip.destination.label}</strong>
                    <span className={`badge ${destAcc.className}`}>Access: {destAcc.label}</span>
                  </div>
                </li>
              );
            })()}
          </ul>

          <div className="button-row">
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={locationBusy || tripActionBusy !== null || busyStopId !== null}
              onClick={() => {
                const simulatedLat = Math.min(
                  89.999,
                  Number((activeTrip.origin.lat + 0.003).toFixed(6))
                );
                const simulatedLng = Number(activeTrip.origin.lng.toFixed(6));
                onSimulateOffRoute(activeTrip.id, {
                  lat: simulatedLat,
                  lng: simulatedLng,
                  accuracyM: 12,
                  simulated: true,
                });
              }}
            >
              {locationBusy ? 'Recalculating...' : 'Simulate Off-Route GPS (Demo)'}
            </button>
            <button
              type="button"
              className="btn btn-success btn-sm"
              disabled={tripActionBusy !== null || busyStopId !== null || locationBusy}
              onClick={() => onCompleteTrip(activeTrip.id)}
            >
              {tripActionBusy === 'complete' ? 'Completing...' : 'Complete Trip'}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={tripActionBusy !== null || busyStopId !== null || locationBusy}
              onClick={() => onCancelTrip(activeTrip.id)}
            >
              {tripActionBusy === 'cancel' ? 'Cancelling...' : 'Cancel Trip'}
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
