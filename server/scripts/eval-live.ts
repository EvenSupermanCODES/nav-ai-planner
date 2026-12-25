import request from 'supertest';
import { createApp } from '../src/app.js';
import { PROMPT_VERSION } from '../src/ai/types.js';
import { config } from '../src/config.js';
import { pool, query } from '../src/db.js';
import {
  DEFAULT_MAX_LATENCY_MS,
  DEFAULT_MAX_RADIUS_KM,
  MUN_ORIGIN,
  formatEvalScorecard,
  gradeEvalCase,
  type AccessibilityStatus,
  type EvalCaseExpectation,
  type EvalCaseGrade,
  type EvalCaseResult,
  type EvalOutcome,
  type EvalPlaceSample,
  type EvalTurnRecord,
} from './evalGrader.js';

type Agent = ReturnType<typeof request.agent>;

const TIMEZONE = 'America/St_Johns';
const MUN_GPS_PAYLOAD = {
  lat: MUN_ORIGIN.lat,
  lng: MUN_ORIGIN.lng,
  accuracyM: 20,
};

interface ApiCandidate {
  refId: string;
  label: string;
  formattedAddress: string;
  lat?: number;
  lng?: number;
  accessibilityStatus?: AccessibilityStatus;
}

interface ApiPreviewStop {
  refId: string;
  placeId: string;
  label: string;
  formattedAddress: string;
  lat: number;
  lng: number;
  accessibilityStatus: AccessibilityStatus;
  selectionRationale?: string;
}

interface ApiPreview {
  stops: ApiPreviewStop[];
  destination: {
    refId: string;
    placeId: string;
    label: string;
    formattedAddress: string;
    lat: number;
    lng: number;
    accessibilityStatus: AccessibilityStatus;
  };
}

interface ApiPlanBody {
  draft?: string;
  version?: number;
  status?: string;
  question?: string;
  summary?: string;
  promptVersion?: string;
  providerMode?: 'live' | 'fixture' | 'mixed';
  candidateRefs?: ApiCandidate[];
  preview?: ApiPreview;
  error?: string;
  message?: string;
  code?: string;
}

interface HydratedRefRow {
  ref_id: string;
  place_id: string | null;
  lat: number;
  lng: number;
}

function normalizeOutcome(status: string | undefined): EvalOutcome {
  if (
    status === 'ready' ||
    status === 'clarifying' ||
    status === 'resolved' ||
    status === 'fallback_manual'
  ) {
    return status;
  }
  return 'error';
}

async function hydrateCandidatesWithGeo(
  userId: string,
  candidates: ApiCandidate[]
): Promise<EvalPlaceSample[]> {
  const refIds = candidates.map((c) => c.refId).filter((id) => typeof id === 'string' && id.length > 0);
  const byRef = new Map<string, HydratedRefRow>();

  if (refIds.length > 0) {
    const res = await query<HydratedRefRow>(
      `SELECT ref_id, place_id, lat, lng
       FROM session_place_refs
       WHERE user_id = $1 AND ref_id = ANY($2::text[])`,
      [userId, refIds]
    );
    for (const row of res.rows) {
      byRef.set(row.ref_id, row);
    }
  }

  return candidates.map((c) => {
    const hydrated = byRef.get(c.refId);
    return {
      refId: c.refId,
      placeId: hydrated?.place_id ?? undefined,
      label: c.label,
      formattedAddress: c.formattedAddress,
      lat: typeof c.lat === 'number' ? c.lat : hydrated?.lat,
      lng: typeof c.lng === 'number' ? c.lng : hydrated?.lng,
      accessibilityStatus: c.accessibilityStatus,
    };
  });
}

function mapPreviewStops(preview: ApiPreview | undefined): EvalPlaceSample[] {
  if (!preview?.stops) return [];
  return preview.stops.map((s) => ({
    refId: s.refId,
    placeId: s.placeId,
    label: s.label,
    formattedAddress: s.formattedAddress,
    lat: s.lat,
    lng: s.lng,
    accessibilityStatus: s.accessibilityStatus,
    selectionRationale: s.selectionRationale,
  }));
}

function mapPreviewDestination(preview: ApiPreview | undefined): EvalPlaceSample | null {
  if (!preview?.destination) return null;
  const d = preview.destination;
  return {
    refId: d.refId,
    placeId: d.placeId,
    label: d.label,
    formattedAddress: d.formattedAddress,
    lat: d.lat,
    lng: d.lng,
    accessibilityStatus: d.accessibilityStatus,
  };
}

function pickClarificationCandidate(
  candidates: EvalPlaceSample[],
  alreadySelectedRefs: Set<string>,
  preferredLabelPattern?: RegExp
): EvalPlaceSample | null {
  const unselected = candidates.filter((c) => !c.refId || !alreadySelectedRefs.has(c.refId));
  const poolList = unselected.length > 0 ? unselected : candidates;
  if (poolList.length === 0) return null;

  if (preferredLabelPattern) {
    const brandMatch = poolList.find((c) => preferredLabelPattern.test(c.label));
    if (brandMatch) return brandMatch;
  }

  // Prefer an accessible candidate when available so accessibility preservation is exercised.
  const accessibleMatch = poolList.find((c) => c.accessibilityStatus === 'accessible');
  return accessibleMatch ?? poolList[0];
}

async function resetUserState(agent: Agent): Promise<void> {
  const res = await agent
    .delete('/api/privacy/data')
    .set('Origin', config.CLIENT_ORIGIN)
    .send({ confirmDelete: true });
  if (res.status !== 200) {
    throw new Error(`Failed to reset test user state (HTTP ${res.status}).`);
  }
}

async function setMunOrigin(agent: Agent): Promise<string> {
  const res = await agent
    .post('/api/places/origin-gps')
    .set('Origin', config.CLIENT_ORIGIN)
    .send(MUN_GPS_PAYLOAD);
  if (res.status !== 201 || typeof res.body?.originRef !== 'string') {
    throw new Error(`Failed to set MUN origin (HTTP ${res.status}).`);
  }
  return res.body.originRef as string;
}

async function runMultiTurnAiCase(params: {
  agent: Agent;
  userId: string;
  originRef: string;
  caseId: string;
  name: string;
  mode: 'live' | 'fixture';
  prompt: string;
  maxTurns: number;
  stopAfterClarify?: boolean;
  preferredLabelPattern?: RegExp;
}): Promise<EvalCaseResult> {
  const turns: EvalTurnRecord[] = [];
  const allCandidates: EvalPlaceSample[] = [];
  const selectedCandidates: EvalPlaceSample[] = [];
  const alreadySelectedRefs = new Set<string>();
  const errors: string[] = [];

  let draftId: string | undefined;
  let currentPrompt = params.prompt;
  let selectedRefId: string | undefined;
  let finalOutcome: EvalOutcome = 'error';
  let promptVersion: string | undefined;
  let finalStops: EvalPlaceSample[] = [];
  let finalDestination: EvalPlaceSample | null = null;
  let summary: string | undefined;

  for (let turn = 1; turn <= params.maxTurns; turn++) {
    const body: Record<string, unknown> = {
      mode: 'ai',
      originRef: params.originRef,
      prompt: currentPrompt,
      timezone: TIMEZONE,
    };
    if (draftId) body.draftId = draftId;
    if (selectedRefId) body.selectedRefId = selectedRefId;

    const startedAt = Date.now();
    const res = await params.agent
      .post('/api/trips/plan')
      .set('Origin', config.CLIENT_ORIGIN)
      .send(body);
    const latencyMs = Date.now() - startedAt;

    const payload = (res.body ?? {}) as ApiPlanBody;
    const turnStatus = typeof payload.status === 'string' ? payload.status : `http_${res.status}`;
    const rawCandidates = Array.isArray(payload.candidateRefs) ? payload.candidateRefs : [];

    turns.push({
      turn,
      latencyMs,
      httpStatus: res.status,
      status: turnStatus,
      candidateCount: rawCandidates.length,
    });

    if (typeof payload.promptVersion === 'string') {
      promptVersion = payload.promptVersion;
    }

    const hydratedCandidates = await hydrateCandidatesWithGeo(params.userId, rawCandidates);
    allCandidates.push(...hydratedCandidates);

    if (res.status !== 200) {
      finalOutcome = normalizeOutcome(payload.status);
      errors.push(
        `Turn ${turn} returned HTTP ${res.status}: ${payload.message ?? payload.error ?? payload.code ?? 'request failed'}`
      );
      break;
    }

    if (payload.status === 'ready') {
      finalOutcome = 'ready';
      finalStops = mapPreviewStops(payload.preview);
      finalDestination = mapPreviewDestination(payload.preview);
      summary = payload.summary;
      break;
    }

    if (payload.status === 'clarifying') {
      finalOutcome = 'clarifying';
      draftId = payload.draft;

      if (params.stopAfterClarify) {
        break;
      }

      if (!draftId) {
        errors.push(`Turn ${turn} returned clarifying without a draft ID.`);
        break;
      }

      const chosen = pickClarificationCandidate(
        hydratedCandidates,
        alreadySelectedRefs,
        params.preferredLabelPattern
      );
      if (!chosen || !chosen.refId) {
        errors.push(
          `Turn ${turn} asked for clarification with no selectable candidates (${payload.question ?? 'no question'}).`
        );
        break;
      }

      alreadySelectedRefs.add(chosen.refId);
      selectedCandidates.push(chosen);
      selectedRefId = chosen.refId;
      currentPrompt = `Selected ${chosen.label}`;
      continue;
    }

    finalOutcome = normalizeOutcome(payload.status);
    errors.push(`Turn ${turn} returned unexpected status "${turnStatus}".`);
    break;
  }

  return {
    caseId: params.caseId,
    name: params.name,
    mode: params.mode,
    outcome: finalOutcome,
    promptVersion,
    turns,
    candidates: allCandidates,
    selectedCandidates,
    finalStops,
    finalDestination,
    summary,
    errors,
  };
}

async function runResolvePlaceCase(params: {
  agent: Agent;
  originRef: string;
  caseId: string;
  name: string;
  mode: 'live' | 'fixture';
  queryText: string;
}): Promise<EvalCaseResult> {
  const startedAt = Date.now();
  const res = await params.agent
    .post('/api/places/resolve')
    .set('Origin', config.CLIENT_ORIGIN)
    .send({
      query: params.queryText,
      kind: 'search',
      maxResults: 5,
      originRef: params.originRef,
    });
  const latencyMs = Date.now() - startedAt;

  const rawCandidates = Array.isArray(res.body?.candidates)
    ? (res.body.candidates as ApiCandidate[])
    : [];
  const candidates: EvalPlaceSample[] = rawCandidates.map((c) => ({
    refId: c.refId,
    label: c.label,
    formattedAddress: c.formattedAddress,
    lat: c.lat,
    lng: c.lng,
    accessibilityStatus: c.accessibilityStatus,
  }));

  const errors: string[] = [];
  if (res.status !== 200) {
    errors.push(`HTTP ${res.status}: ${res.body?.error ?? 'place resolve failed'}`);
  }

  return {
    caseId: params.caseId,
    name: params.name,
    mode: params.mode,
    outcome: res.status === 200 ? 'resolved' : 'error',
    turns: [
      {
        turn: 1,
        latencyMs,
        httpStatus: res.status,
        status: res.status === 200 ? 'resolved' : `http_${res.status}`,
        candidateCount: candidates.length,
      },
    ],
    candidates,
    errors,
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const isFixtureMode = args.includes('--fixture');
  const runMode: 'live' | 'fixture' = isFixtureMode ? 'fixture' : 'live';

  if (!isFixtureMode) {
    const missing: string[] = [];
    if (!config.OPENAI_API_KEY.trim()) missing.push('OPENAI_API_KEY');
    if (!config.GOOGLE_MAPS_SERVER_KEY.trim()) missing.push('GOOGLE_MAPS_SERVER_KEY');
    if (missing.length > 0) {
      console.error(
        `[eval:live] Missing required live API key(s): ${missing.join(', ')}. Use "npm run eval:live -- --fixture" for dry-run mode.`
      );
      process.exit(1);
    }
    if (config.MAPS_MODE !== 'live' || config.LLM_MODE !== 'live') {
      console.error(
        `[eval:live] Expected MAPS_MODE=live and LLM_MODE=live (got maps=${config.MAPS_MODE}, llm=${config.LLM_MODE}). Launch via "npm run eval:live".`
      );
      process.exit(1);
    }
  } else if (config.MAPS_MODE !== 'fixture' || config.LLM_MODE !== 'fixture') {
    console.error(
      `[eval:live] Refusing --fixture dry-run because MAPS_MODE=${config.MAPS_MODE}, LLM_MODE=${config.LLM_MODE}. Launch via "npm run eval:live -- --fixture".`
    );
    process.exit(1);
  }

  console.info(
    `[eval:live] Starting evaluation suite | mode=${runMode}${isFixtureMode ? ' (dry-run, zero paid API calls)' : ''} | promptVersion=${PROMPT_VERSION} | budget=${DEFAULT_MAX_LATENCY_MS}ms/turn | radius=${DEFAULT_MAX_RADIUS_KM}km`
  );

  const app = createApp();
  const agent = request.agent(app);

  try {
    const healthRes = await agent.get('/api/health');
    if (healthRes.status !== 200 || !healthRes.body?.ok) {
      throw new Error(`Server health check failed (HTTP ${healthRes.status}). Verify PostgreSQL is running.`);
    }

    const loginRes = await agent
      .post('/api/auth/demo-login')
      .set('Origin', config.CLIENT_ORIGIN)
      .send({ username: 'alice' });
    if (loginRes.status !== 200 || typeof loginRes.body?.user?.id !== 'string') {
      throw new Error(`Demo login failed (HTTP ${loginRes.status}).`);
    }
    const userId = loginRes.body.user.id as string;

    const grades: EvalCaseGrade[] = [];

    const recordCase = (result: EvalCaseResult, expectation: EvalCaseExpectation): void => {
      const grade = gradeEvalCase(result, expectation);
      grades.push(grade);
      console.info(
        `[eval:live] ${grade.caseId} ${grade.passed ? 'PASS' : 'FAIL'} (${grade.turnCount} turn(s), max=${grade.maxTurnLatencyMs}ms)`
      );
    };

    // EVAL-01: Standard 2-stop live plan ("Avalon Mall with coffee")
    {
      await resetUserState(agent);
      const originRef = await setMunOrigin(agent);
      const result = await runMultiTurnAiCase({
        agent,
        userId,
        originRef,
        caseId: 'EVAL-01',
        name: 'Standard 2-stop plan (Mall+Coffee)',
        mode: runMode,
        prompt: 'Avalon Mall with coffee',
        maxTurns: 4,
      });
      recordCase(result, {
        expectedOutcome: 'ready',
        expectedPromptVersion: PROMPT_VERSION,
        maxLatencyMs: DEFAULT_MAX_LATENCY_MS,
        origin: MUN_ORIGIN,
        maxRadiusKm: DEFAULT_MAX_RADIUS_KM,
        minStops: 1,
        requiredPlacePatterns: [/avalon mall/i],
        requireAccessibilityPreserved: true,
      });
    }

    // EVAL-02: 3-category multi-turn stress
    {
      await resetUserState(agent);
      const originRef = await setMunOrigin(agent);
      const prompt = isFixtureMode
        ? 'take me to the mall with coffee and then to Memorial University'
        : 'take me to the mall with coffee and then to the park';
      const result = await runMultiTurnAiCase({
        agent,
        userId,
        originRef,
        caseId: 'EVAL-02',
        name: isFixtureMode ? '3-stop multi-turn (fixture equiv)' : '3-category multi-turn stress',
        mode: runMode,
        prompt,
        maxTurns: 6,
      });
      recordCase(result, {
        expectedOutcome: 'ready',
        expectedPromptVersion: PROMPT_VERSION,
        maxLatencyMs: DEFAULT_MAX_LATENCY_MS,
        origin: MUN_ORIGIN,
        maxRadiusKm: DEFAULT_MAX_RADIUS_KM,
        minStops: 2,
        requireAccessibilityPreserved: true,
      });
    }

    // EVAL-03: Geo-containment under generic local prompt ("take me to the mall")
    {
      await resetUserState(agent);
      const originRef = await setMunOrigin(agent);
      const result = await runMultiTurnAiCase({
        agent,
        userId,
        originRef,
        caseId: 'EVAL-03',
        name: 'Geo-containment ("the mall")',
        mode: runMode,
        prompt: 'take me to the mall',
        maxTurns: 1,
        stopAfterClarify: true,
      });
      recordCase(result, {
        expectedOutcome: 'clarifying',
        expectedPromptVersion: PROMPT_VERSION,
        maxLatencyMs: DEFAULT_MAX_LATENCY_MS,
        origin: MUN_ORIGIN,
        maxRadiusKm: DEFAULT_MAX_RADIUS_KM,
        minCandidates: 2,
      });
    }

    // EVAL-04: Manual Origin POI lookup (/api/places/resolve)
    {
      await resetUserState(agent);
      const originRef = await setMunOrigin(agent);
      const queryText = isFixtureMode ? 'Memorial University' : 'queen elizabeth library';
      const expectedPattern = isFixtureMode ? /memorial university/i : /queen elizabeth|library/i;
      const result = await runResolvePlaceCase({
        agent,
        originRef,
        caseId: 'EVAL-04',
        name: isFixtureMode ? 'POI resolve (fixture equiv)' : 'Manual Origin POI (QEII Library)',
        mode: runMode,
        queryText,
      });
      recordCase(result, {
        expectedOutcome: 'resolved',
        maxLatencyMs: DEFAULT_MAX_LATENCY_MS,
        origin: MUN_ORIGIN,
        maxRadiusKm: DEFAULT_MAX_RADIUS_KM,
        minCandidates: 1,
        expectedCandidatePattern: expectedPattern,
      });
    }

    // EVAL-05: Explicit brand override over saved preference
    {
      await resetUserState(agent);
      const prefRes = await agent
        .put('/api/preferences/coffeeChain')
        .set('Origin', config.CLIENT_ORIGIN)
        .send({ value: 'Tim Hortons', consentConfirmed: true });
      if (prefRes.status !== 200) {
        throw new Error(`Failed to save coffeeChain preference (HTTP ${prefRes.status}).`);
      }

      const originRef = await setMunOrigin(agent);
      const result = await runMultiTurnAiCase({
        agent,
        userId,
        originRef,
        caseId: 'EVAL-05',
        name: 'Brand override (Starbucks > Tims)',
        mode: runMode,
        prompt: 'Avalon Mall with Starbucks',
        maxTurns: 4,
        preferredLabelPattern: /starbucks/i,
      });
      recordCase(result, {
        expectedOutcome: 'ready',
        expectedPromptVersion: PROMPT_VERSION,
        maxLatencyMs: DEFAULT_MAX_LATENCY_MS,
        origin: MUN_ORIGIN,
        maxRadiusKm: DEFAULT_MAX_RADIUS_KM,
        minStops: 1,
        requiredPlacePatterns: [/avalon mall/i, /starbucks/i],
        requireAccessibilityPreserved: true,
        expectedBrand: {
          brand: 'Starbucks',
          forbiddenBrand: 'Tim Hortons',
          expectedRationalePattern: /matched explicit request|selected by user/i,
          forbiddenRationalePattern: /saved preference/i,
        },
      });
    }

    // Clean up test user records and log out cleanly
    await resetUserState(agent);
    await agent.post('/api/auth/logout').set('Origin', config.CLIENT_ORIGIN);

    const scorecard = formatEvalScorecard(grades);
    console.log('');
    console.log(scorecard.table);
    console.log('');

    process.exitCode = scorecard.allPassed ? 0 : 1;
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error('[eval:live] Fatal error:', msg);
  process.exit(1);
});
