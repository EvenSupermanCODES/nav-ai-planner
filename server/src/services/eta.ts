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

export interface ReconciledDistancesKm {
  totalKm: string;
  totalTenths: number;
  legKms: string[];
  legTenths: number[];
}

export function formatDistanceKm(meters: number): string {
  const safeMeters = Number.isFinite(meters) ? Math.max(0, meters) : 0;
  return `${(Math.round(safeMeters / 100) / 10).toFixed(1)} km`;
}

/**
 * Reconciles displayed per-leg km (0.1 km precision) so their sum always equals
 * the displayed total km using Largest Remainder (Hamilton) apportionment.
 */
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
  let diff = totalTenths - legTenths.reduce((sum, t) => sum + t, 0);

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

export function normalizeTimezone(tz?: string): string {
  const candidate = tz?.trim() || 'America/St_Johns';
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: candidate }).format(new Date());
    return candidate;
  } catch {
    return 'America/St_Johns';
  }
}

export function formatInTimezone(date: Date, timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
    timeZoneName: 'short',
  }).format(date);
}

export function computeEtaSummary(input: {
  driveDurationS: number;
  remainingVisitMinutes: number[];
  deadlineUtc?: string | null;
  timezone?: string;
  now?: Date;
}): EtaSummary {
  const now = input.now ?? new Date();
  const timezone = normalizeTimezone(input.timezone);
  const visitDurationS = input.remainingVisitMinutes.reduce((sum, m) => sum + Math.max(0, m) * 60, 0);
  const totalDurationS = Math.max(0, Math.round(input.driveDurationS)) + visitDurationS;
  const etaDate = new Date(now.getTime() + totalDurationS * 1000);

  let deadlineUtc: string | null = null;
  let deadlineFeasible: boolean | null = null;
  let slackMinutes: number | null = null;

  if (input.deadlineUtc) {
    const parsed = new Date(input.deadlineUtc);
    if (!Number.isNaN(parsed.getTime())) {
      deadlineUtc = parsed.toISOString();
      const diffMs = parsed.getTime() - etaDate.getTime();
      deadlineFeasible = diffMs >= 0;
      slackMinutes = deadlineFeasible
        ? Math.round(diffMs / 60_000)
        : Math.min(-1, Math.floor(diffMs / 60_000));
    }
  }

  return {
    driveDurationS: Math.max(0, Math.round(input.driveDurationS)),
    visitDurationS,
    totalDurationS,
    etaUtc: etaDate.toISOString(),
    etaLocal: formatInTimezone(etaDate, timezone),
    timezone,
    deadlineUtc,
    deadlineFeasible,
    slackMinutes,
  };
}