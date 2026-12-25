import { describe, expect, it } from 'vitest';
import {
  DEFAULT_MAX_LATENCY_MS,
  DEFAULT_MAX_RADIUS_KM,
  MUN_ORIGIN,
  formatEvalScorecard,
  gradeEvalCase,
  hasOutOfProvinceAddress,
  haversineKm,
  isWithinRadiusKm,
  type EvalCaseExpectation,
  type EvalCaseResult,
} from '../scripts/evalGrader.js';

function makePassingReadyResult(overrides: Partial<EvalCaseResult> = {}): EvalCaseResult {
  return {
    caseId: 'EVAL-01',
    name: 'Standard 2-stop plan',
    mode: 'fixture',
    outcome: 'ready',
    promptVersion: 'nav-orchestrator-v3',
    turns: [{ turn: 1, latencyMs: 1250, httpStatus: 200, status: 'ready', candidateCount: 2 }],
    candidates: [
      {
        refId: 'p_avalon',
        placeId: 'fix_avalon_mall',
        label: 'Avalon Mall',
        formattedAddress: "48 Kenmount Rd, St. John's, NL A1B 1W3, Canada",
        lat: 47.5615,
        lng: -52.7539,
        accessibilityStatus: 'accessible',
      },
      {
        refId: 'p_tims',
        placeId: 'fix_tim_hortons',
        label: 'Tim Hortons (Kenmount Rd)',
        formattedAddress: "54 Kenmount Rd, St. John's, NL A1B 1W3, Canada",
        lat: 47.562,
        lng: -52.755,
        accessibilityStatus: 'accessible',
      },
    ],
    selectedCandidates: [],
    finalStops: [
      {
        refId: 'p_tims',
        placeId: 'fix_tim_hortons',
        label: 'Tim Hortons (Kenmount Rd)',
        formattedAddress: "54 Kenmount Rd, St. John's, NL A1B 1W3, Canada",
        lat: 47.562,
        lng: -52.755,
        accessibilityStatus: 'accessible',
        selectionRationale: 'Nearest verified match',
      },
    ],
    finalDestination: {
      refId: 'p_avalon',
      placeId: 'fix_avalon_mall',
      label: 'Avalon Mall',
      formattedAddress: "48 Kenmount Rd, St. John's, NL A1B 1W3, Canada",
      lat: 47.5615,
      lng: -52.7539,
      accessibilityStatus: 'accessible',
    },
    errors: [],
    ...overrides,
  };
}

describe('evalGrader — geospatial helpers', () => {
  it('computes accurate Haversine distances and enforces default 40km MUN radius', () => {
    expect(haversineKm(MUN_ORIGIN.lat, MUN_ORIGIN.lng, MUN_ORIGIN.lat, MUN_ORIGIN.lng)).toBeCloseTo(
      0,
      5
    );

    const avalonMall = { lat: 47.5615, lng: -52.7539 };
    const distToMall = haversineKm(MUN_ORIGIN.lat, MUN_ORIGIN.lng, avalonMall.lat, avalonMall.lng);
    expect(distToMall).toBeGreaterThan(1.5);
    expect(distToMall).toBeLessThan(3.0);
    expect(isWithinRadiusKm(MUN_ORIGIN, avalonMall)).toBe(true);

    // Laval / Montreal VPN leak (>1,500 km away)
    const lavalQc = { lat: 45.5699, lng: -73.7519 };
    expect(haversineKm(MUN_ORIGIN.lat, MUN_ORIGIN.lng, lavalQc.lat, lavalQc.lng)).toBeGreaterThan(
      1500
    );
    expect(isWithinRadiusKm(MUN_ORIGIN, lavalQc, DEFAULT_MAX_RADIUS_KM)).toBe(false);

    // Non-finite or negative radius returns false
    expect(isWithinRadiusKm(MUN_ORIGIN, { lat: Number.NaN, lng: -52.7 })).toBe(false);
    expect(isWithinRadiusKm(MUN_ORIGIN, avalonMall, -5)).toBe(false);
  });

  it('detects out-of-province addresses while allowing St. John’s NL addresses', () => {
    expect(hasOutOfProvinceAddress("48 Kenmount Rd, St. John's, NL A1B 1W3, Canada")).toBe(false);
    expect(hasOutOfProvinceAddress("Avalon Mall on Kenmount Rd, St. John's, NL")).toBe(false);

    expect(hasOutOfProvinceAddress('3035 Boul le Carrefour, Laval, QC H7T 1C8, Canada')).toBe(true);
    expect(hasOutOfProvinceAddress('1000 Rue Sainte-Catherine, Montreal, QC, Canada')).toBe(true);
    expect(hasOutOfProvinceAddress('220 Yonge St, Toronto, ON M5B 2H1, Canada')).toBe(true);
    expect(hasOutOfProvinceAddress('50 Rideau St, Ottawa, ON K1N 9J7, Canada')).toBe(true);
  });
});

describe('evalGrader — gradeEvalCase pass/fail paths', () => {
  it('passes when latency, geo-containment, stops, accessibility, and outcome all succeed', () => {
    const result = makePassingReadyResult();
    const expectation: EvalCaseExpectation = {
      expectedOutcome: 'ready',
      expectedPromptVersion: 'nav-orchestrator-v3',
      maxLatencyMs: DEFAULT_MAX_LATENCY_MS,
      minStops: 1,
      requiredPlacePatterns: [/avalon mall/i],
    };

    const grade = gradeEvalCase(result, expectation);
    expect(grade.passed).toBe(true);
    expect(grade.failures).toHaveLength(0);
    expect(grade.checks).toEqual({
      latencyOk: true,
      geoContained: true,
      noDroppedStops: true,
      noDuplicateRefs: true,
      requiredAccessibilityPreserved: true,
      outcomeMatched: true,
      brandHonored: true,
    });
    expect(grade.maxTurnLatencyMs).toBe(1250);
  });

  it('fails on per-turn latency breach (> 10000ms) and when no turns are recorded', () => {
    const slowResult = makePassingReadyResult({
      turns: [
        { turn: 1, latencyMs: 4200, httpStatus: 200, status: 'clarifying', candidateCount: 2 },
        { turn: 2, latencyMs: 11_450, httpStatus: 200, status: 'ready', candidateCount: 0 },
      ],
    });
    const grade = gradeEvalCase(slowResult, { expectedOutcome: 'ready', maxLatencyMs: 10_000 });
    expect(grade.passed).toBe(false);
    expect(grade.checks.latencyOk).toBe(false);
    expect(grade.maxTurnLatencyMs).toBe(11_450);
    expect(grade.failures.some((f) => /Turn 2 latency 11450ms exceeded 10000ms/i.test(f))).toBe(
      true
    );

    const emptyTurnsGrade = gradeEvalCase(makePassingReadyResult({ turns: [] }), {
      expectedOutcome: 'ready',
    });
    expect(emptyTurnsGrade.passed).toBe(false);
    expect(emptyTurnsGrade.checks.latencyOk).toBe(false);
  });

  it('fails on out-of-province geo leaks via coordinates or address text', () => {
    const vpnLeakResult = makePassingReadyResult({
      caseId: 'EVAL-03',
      outcome: 'clarifying',
      candidates: [
        {
          refId: 'p_avalon',
          label: 'Avalon Mall',
          formattedAddress: "48 Kenmount Rd, St. John's, NL A1B 1W3, Canada",
          lat: 47.5615,
          lng: -52.7539,
          accessibilityStatus: 'accessible',
        },
        {
          refId: 'p_carrefour',
          label: 'CF Carrefour Laval',
          formattedAddress: '3035 Boul le Carrefour, Laval, QC H7T 1C8, Canada',
          lat: 45.5699,
          lng: -73.7519,
          accessibilityStatus: 'accessible',
        },
      ],
      finalStops: [],
      finalDestination: null,
    });

    const grade = gradeEvalCase(vpnLeakResult, {
      expectedOutcome: 'clarifying',
      minCandidates: 2,
    });
    expect(grade.passed).toBe(false);
    expect(grade.checks.geoContained).toBe(false);
    expect(grade.failures.some((f) => /Geo-containment breach/i.test(f))).toBe(true);
    expect(grade.failures.some((f) => /Out-of-province address leak/i.test(f))).toBe(true);

    // Address-only leak (no lat/lng) must also fail
    const addrOnlyLeak = makePassingReadyResult({
      outcome: 'clarifying',
      candidates: [
        {
          refId: 'p_eaton',
          label: 'CF Toronto Eaton Centre',
          formattedAddress: '220 Yonge St, Toronto, ON M5B 2H1, Canada',
        },
      ],
      finalStops: [],
      finalDestination: null,
    });
    const addrOnlyGrade = gradeEvalCase(addrOnlyLeak, { expectedOutcome: 'clarifying' });
    expect(addrOnlyGrade.passed).toBe(false);
    expect(addrOnlyGrade.checks.geoContained).toBe(false);
  });

  it('fails on dropped confirmed stops and duplicate refs/placeIds', () => {
    const droppedResult = makePassingReadyResult({
      caseId: 'EVAL-02',
      selectedCandidates: [
        {
          refId: 'p_avalon',
          label: 'Avalon Mall',
          accessibilityStatus: 'accessible',
        },
        {
          refId: 'p_park',
          label: 'Bannerman Park',
          accessibilityStatus: 'accessible',
        },
      ],
      // Final route omitted p_park!
      finalStops: [
        {
          refId: 'p_tims',
          placeId: 'fix_tim_hortons',
          label: 'Tim Hortons (Kenmount Rd)',
          formattedAddress: "54 Kenmount Rd, St. John's, NL",
          lat: 47.562,
          lng: -52.755,
          accessibilityStatus: 'accessible',
        },
      ],
    });
    const droppedGrade = gradeEvalCase(droppedResult, {
      expectedOutcome: 'ready',
      minStops: 2,
    });
    expect(droppedGrade.passed).toBe(false);
    expect(droppedGrade.checks.noDroppedStops).toBe(false);
    expect(droppedGrade.failures.some((f) => /Dropped confirmed selection ref "p_park"/i.test(f))).toBe(
      true
    );

    const dupResult = makePassingReadyResult({
      finalStops: [
        {
          refId: 'p_tims',
          placeId: 'fix_tim_hortons',
          label: 'Tim Hortons (Kenmount Rd)',
          formattedAddress: "54 Kenmount Rd, St. John's, NL",
          lat: 47.562,
          lng: -52.755,
          accessibilityStatus: 'accessible',
        },
        {
          refId: 'p_tims',
          placeId: 'fix_tim_hortons',
          label: 'Tim Hortons (Kenmount Rd)',
          formattedAddress: "54 Kenmount Rd, St. John's, NL",
          lat: 47.562,
          lng: -52.755,
          accessibilityStatus: 'accessible',
        },
      ],
    });
    const dupGrade = gradeEvalCase(dupResult, { expectedOutcome: 'ready', minStops: 2 });
    expect(dupGrade.passed).toBe(false);
    expect(dupGrade.checks.noDuplicateRefs).toBe(false);
    expect(dupGrade.failures.some((f) => /Duplicate refId "p_tims"/i.test(f))).toBe(true);
  });

  it('fails when accessibility is silently downgraded from accessible to unknown', () => {
    // Case A: same refId downgraded
    const downgradedSameRef = makePassingReadyResult({
      selectedCandidates: [
        {
          refId: 'p_avalon',
          label: 'Avalon Mall',
          accessibilityStatus: 'accessible',
        },
      ],
      finalDestination: {
        refId: 'p_avalon',
        placeId: 'fix_avalon_mall',
        label: 'Avalon Mall',
        formattedAddress: "48 Kenmount Rd, St. John's, NL A1B 1W3, Canada",
        lat: 47.5615,
        lng: -52.7539,
        accessibilityStatus: 'unknown',
      },
    });
    const gradeA = gradeEvalCase(downgradedSameRef, { expectedOutcome: 'ready' });
    expect(gradeA.passed).toBe(false);
    expect(gradeA.checks.requiredAccessibilityPreserved).toBe(false);
    expect(gradeA.failures.some((f) => /accessible -> unknown/i.test(f))).toBe(true);

    // Case B: re-geocoded under a new refId with same label, dropping accessibilityStatus
    const downgradedRegeocoded = makePassingReadyResult({
      selectedCandidates: [
        {
          refId: 'p_avalon_v1',
          label: 'Avalon Mall',
          accessibilityStatus: 'accessible',
        },
      ],
      finalDestination: {
        refId: 'p_avalon_regeocoded',
        placeId: 'fix_avalon_mall',
        label: 'Avalon Mall',
        formattedAddress: "48 Kenmount Rd, St. John's, NL A1B 1W3, Canada",
        lat: 47.5615,
        lng: -52.7539,
        accessibilityStatus: 'unknown',
      },
    });
    const gradeB = gradeEvalCase(downgradedRegeocoded, {
      expectedOutcome: 'ready',
      requireAccessibilityPreserved: true,
    });
    expect(gradeB.passed).toBe(false);
    expect(gradeB.checks.requiredAccessibilityPreserved).toBe(false);
  });

  it('grades explicit brand override and rejects saved-preference substitution or wrong rationale', () => {
    const overrideExpectation: EvalCaseExpectation = {
      expectedOutcome: 'ready',
      expectedBrand: {
        brand: 'Starbucks',
        forbiddenBrand: 'Tim Hortons',
        expectedRationalePattern: /matched explicit request|selected by user/i,
        forbiddenRationalePattern: /saved preference/i,
      },
    };

    const passingOverride = makePassingReadyResult({
      caseId: 'EVAL-05',
      finalStops: [
        {
          refId: 'p_sbux',
          placeId: 'fix_starbucks_avalon',
          label: 'Starbucks (Avalon Mall)',
          formattedAddress: "48 Kenmount Rd, St. John's, NL A1B 1W3, Canada",
          lat: 47.5612,
          lng: -52.7533,
          accessibilityStatus: 'accessible',
          selectionRationale: 'Matched explicit request',
        },
      ],
    });
    const passGrade = gradeEvalCase(passingOverride, overrideExpectation);
    expect(passGrade.passed).toBe(true);
    expect(passGrade.checks.brandHonored).toBe(true);

    // Wrong brand (kept saved Tim Hortons instead of Starbucks)
    const wrongBrand = makePassingReadyResult({ caseId: 'EVAL-05' });
    const wrongBrandGrade = gradeEvalCase(wrongBrand, overrideExpectation);
    expect(wrongBrandGrade.passed).toBe(false);
    expect(wrongBrandGrade.checks.brandHonored).toBe(false);
    expect(
      wrongBrandGrade.failures.some((f) => /Expected brand "Starbucks" was not honored/i.test(f))
    ).toBe(true);
    expect(
      wrongBrandGrade.failures.some((f) => /Forbidden brand "Tim Hortons" appeared/i.test(f))
    ).toBe(true);

    // Right brand, but misleading saved-preference rationale
    const badRationale = makePassingReadyResult({
      caseId: 'EVAL-05',
      finalStops: [
        {
          refId: 'p_sbux',
          placeId: 'fix_starbucks_avalon',
          label: 'Starbucks (Avalon Mall)',
          formattedAddress: "48 Kenmount Rd, St. John's, NL A1B 1W3, Canada",
          lat: 47.5612,
          lng: -52.7533,
          accessibilityStatus: 'accessible',
          selectionRationale: 'Matched saved preference (Tim Hortons)',
        },
      ],
    });
    const badRationaleGrade = gradeEvalCase(badRationale, overrideExpectation);
    expect(badRationaleGrade.passed).toBe(false);
    expect(badRationaleGrade.checks.brandHonored).toBe(false);
    expect(
      badRationaleGrade.failures.some((f) => /matched forbidden pattern/i.test(f))
    ).toBe(true);
  });
});

describe('evalGrader — formatEvalScorecard', () => {
  it('formats a clean passing scorecard table and computes aggregate metrics', () => {
    const g1 = gradeEvalCase(
      makePassingReadyResult({
        caseId: 'EVAL-01',
        name: 'Standard 2-stop plan',
        turns: [{ turn: 1, latencyMs: 1000, httpStatus: 200, status: 'ready' }],
      }),
      { expectedOutcome: 'ready', minStops: 1 }
    );
    const g2 = gradeEvalCase(
      makePassingReadyResult({
        caseId: 'EVAL-04',
        name: 'POI lookup',
        outcome: 'resolved',
        turns: [{ turn: 1, latencyMs: 500, httpStatus: 200, status: 'resolved' }],
        finalStops: [],
        finalDestination: null,
      }),
      { expectedOutcome: 'resolved', minCandidates: 1 }
    );

    const scorecard = formatEvalScorecard([g1, g2]);
    expect(scorecard.allPassed).toBe(true);
    expect(scorecard.passedCount).toBe(2);
    expect(scorecard.failedCount).toBe(0);
    expect(scorecard.totalCount).toBe(2);
    expect(scorecard.avgLatencyMs).toBe(750);
    expect(scorecard.maxLatencyMs).toBe(1000);
    expect(scorecard.table).toContain('EVAL-01');
    expect(scorecard.table).toContain('EVAL-04');
    expect(scorecard.table).toContain('SUMMARY: 2/2 passed');
    expect(scorecard.table).toContain('result=PASS');
    expect(scorecard.table).not.toContain('FAILURES:');
  });

  it('includes FAILURES section when any eval case fails', () => {
    const passGrade = gradeEvalCase(makePassingReadyResult({ caseId: 'EVAL-01' }), {
      expectedOutcome: 'ready',
    });
    const failGrade = gradeEvalCase(
      makePassingReadyResult({
        caseId: 'EVAL-03',
        name: 'Geo containment',
        turns: [{ turn: 1, latencyMs: 12_500, httpStatus: 200, status: 'ready' }],
      }),
      { expectedOutcome: 'clarifying', maxLatencyMs: 10_000 }
    );

    const scorecard = formatEvalScorecard([passGrade, failGrade]);
    expect(scorecard.allPassed).toBe(false);
    expect(scorecard.passedCount).toBe(1);
    expect(scorecard.failedCount).toBe(1);
    expect(scorecard.maxLatencyMs).toBe(12_500);
    expect(scorecard.table).toContain('SUMMARY: 1/2 passed');
    expect(scorecard.table).toContain('result=FAIL');
    expect(scorecard.table).toContain('FAILURES:');
    expect(scorecard.table).toContain('[EVAL-03]');
  });
});
