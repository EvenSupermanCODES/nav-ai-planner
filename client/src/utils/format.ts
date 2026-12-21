import type {
  AccessibilityStatus,
  PreferenceKey,
  ProviderModeSummary,
} from '../api';

export function formatDistanceKm(meters: number): string {
  return `${(meters / 1000).toFixed(1)} km`;
}

export function formatDuration(seconds: number): string {
  const totalMins = Math.max(0, Math.round(seconds / 60));
  if (totalMins < 60) {
    return `${totalMins} min`;
  }
  const hrs = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  return mins > 0 ? `${hrs} hr ${mins} min` : `${hrs} hr`;
}

export function formatShortDate(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

export function accessibilityMeta(status: AccessibilityStatus): {
  label: string;
  className: string;
} {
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

export function providerBadgeClass(mode: ProviderModeSummary): string {
  if (mode === 'live') return 'badge-live';
  if (mode === 'mixed') return 'badge-mixed';
  return 'badge-fixture';
}

export function preferenceDisplayLabel(key: PreferenceKey): string {
  switch (key) {
    case 'coffeeChain':
      return 'Coffee Chain';
    case 'avoidTolls':
      return 'Avoid Tolls';
    case 'accessibilityNeed':
      return 'Accessibility';
  }
}

export function formatPreferenceValue(key: PreferenceKey, value: string): string {
  if (key === 'avoidTolls') {
    return value === 'true' ? 'Yes' : 'No';
  }
  return value;
}
