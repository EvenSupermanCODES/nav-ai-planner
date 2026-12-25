export interface LatLngPoint {
  lat: number;
  lng: number;
}

export type AccessibilityStatus = 'accessible' | 'limited' | 'not_accessible' | 'unknown';

export type EvalOutcome = 'ready' | 'clarifying' | 'resolved' | 'fallback_manual' | 'error';

export interface EvalPlaceSample {
  refId?: string;
  placeId?: string;
  label: string;
  formattedAddress?: string;
  lat?: number;
  lng?: number;
  accessibilityStatus?: AccessibilityStatus;
  selectionRationale?: string;
}

export interface EvalTurnRecord {
  turn: number;
  latencyMs: number;
  httpStatus: number;
  status: string;
  candidateCount?: number;
}

export interface EvalCaseResult {
  caseId: string;
  name: string;
  mode: 'live' | 'fixture' | 'mixed';
  outcome: EvalOutcome;
  promptVersion?: string;
  turns: EvalTurnRecord[];
  candidates: EvalPlaceSample[];
  selectedCandidates?: EvalPlaceSample[];
  finalStops?: EvalPlaceSample[];
  finalDestination?: EvalPlaceSample | null;
  summary?: string;
  errors?: string[];
}

export interface BrandExpectation {
  brand: string;
  forbiddenBrand?: string;
  expectedRationalePattern?: RegExp | string;
  forbiddenRationalePattern?: RegExp | string;
}

export interface EvalCaseExpectation {
  expectedOutcome: EvalOutcome;
  expectedPromptVersion?: string;
  maxLatencyMs?: number;
  origin?: LatLngPoint;
  maxRadiusKm?: number;
  minStops?: number;
  expectedStopCount?: number;
  minCandidates?: number;
  requiredSelectedRefs?: string[];
  requiredPlacePatterns?: Array<RegExp | string>;
  expectedCandidatePattern?: RegExp | string;
  requireAccessibilityPreserved?: boolean;
  expectedBrand?: BrandExpectation;
}

export interface EvalCaseGrade {
  caseId: string;
  name: string;
  mode: 'live' | 'fixture' | 'mixed';
  passed: boolean;
  turnCount: number;
  avgTurnLatencyMs: number;
  maxTurnLatencyMs: number;
  totalLatencyMs: number;
  checks: {
    latencyOk: boolean;
    geoContained: boolean;
    noDroppedStops: boolean;
    noDuplicateRefs: boolean;
    requiredAccessibilityPreserved: boolean;
    outcomeMatched: boolean;
    brandHonored: boolean;
  };
  failures: string[];
}

export interface EvalScorecard {
  allPassed: boolean;
  passedCount: number;
  failedCount: number;
  totalCount: number;
  avgLatencyMs: number;
  maxLatencyMs: number;
  table: string;
}

export const MUN_ORIGIN: Readonly<LatLngPoint> = {
  lat: 47.5738,
  lng: -52.7351,
};

export const DEFAULT_MAX_RADIUS_KM = 40;
export const DEFAULT_MAX_LATENCY_MS = 10_000;

const EARTH_RADIUS_KM = 6_371.0088;

// Case-sensitive Canadian province abbreviations outside NL (avoids false positives on lowercase "on").
const OUT_OF_PROVINCE_CODE_RE = /(?:^|[,\s])(QC|ON|BC|AB|MB|SK|NS|NB|PE)(?=$|[,\s\d])/;

// Case-insensitive out-of-province cities and province names commonly returned under VPN IP skew.
const OUT_OF_PROVINCE_NAME_RE =
  /\b(?:laval|montr[eé]al|toronto|ottawa|qu[eé]bec|ontario|mississauga|brampton|vancouver|calgary|edmonton|winnipeg|halifax)\b/i;

function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRadians(lat1)) * Math.cos(toRadians(lat2)) * Math.sin(dLng / 2) ** 2;
  const clampedA = Math.min(1, Math.max(0, a));
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(clampedA));
}

export function isWithinRadiusKm(
  origin: LatLngPoint,
  candidate: LatLngPoint,
  maxKm: number = DEFAULT_MAX_RADIUS_KM
): boolean {
  if (
    !Number.isFinite(origin.lat) ||
    !Number.isFinite(origin.lng) ||
    !Number.isFinite(candidate.lat) ||
    !Number.isFinite(candidate.lng) ||
    !Number.isFinite(maxKm) ||
    maxKm < 0
  ) {
    return false;
  }
  return haversineKm(origin.lat, origin.lng, candidate.lat, candidate.lng) <= maxKm;
}

export function hasOutOfProvinceAddress(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return OUT_OF_PROVINCE_CODE_RE.test(trimmed) || OUT_OF_PROVINCE_NAME_RE.test(trimmed);
}

function matchesPattern(value: string, pattern: RegExp | string): boolean {
  if (pattern instanceof RegExp) {
    return pattern.test(value);
  }
  return value.toLowerCase().includes(pattern.toLowerCase());
}

function formatPattern(pattern: RegExp | string): string {
  return pattern instanceof RegExp ? pattern.toString() : `"${pattern}"`;
}

function normalizeLabel(label: string): string {
  return label.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function gradeEvalCase(
  result: EvalCaseResult,
  expectation: EvalCaseExpectation
): EvalCaseGrade {
  const maxLatencyBudget = expectation.maxLatencyMs ?? DEFAULT_MAX_LATENCY_MS;
  const origin = expectation.origin ?? MUN_ORIGIN;
  const maxRadiusKm = expectation.maxRadiusKm ?? DEFAULT_MAX_RADIUS_KM;
  const requireAccessibilityPreserved = expectation.requireAccessibilityPreserved ?? true;

  const failures: string[] = [];

  // 1. Per-turn latency check
  let latencyOk = true;
  const turns = result.turns ?? [];
  let maxTurnLatencyMs = 0;
  let totalLatencyMs = 0;

  if (turns.length === 0) {
    latencyOk = false;
    failures.push('No turns were recorded for this eval case.');
  } else {
    for (const t of turns) {
      const ms = Number.isFinite(t.latencyMs) ? t.latencyMs : Number.POSITIVE_INFINITY;
      totalLatencyMs += Number.isFinite(ms) ? ms : 0;
      if (ms > maxTurnLatencyMs) {
        maxTurnLatencyMs = Number.isFinite(ms) ? Math.round(ms) : maxTurnLatencyMs;
      }
      if (!Number.isFinite(ms) || ms < 0 || ms > maxLatencyBudget) {
        latencyOk = false;
        failures.push(
          `Turn ${t.turn} latency ${Number.isFinite(ms) ? Math.round(ms) : 'invalid'}ms exceeded ${maxLatencyBudget}ms budget.`
        );
      }
    }
  }
  const avgTurnLatencyMs = turns.length > 0 ? Math.round(totalLatencyMs / turns.length) : 0;

  // 2. Geo-containment check across all candidates and route waypoints
  let geoContained = true;
  const finalStops = result.finalStops ?? [];
  const finalWaypoints: EvalPlaceSample[] = [
    ...finalStops,
    ...(result.finalDestination ? [result.finalDestination] : []),
  ];
  const allPlaces: EvalPlaceSample[] = [
    ...(result.candidates ?? []),
    ...(result.selectedCandidates ?? []),
    ...finalWaypoints,
  ];

  const reportedGeoKeys = new Set<string>();
  for (const place of allPlaces) {
    const dedupeKey = `${place.refId ?? ''}|${place.label}|${place.formattedAddress ?? ''}|${place.lat ?? ''}|${place.lng ?? ''}`;
    if (reportedGeoKeys.has(dedupeKey)) continue;
    reportedGeoKeys.add(dedupeKey);

    if (typeof place.lat === 'number' && typeof place.lng === 'number') {
      if (!isWithinRadiusKm(origin, { lat: place.lat, lng: place.lng }, maxRadiusKm)) {
        geoContained = false;
        const distKm = haversineKm(origin.lat, origin.lng, place.lat, place.lng);
        failures.push(
          `Geo-containment breach: "${place.label}" is ${distKm.toFixed(1)}km from origin (max ${maxRadiusKm}km).`
        );
      }
    }

    const addressText = place.formattedAddress ?? '';
    if (hasOutOfProvinceAddress(addressText) || hasOutOfProvinceAddress(place.label)) {
      geoContained = false;
      failures.push(
        `Out-of-province address leak detected on "${place.label}" (${addressText || 'label match'}).`
      );
    }
  }

  // 3. No dropped stops & confirmed selections check
  let noDroppedStops = true;
  if (expectation.minStops !== undefined && finalStops.length < expectation.minStops) {
    noDroppedStops = false;
    failures.push(
      `Dropped stops: expected at least ${expectation.minStops} stop(s), got ${finalStops.length}.`
    );
  }
  if (
    expectation.expectedStopCount !== undefined &&
    finalStops.length !== expectation.expectedStopCount
  ) {
    noDroppedStops = false;
    failures.push(
      `Stop count mismatch: expected ${expectation.expectedStopCount} stop(s), got ${finalStops.length}.`
    );
  }

  const requiredRefs = new Set<string>(expectation.requiredSelectedRefs ?? []);
  if (result.outcome === 'ready') {
    for (const sel of result.selectedCandidates ?? []) {
      if (sel.refId) {
        requiredRefs.add(sel.refId);
      }
    }
  }

  if (requiredRefs.size > 0) {
    const finalRefSet = new Set(
      finalWaypoints.map((w) => w.refId).filter((id): id is string => Boolean(id))
    );
    for (const refId of requiredRefs) {
      if (!finalRefSet.has(refId)) {
        noDroppedStops = false;
        failures.push(`Dropped confirmed selection ref "${refId}" from final route.`);
      }
    }
  }

  for (const pattern of expectation.requiredPlacePatterns ?? []) {
    const matched = finalWaypoints.some((w) =>
      matchesPattern(`${w.label} ${w.formattedAddress ?? ''}`, pattern)
    );
    if (!matched) {
      noDroppedStops = false;
      failures.push(`Final route is missing a waypoint matching ${formatPattern(pattern)}.`);
    }
  }

  // 4. No duplicate refs / placeIds in final route waypoints
  let noDuplicateRefs = true;
  const seenRefIds = new Set<string>();
  const seenPlaceIds = new Set<string>();
  for (const waypoint of finalWaypoints) {
    if (waypoint.refId) {
      if (seenRefIds.has(waypoint.refId)) {
        noDuplicateRefs = false;
        failures.push(`Duplicate refId "${waypoint.refId}" ("${waypoint.label}") in final route.`);
      }
      seenRefIds.add(waypoint.refId);
    }
    if (waypoint.placeId) {
      if (seenPlaceIds.has(waypoint.placeId)) {
        noDuplicateRefs = false;
        failures.push(
          `Duplicate placeId "${waypoint.placeId}" ("${waypoint.label}") in final route.`
        );
      }
      seenPlaceIds.add(waypoint.placeId);
    }
  }

  // 5. Accessibility preservation (no silent downgrade from accessible -> unknown/other)
  let requiredAccessibilityPreserved = true;
  if (requireAccessibilityPreserved) {
    const accessibleRefIds = new Set<string>();
    const accessiblePlaceIds = new Set<string>();
    const accessibleSelectedLabels = new Set<string>();

    for (const candidate of result.candidates ?? []) {
      if (candidate.accessibilityStatus === 'accessible') {
        if (candidate.refId) accessibleRefIds.add(candidate.refId);
        if (candidate.placeId) accessiblePlaceIds.add(candidate.placeId);
      }
    }
    for (const sel of result.selectedCandidates ?? []) {
      if (sel.accessibilityStatus === 'accessible') {
        if (sel.refId) accessibleRefIds.add(sel.refId);
        if (sel.placeId) accessiblePlaceIds.add(sel.placeId);
        accessibleSelectedLabels.add(normalizeLabel(sel.label));
      }
    }

    for (const waypoint of finalWaypoints) {
      const wasKnownAccessible =
        (waypoint.refId ? accessibleRefIds.has(waypoint.refId) : false) ||
        (waypoint.placeId ? accessiblePlaceIds.has(waypoint.placeId) : false) ||
        accessibleSelectedLabels.has(normalizeLabel(waypoint.label));

      if (wasKnownAccessible && waypoint.accessibilityStatus !== 'accessible') {
        requiredAccessibilityPreserved = false;
        failures.push(
          `Accessibility silently downgraded on "${waypoint.label}" (accessible -> ${waypoint.accessibilityStatus ?? 'missing'}).`
        );
      }
    }
  }

  // 6. Expected outcome, prompt version, candidate minimums, and error absence
  let outcomeMatched = true;
  const runtimeErrors = result.errors ?? [];
  if (runtimeErrors.length > 0) {
    outcomeMatched = false;
    for (const err of runtimeErrors) {
      failures.push(`Runtime error: ${err}`);
    }
  }
  if (result.outcome !== expectation.expectedOutcome) {
    outcomeMatched = false;
    failures.push(
      `Outcome mismatch: expected "${expectation.expectedOutcome}", got "${result.outcome}".`
    );
  }
  if (
    expectation.expectedPromptVersion &&
    result.promptVersion !== expectation.expectedPromptVersion
  ) {
    outcomeMatched = false;
    failures.push(
      `Prompt version mismatch: expected "${expectation.expectedPromptVersion}", got "${result.promptVersion ?? 'none'}".`
    );
  }
  if (
    expectation.minCandidates !== undefined &&
    (result.candidates ?? []).length < expectation.minCandidates
  ) {
    outcomeMatched = false;
    failures.push(
      `Expected at least ${expectation.minCandidates} candidate(s), got ${(result.candidates ?? []).length}.`
    );
  }
  if (expectation.expectedCandidatePattern) {
    const candidateHit = (result.candidates ?? []).some((c) =>
      matchesPattern(`${c.label} ${c.formattedAddress ?? ''}`, expectation.expectedCandidatePattern!)
    );
    if (!candidateHit) {
      outcomeMatched = false;
      failures.push(
        `No candidate matched expected pattern ${formatPattern(expectation.expectedCandidatePattern)}.`
      );
    }
  }

  // 7. Brand honor / explicit override check
  let brandHonored = true;
  if (expectation.expectedBrand) {
    const brandSpec = expectation.expectedBrand;
    const searchPool =
      finalStops.length > 0
        ? finalStops
        : finalWaypoints.length > 0
          ? finalWaypoints
          : (result.candidates ?? []);

    const matchedBrandPlace = searchPool.find((p) => matchesPattern(p.label, brandSpec.brand));
    if (!matchedBrandPlace) {
      brandHonored = false;
      failures.push(`Expected brand "${brandSpec.brand}" was not honored in route stops.`);
    }

    if (brandSpec.forbiddenBrand) {
      const forbiddenHit = finalWaypoints.find((p) =>
        matchesPattern(p.label, brandSpec.forbiddenBrand!)
      );
      if (forbiddenHit) {
        brandHonored = false;
        failures.push(
          `Forbidden brand "${brandSpec.forbiddenBrand}" appeared ("${forbiddenHit.label}") despite explicit override "${brandSpec.brand}".`
        );
      }
    }

    if (matchedBrandPlace) {
      const rationale = matchedBrandPlace.selectionRationale ?? '';
      if (
        brandSpec.expectedRationalePattern &&
        !matchesPattern(rationale, brandSpec.expectedRationalePattern)
      ) {
        brandHonored = false;
        failures.push(
          `Selection rationale "${rationale || '(empty)'}" on "${matchedBrandPlace.label}" did not match ${formatPattern(brandSpec.expectedRationalePattern)}.`
        );
      }
      if (
        brandSpec.forbiddenRationalePattern &&
        matchesPattern(rationale, brandSpec.forbiddenRationalePattern)
      ) {
        brandHonored = false;
        failures.push(
          `Selection rationale "${rationale}" on "${matchedBrandPlace.label}" matched forbidden pattern ${formatPattern(brandSpec.forbiddenRationalePattern)}.`
        );
      }
    }
  }

  const passed =
    latencyOk &&
    geoContained &&
    noDroppedStops &&
    noDuplicateRefs &&
    requiredAccessibilityPreserved &&
    outcomeMatched &&
    brandHonored;

  return {
    caseId: result.caseId,
    name: result.name,
    mode: result.mode,
    passed,
    turnCount: turns.length,
    avgTurnLatencyMs,
    maxTurnLatencyMs,
    totalLatencyMs: Math.round(totalLatencyMs),
    checks: {
      latencyOk,
      geoContained,
      noDroppedStops,
      noDuplicateRefs,
      requiredAccessibilityPreserved,
      outcomeMatched,
      brandHonored,
    },
    failures,
  };
}

function padRight(text: string, width: number): string {
  if (text.length >= width) return text.slice(0, width);
  return text + ' '.repeat(width - text.length);
}

function padLeft(text: string, width: number): string {
  if (text.length >= width) return text.slice(0, width);
  return ' '.repeat(width - text.length) + text;
}

function flagCell(ok: boolean): string {
  return ok ? 'OK' : 'FAIL';
}

export function formatEvalScorecard(grades: EvalCaseGrade[]): EvalScorecard {
  const totalCount = grades.length;
  const passedCount = grades.filter((g) => g.passed).length;
  const failedCount = totalCount - passedCount;
  const allPassed = totalCount > 0 && failedCount === 0;

  let totalTurns = 0;
  let sumLatencyMs = 0;
  let maxLatencyMs = 0;

  for (const g of grades) {
    totalTurns += g.turnCount;
    sumLatencyMs += g.totalLatencyMs;
    if (g.maxTurnLatencyMs > maxLatencyMs) {
      maxLatencyMs = g.maxTurnLatencyMs;
    }
  }

  const avgLatencyMs = totalTurns > 0 ? Math.round(sumLatencyMs / totalTurns) : 0;

  const header = [
    padRight('CASE', 8),
    padRight('NAME', 34),
    padRight('STATUS', 6),
    padLeft('TURNS', 5),
    padLeft('MAX_MS', 7),
    padRight('GEO', 4),
    padRight('STOPS', 5),
    padRight('ACC', 4),
    padRight('BRAND', 5),
  ].join(' | ');

  const divider = '-'.repeat(header.length);
  const rows = grades.map((g) => {
    const stopsOk = g.checks.noDroppedStops && g.checks.noDuplicateRefs;
    const brandOutcomeOk = g.checks.outcomeMatched && g.checks.brandHonored;
    return [
      padRight(g.caseId, 8),
      padRight(g.name, 34),
      padRight(g.passed ? 'PASS' : 'FAIL', 6),
      padLeft(String(g.turnCount), 5),
      padLeft(`${g.maxTurnLatencyMs}ms`, 7),
      padRight(flagCell(g.checks.geoContained), 4),
      padRight(flagCell(stopsOk), 5),
      padRight(flagCell(g.checks.requiredAccessibilityPreserved), 4),
      padRight(flagCell(brandOutcomeOk), 5),
    ].join(' | ');
  });

  const lines: string[] = [
    divider,
    header,
    divider,
    ...rows,
    divider,
    `SUMMARY: ${passedCount}/${totalCount} passed | avgTurnLatency=${avgLatencyMs}ms | maxTurnLatency=${maxLatencyMs}ms | result=${allPassed ? 'PASS' : 'FAIL'}`,
  ];

  const failedGrades = grades.filter((g) => !g.passed);
  if (failedGrades.length > 0) {
    lines.push('');
    lines.push('FAILURES:');
    for (const fg of failedGrades) {
      for (const reason of fg.failures) {
        lines.push(`  - [${fg.caseId}] ${reason}`);
      }
    }
  }

  return {
    allPassed,
    passedCount,
    failedCount,
    totalCount,
    avgLatencyMs,
    maxLatencyMs,
    table: lines.join('\n'),
  };
}
