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
      slackMinutes = Math.round((parsed.getTime() - etaDate.getTime()) / 60_000);
      deadlineFeasible = etaDate.getTime() <= parsed.getTime();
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