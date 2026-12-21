import type { ReadyPlanDraft } from '../api';
import {
  accessibilityMeta,
  formatDistanceKm,
  formatDuration,
  formatPreferenceValue,
  preferenceDisplayLabel,
  providerBadgeClass,
} from '../utils/format';

interface RoutePreviewCardProps {
  planDraft: ReadyPlanDraft;
  historyOptIn: boolean;
  onHistoryOptInChange: (checked: boolean) => void;
  confirmBusy: boolean;
  confirmError: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}

export function RoutePreviewCard({
  planDraft,
  historyOptIn,
  onHistoryOptInChange,
  confirmBusy,
  confirmError,
  onConfirm,
  onCancel,
}: RoutePreviewCardProps) {
  const { preview } = planDraft;
  const isAi = planDraft.mode === 'ai';
  const effectiveProviderMode = isAi ? planDraft.providerMode : preview.providerMode;
  const destAcc = accessibilityMeta(preview.destination.accessibilityStatus);

  return (
    <section className="card card-highlight" aria-label="Route Preview">
      <div className="section-header">
        <h2>Route Preview</h2>
        <div className="badge-row">
          <span className={`badge ${providerBadgeClass(effectiveProviderMode)}`}>
            {effectiveProviderMode.toUpperCase()}
          </span>
          <span className="badge badge-subtle">
            {isAi ? 'AI' : 'Manual'} · v{planDraft.version}
          </span>
        </div>
      </div>

      {isAi && planDraft.summary && (
        <div className="ai-summary-box" role="status">
          <strong>AI Plan:</strong> {planDraft.summary}
        </div>
      )}

      {isAi && planDraft.activePreferences.length > 0 && (
        <div className="pref-badges-row" aria-label="Applied preferences">
          <span className="muted tiny">Applied prefs:</span>
          {planDraft.activePreferences.map((pref) => (
            <span key={pref.key} className="badge badge-pref">
              {preferenceDisplayLabel(pref.key)}: {formatPreferenceValue(pref.key, pref.value)}
            </span>
          ))}
        </div>
      )}

      <div className="metrics-grid">
        <div className="metric-box">
          <span className="metric-label">Distance</span>
          <strong className="metric-value">{formatDistanceKm(preview.distanceM)}</strong>
        </div>
        <div className="metric-box">
          <span className="metric-label">Drive / Visit</span>
          <strong className="metric-value">
            {formatDuration(preview.driveDurationS)} / {formatDuration(preview.visitDurationS)}
          </strong>
        </div>
        <div className="metric-box">
          <span className="metric-label">Total Time</span>
          <strong className="metric-value">{formatDuration(preview.totalDurationS)}</strong>
        </div>
        <div className="metric-box">
          <span className="metric-label">Local ETA</span>
          <strong className="metric-value">{preview.etaLocal}</strong>
        </div>
      </div>

      {preview.deadlineUtc && (
        <div className="deadline-row">
          <span
            className={`badge ${
              preview.deadlineFeasible ? 'badge-accessible' : 'badge-danger'
            }`}
          >
            {preview.deadlineFeasible ? 'On Time (Feasible)' : 'Misses Deadline'}
          </span>
          {preview.slackMinutes !== null && (
            <span className="muted small">
              {preview.slackMinutes >= 0
                ? `${preview.slackMinutes} min buffer`
                : `${Math.abs(preview.slackMinutes)} min late`}
            </span>
          )}
        </div>
      )}

      <div className="waypoints-preview">
        <h3>Waypoints &amp; Accessibility</h3>
        <ul className="active-waypoints">
          <li>
            <span className="marker-pill marker-origin">S</span>
            <div className="active-stop-text">
              <strong>{preview.origin.label}</strong>
            </div>
          </li>
          {preview.stops.map((stop, idx) => {
            const acc = accessibilityMeta(stop.accessibilityStatus);
            return (
              <li key={stop.refId}>
                <span className="marker-pill marker-stop">{idx + 1}</span>
                <div className="active-stop-text">
                  <span>
                    {stop.label} <span className="muted tiny">({stop.visitMinutes} min)</span>
                  </span>
                  <span className={`badge ${acc.className}`}>Access: {acc.label}</span>
                </div>
              </li>
            );
          })}
          <li>
            <span className="marker-pill marker-dest">D</span>
            <div className="active-stop-text">
              <strong>{preview.destination.label}</strong>
              <span className={`badge ${destAcc.className}`}>Access: {destAcc.label}</span>
            </div>
          </li>
        </ul>
      </div>

      {preview.legs.length > 0 && (
        <div className="legs-section">
          <h3>Per-Leg Breakdown</h3>
          <ol className="legs-list">
            {preview.legs.map((leg, index) => {
              const waypointLabels = [
                preview.origin.label,
                ...preview.stops.map((s) => s.label),
                preview.destination.label,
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
      )}

      <label className="checkbox-row">
        <input
          type="checkbox"
          checked={historyOptIn}
          onChange={(e) => onHistoryOptInChange(e.target.checked)}
        />
        <span>Save trip to history (opt-in, 30-day retention)</span>
      </label>

      {confirmError && <div className="alert alert-danger">{confirmError}</div>}

      <div className="button-row">
        <button
          type="button"
          className="btn btn-success btn-sm"
          onClick={onConfirm}
          disabled={confirmBusy}
        >
          {confirmBusy ? 'Confirming...' : 'Confirm Trip'}
        </button>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={onCancel}
          disabled={confirmBusy}
        >
          Cancel
        </button>
      </div>
    </section>
  );
}
