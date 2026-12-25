import type {
  AccessibilityStatus,
  PreferenceKey,
  ProviderModeSummary,
} from '../api';

export function formatDistanceKm(meters: number): string {
  const safeMeters = Number.isFinite(meters) ? Math.max(0, meters) : 0;
  return `${(Math.round(safeMeters / 100) / 10).toFixed(1)} km`;
}

export interface ReconciledDistancesKm {
  totalKm: string;
  totalTenths: number;
  legKms: string[];
  legTenths: number[];
}

export function reconcileLegDistancesKm(
  totalDistanceM: number,
  legDistancesM: number[]
): ReconciledDistancesKm {
  const safeTotalM = Number.isFinite(totalDistanceM) ? Math.max(0, totalDistanceM) : 0;
  const totalTenths = Math.round(safeTotalM / 100);
  const totalKm = `${(totalTenths / 10).toFixed(1)} km`;

  if (legDistancesM.length === 0) {
    return { totalKm, totalTenths, legKms: [], legTenths: [] };
  }

  const exactTenths = legDistancesM.map((m) =>
    Number.isFinite(m) ? Math.max(0, m) / 100 : 0
  );
  const legTenths = exactTenths.map((t) => Math.floor(t));
  const diff = totalTenths - legTenths.reduce((sum, t) => sum + t, 0);

  if (diff > 0) {
    const order = exactTenths
      .map((t, index) => ({ index, remainder: t - Math.floor(t) }))
      .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
    for (let i = 0; i < diff; i++) {
      const target = order[i % order.length];
      legTenths[target.index] += 1;
    }
  } else if (diff < 0) {
    const order = exactTenths
      .map((t, index) => ({ index, remainder: t - Math.floor(t) }))
      .sort((a, b) => a.remainder - b.remainder || a.index - b.index);
    let remaining = -diff;
    let guard = 0;
    while (remaining > 0 && guard < legTenths.length * 10) {
      let decremented = false;
      for (const item of order) {
        if (remaining === 0) break;
        if (legTenths[item.index] > 0) {
          legTenths[item.index] -= 1;
          remaining -= 1;
          decremented = true;
        }
      }
      if (!decremented) break;
      guard += 1;
    }
  }

  return {
    totalKm,
    totalTenths,
    legKms: legTenths.map((t) => `${(t / 10).toFixed(1)} km`),
    legTenths,
  };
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
