import { type FormEvent, useState } from 'react';
import {
  api,
  type PreferenceKey,
  type PrivacySummaryResponse,
  type UserPreference,
} from '../api';
import {
  formatPreferenceValue,
  formatShortDate,
  preferenceDisplayLabel,
} from '../utils/format';

interface PreferencesPrivacyTabProps {
  preferences: UserPreference[];
  preferencesLoading: boolean;
  privacySummary: PrivacySummaryResponse | null;
  privacyLoading: boolean;
  onPreferencesChanged: () => Promise<void>;
  onPrivacyDataPurged: () => Promise<void>;
}

const COFFEE_PRESETS = ['Tim Hortons', 'Starbucks', 'Jumping Bean'] as const;

export function PreferencesPrivacyTab({
  preferences,
  preferencesLoading,
  privacySummary,
  privacyLoading,
  onPreferencesChanged,
  onPrivacyDataPurged,
}: PreferencesPrivacyTabProps) {
  // Explicit preference inputs (each with unchecked-by-default consent checkbox)
  const [coffeeValue, setCoffeeValue] = useState('Tim Hortons');
  const [coffeeConsent, setCoffeeConsent] = useState(false);

  const [avoidTollsValue, setAvoidTollsValue] = useState<'true' | 'false'>('true');
  const [tollsConsent, setTollsConsent] = useState(false);

  const [accessibilityValue, setAccessibilityValue] = useState('');
  const [accessibilityConsent, setAccessibilityConsent] = useState(false);

  const [savingKey, setSavingKey] = useState<PreferenceKey | null>(null);
  const [deletingKey, setDeletingKey] = useState<PreferenceKey | null>(null);
  const [prefError, setPrefError] = useState<string | null>(null);
  const [prefNotice, setPrefNotice] = useState<string | null>(null);

  // Two-step purge confirmation
  const [confirmPurgeStep, setConfirmPurgeStep] = useState(false);
  const [purgeBusy, setPurgeBusy] = useState(false);
  const [purgeError, setPurgeError] = useState<string | null>(null);
  const [purgeNotice, setPurgeNotice] = useState<string | null>(null);

  const handleSavePreference = async (
    e: FormEvent,
    key: PreferenceKey,
    rawValue: string,
    hasConsent: boolean,
    resetConsent: () => void
  ) => {
    e.preventDefault();
    const trimmed = rawValue.trim();
    if (!trimmed) {
      setPrefError(`Enter a value for ${preferenceDisplayLabel(key)}.`);
      return;
    }
    if (!hasConsent) {
      setPrefError('Check the explicit consent box before saving this preference.');
      return;
    }

    setSavingKey(key);
    setPrefError(null);
    setPrefNotice(null);
    try {
      await api.savePreference(key, trimmed, true);
      resetConsent();
      setPrefNotice(`Saved ${preferenceDisplayLabel(key)} preference.`);
      await onPreferencesChanged();
    } catch (err) {
      setPrefError(err instanceof Error ? err.message : 'Could not save preference.');
    } finally {
      setSavingKey(null);
    }
  };

  const handleDeletePreference = async (key: PreferenceKey) => {
    setDeletingKey(key);
    setPrefError(null);
    setPrefNotice(null);
    try {
      await api.deletePreference(key);
      setPrefNotice(`Removed ${preferenceDisplayLabel(key)} preference.`);
      await onPreferencesChanged();
    } catch (err) {
      setPrefError(err instanceof Error ? err.message : 'Could not remove preference.');
    } finally {
      setDeletingKey(null);
    }
  };

  const handlePurgeAll = async () => {
    setPurgeBusy(true);
    setPurgeError(null);
    setPurgeNotice(null);
    try {
      const res = await api.purgeAllPrivacyData();
      setConfirmPurgeStep(false);
      const d = res.deleted;
      setPurgeNotice(
        `Deleted personal records: ${d.preferences} prefs, ${d.savedAddresses} addresses, ${d.trips} trips, ${d.drafts} drafts.`
      );
      await onPrivacyDataPurged();
    } catch (err) {
      setPurgeError(err instanceof Error ? err.message : 'Failed to delete personal data.');
    } finally {
      setPurgeBusy(false);
    }
  };

  return (
    <>
      <section className="card">
        <div className="section-header">
          <h2>Explicit Preferences</h2>
          <span className="badge badge-subtle">{preferences.length} active</span>
        </div>
        <p className="muted tiny">
          Preferences are only stored when you explicitly check consent and save. Never inferred silently.
        </p>

        {prefNotice && <div className="alert alert-success">{prefNotice}</div>}
        {prefError && <div className="alert alert-danger">{prefError}</div>}

        {/* Active saved preferences */}
        {preferencesLoading ? (
          <p className="muted small">Loading saved preferences...</p>
        ) : preferences.length > 0 ? (
          <ul className="candidate-list">
            {preferences.map((pref) => (
              <li key={pref.key} className="candidate-item">
                <div className="candidate-info">
                  <div className="candidate-name">
                    {preferenceDisplayLabel(pref.key)}:{' '}
                    <span className="badge badge-pref">
                      {formatPreferenceValue(pref.key, pref.value)}
                    </span>
                  </div>
                  <div className="muted tiny">Consented {formatShortDate(pref.consentGivenAt)}</div>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost btn-xs"
                  disabled={deletingKey === pref.key}
                  onClick={() => handleDeletePreference(pref.key)}
                >
                  {deletingKey === pref.key ? 'Removing...' : 'Remove'}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted tiny">No saved preferences for this account yet.</p>
        )}

        {/* 1. coffeeChain */}
        <form
          className="pref-form"
          onSubmit={(e) =>
            handleSavePreference(e, 'coffeeChain', coffeeValue, coffeeConsent, () =>
              setCoffeeConsent(false)
            )
          }
        >
          <label className="field-label" htmlFor="pref-coffee-input">
            Coffee Chain
          </label>
          <div className="chip-row">
            {COFFEE_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                className={`chip ${coffeeValue === preset ? 'chip-active' : ''}`}
                onClick={() => setCoffeeValue(preset)}
              >
                {preset}
              </button>
            ))}
          </div>
          <input
            id="pref-coffee-input"
            type="text"
            className="input"
            maxLength={80}
            value={coffeeValue}
            onChange={(e) => setCoffeeValue(e.target.value)}
            placeholder="e.g., Tim Hortons, Starbucks, Jumping Bean"
          />
          <label className="checkbox-row checkbox-compact">
            <input
              type="checkbox"
              checked={coffeeConsent}
              onChange={(e) => setCoffeeConsent(e.target.checked)}
            />
            <span>I consent to save my preferred coffee chain for trip planning</span>
          </label>
          <button
            type="submit"
            className="btn btn-primary btn-xs"
            disabled={!coffeeConsent || !coffeeValue.trim() || savingKey === 'coffeeChain'}
          >
            {savingKey === 'coffeeChain' ? 'Saving...' : 'Save Coffee Chain'}
          </button>
        </form>

        {/* 2. avoidTolls */}
        <form
          className="pref-form"
          onSubmit={(e) =>
            handleSavePreference(e, 'avoidTolls', avoidTollsValue, tollsConsent, () =>
              setTollsConsent(false)
            )
          }
        >
          <label className="field-label" htmlFor="pref-tolls-select">
            Avoid Tolls
          </label>
          <select
            id="pref-tolls-select"
            className="input"
            value={avoidTollsValue}
            onChange={(e) => setAvoidTollsValue(e.target.value as 'true' | 'false')}
          >
            <option value="true">Yes — avoid toll routes (true)</option>
            <option value="false">No — allow toll routes (false)</option>
          </select>
          <label className="checkbox-row checkbox-compact">
            <input
              type="checkbox"
              checked={tollsConsent}
              onChange={(e) => setTollsConsent(e.target.checked)}
            />
            <span>I consent to save my toll-avoidance preference</span>
          </label>
          <button
            type="submit"
            className="btn btn-primary btn-xs"
            disabled={!tollsConsent || savingKey === 'avoidTolls'}
          >
            {savingKey === 'avoidTolls' ? 'Saving...' : 'Save Toll Preference'}
          </button>
        </form>

        {/* 3. accessibilityNeed */}
        <form
          className="pref-form"
          onSubmit={(e) =>
            handleSavePreference(
              e,
              'accessibilityNeed',
              accessibilityValue,
              accessibilityConsent,
              () => setAccessibilityConsent(false)
            )
          }
        >
          <label className="field-label" htmlFor="pref-access-input">
            Accessibility Need
          </label>
          <input
            id="pref-access-input"
            type="text"
            className="input"
            maxLength={80}
            value={accessibilityValue}
            onChange={(e) => setAccessibilityValue(e.target.value)}
            placeholder="e.g., wheelchair accessible, step-free entrance"
          />
          <label className="checkbox-row checkbox-compact">
            <input
              type="checkbox"
              checked={accessibilityConsent}
              onChange={(e) => setAccessibilityConsent(e.target.checked)}
            />
            <span>I explicitly consent to save this accessibility requirement</span>
          </label>
          <button
            type="submit"
            className="btn btn-primary btn-xs"
            disabled={
              !accessibilityConsent ||
              !accessibilityValue.trim() ||
              savingKey === 'accessibilityNeed'
            }
          >
            {savingKey === 'accessibilityNeed' ? 'Saving...' : 'Save Accessibility Need'}
          </button>
        </form>
      </section>

      <section className="card">
        <div className="section-header">
          <h2>Privacy &amp; Data Controls</h2>
        </div>

        {privacyLoading ? (
          <p className="muted small">Loading privacy summary...</p>
        ) : privacySummary ? (
          <>
            <div className="metrics-grid">
              <div className="metric-box">
                <span className="metric-label">Preferences</span>
                <strong className="metric-value">{privacySummary.preferencesCount}</strong>
              </div>
              <div className="metric-box">
                <span className="metric-label">Saved Addresses</span>
                <strong className="metric-value">{privacySummary.savedAddressesCount}</strong>
              </div>
              <div className="metric-box">
                <span className="metric-label">History Trips</span>
                <strong className="metric-value">{privacySummary.historyTripsCount}</strong>
              </div>
              <div className="metric-box">
                <span className="metric-label">Active Trip</span>
                <strong className="metric-value">
                  {privacySummary.hasActiveTrip ? 'Yes' : 'No'}
                </strong>
              </div>
            </div>

            <div className="retention-box">
              <div className="field-label">Platform Retention Policy (Default)</div>
              <p className="muted tiny" style={{ margin: '0.15rem 0 0.25rem' }}>
                These retention windows apply system-wide and are not user-specific data.
              </p>
              <ul className="retention-list">
                <li>Opt-in trip history: {privacySummary.retentionDays.historyDefault} days</li>
                <li>Saved addresses: {privacySummary.retentionDays.savedAddressesDefault} days</li>
                <li>Trip drafts: {privacySummary.retentionDays.draftsMinutes} minutes</li>
                <li>Session place refs: {privacySummary.retentionDays.placeRefsHours} hours</li>
              </ul>
            </div>
          </>
        ) : (
          <p className="muted small">Privacy summary unavailable.</p>
        )}

        {purgeNotice && <div className="alert alert-success">{purgeNotice}</div>}
        {purgeError && <div className="alert alert-danger">{purgeError}</div>}

        {!confirmPurgeStep ? (
          <button
            type="button"
            className="btn btn-danger-outline btn-sm"
            onClick={() => {
              setPurgeNotice(null);
              setPurgeError(null);
              setConfirmPurgeStep(true);
            }}
          >
            Delete All My Data
          </button>
        ) : (
          <div className="alert alert-danger">
            <strong>Confirm Permanent Deletion</strong>
            <p className="small" style={{ margin: '0.25rem 0 0.5rem' }}>
              This permanently removes your preferences, saved addresses, active trip, opt-in trip
              history, drafts, and verified place refs. Your login session remains active.
            </p>
            <div className="button-row">
              <button
                type="button"
                className="btn btn-danger btn-xs"
                disabled={purgeBusy}
                onClick={handlePurgeAll}
              >
                {purgeBusy ? 'Deleting...' : 'Yes, Permanently Delete All'}
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-xs"
                disabled={purgeBusy}
                onClick={() => setConfirmPurgeStep(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </section>
    </>
  );
}
