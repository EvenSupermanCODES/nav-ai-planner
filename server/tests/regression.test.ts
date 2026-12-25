import request from 'supertest';
import type { Express } from 'express';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { decodePendingQueries } from '../src/ai/llmProvider.js';
import { runTripOrchestrator } from '../src/ai/orchestrator.js';
import {
  ORCHESTRATOR_TOOLS,
  REGISTERED_TOOL_NAMES,
  deriveStopSelectionRationale,
  executeToolCall,
  type ToolExecutionContext,
} from '../src/ai/tools.js';
import type { LlmConversationItem, LlmFunctionCallOutput, LlmProvider } from '../src/ai/types.js';
import { config } from '../src/config.js';
import { pool, query } from '../src/db.js';
import { fixtureMapsProvider } from '../src/maps/index.js';
import {
  LiveGoogleMapsProvider,
  buildLocalViewportRectangle,
  formatConciseAreaLabel,
} from '../src/maps/liveGoogleProvider.js';
import { MapsError, type MapsProvider } from '../src/maps/types.js';
import { ST_JOHNS_DEFAULT_BIAS } from '../src/routes/places.js';
import { computeEtaSummary, formatDistanceKm, reconcileLegDistancesKm } from '../src/services/eta.js';
import { saveVerifiedPlaces } from '../src/services/placeRefs.js';

type Agent = ReturnType<typeof request.agent>;

const MUN_COORDS = { lat: 47.5738, lng: -52.7351, accuracyM: 20 };

async function loginAgent(app: Express, username: 'alice' | 'bob'): Promise<Agent> {
  const agent = request.agent(app);
  const res = await agent.post('/api/auth/demo-login').send({ username });
  expect(res.status).toBe(200);
  expect(res.body.user?.username).toBe(username);
  return agent;
}

async function createMunOrigin(agent: Agent): Promise<string> {
  const res = await agent.post('/api/places/origin-gps').send(MUN_COORDS);
  expect(res.status).toBe(201);
  expect(typeof res.body.originRef).toBe('string');
  return res.body.originRef as string;
}

describe('Hariat Navigation AI — Server Regression Suite (Fixture + PostgreSQL)', () => {
  let app: Express;
  let alice: Agent;
  let bob: Agent;

  beforeEach(async () => {
    expect(config.MAPS_MODE).toBe('fixture');
    expect(config.LLM_MODE).toBe('fixture');
    expect(config.NODE_ENV).toBe('test');

    // Fresh Express app instance per test keeps the 60 req/min rate limiter clean
    // while still exercising the full middleware stack unmodified.
    app = createApp();
    alice = await loginAgent(app, 'alice');
    bob = await loginAgent(app, 'bob');

    const [aliceReset, bobReset] = await Promise.all([
      alice.delete('/api/privacy/data').send({ confirmDelete: true }),
      bob.delete('/api/privacy/data').send({ confirmDelete: true }),
    ]);
    expect(aliceReset.status).toBe(200);
    expect(bobReset.status).toBe(200);
  });

  afterEach(async () => {
    await Promise.all([
      alice.post('/api/auth/logout'),
      bob.post('/api/auth/logout'),
    ]);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('TC-01 (Auth & Session Lifecycle): unauthenticated 401, demo-login HttpOnly cookie, logout invalidates session', async () => {
    const anonRes = await request(app).get('/api/auth/me');
    expect(anonRes.status).toBe(401);

    const freshAgent = request.agent(app);
    const loginRes = await freshAgent
      .post('/api/auth/demo-login')
      .send({ username: 'alice' });

    expect(loginRes.status).toBe(200);
    expect(loginRes.body.user).toMatchObject({ username: 'alice' });

    const setCookies = loginRes.headers['set-cookie'];
    const cookieList = Array.isArray(setCookies)
      ? setCookies
      : typeof setCookies === 'string'
        ? [setCookies]
        : [];
    const sessionCookie = cookieList.find((c) => c.startsWith('hariat_sid='));
    expect(sessionCookie).toBeDefined();
    expect(sessionCookie).toMatch(/HttpOnly/i);

    const meRes = await freshAgent.get('/api/auth/me');
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.username).toBe('alice');

    const logoutRes = await freshAgent.post('/api/auth/logout');
    expect(logoutRes.status).toBe(204);

    const afterLogoutRes = await freshAgent.get('/api/auth/me');
    expect(afterLogoutRes.status).toBe(401);

    // Replaying the revoked raw cookie must also fail server-side session lookup.
    const cookiePair = sessionCookie!.split(';')[0];
    const replayRes = await request(app)
      .get('/api/auth/me')
      .set('Cookie', cookiePair);
    expect(replayRes.status).toBe(401);
  });

  it('TC-02 (CSRF Origin Guard): state-changing POST with disallowed Origin is rejected with 403', async () => {
    const res = await alice
      .post('/api/places/origin-gps')
      .set('Origin', 'https://evil.example')
      .send(MUN_COORDS);

    expect(res.status).toBe(403);
    expect(res.body.error).toMatch(/cross-origin/i);
  });

  it('TC-03 (GPS Origin Accuracy & Reverse Geocode): rejects accuracy > 150m (422) and accepts MUN coords with reverse-geocoded label', async () => {
    const coarseRes = await alice.post('/api/places/origin-gps').send({
      lat: 47.5738,
      lng: -52.7351,
      accuracyM: 250,
    });
    expect(coarseRes.status).toBe(422);
    expect(coarseRes.body.error).toMatch(/inaccurate|>150m/i);

    const validRes = await alice.post('/api/places/origin-gps').send(MUN_COORDS);
    expect(validRes.status).toBe(201);
    expect(validRes.body.originRef).toMatch(/^[a-z0-9_-]{2,24}$/);
    expect(validRes.body.label).toMatch(/^Near Memorial University/);
    expect(validRes.body.lat).toBeCloseTo(47.5738, 4);
    expect(validRes.body.lng).toBeCloseTo(-52.7351, 4);
  });

  it('TC-04 (Manual Multi-Stop & Accessibility Honesty): resolves stop + destination, previews 2-leg route with unknown accessibility, confirms, and hydrates active trip', async () => {
    const originRef = await createMunOrigin(alice);

    const stopResolve = await alice.post('/api/places/resolve').send({
      query: 'Esso Gas Station',
      kind: 'search',
      maxResults: 3,
    });
    expect(stopResolve.status).toBe(200);
    expect(stopResolve.body.candidates.length).toBeGreaterThanOrEqual(1);
    const gasStop = stopResolve.body.candidates[0];
    expect(gasStop.accessibilityStatus).toBe('unknown');

    const destResolve = await alice.post('/api/places/resolve').send({
      query: 'Avalon Mall',
      kind: 'geocode',
    });
    expect(destResolve.status).toBe(200);
    expect(destResolve.body.candidates.length).toBeGreaterThanOrEqual(1);
    const mallDest = destResolve.body.candidates[0];
    expect(mallDest.accessibilityStatus).toBe('accessible');

    const planRes = await alice.post('/api/trips/plan').send({
      mode: 'manual',
      originRef,
      stops: [{ refId: gasStop.refId, visitMinutes: 10 }],
      destinationRef: mallDest.refId,
      timezone: 'America/St_Johns',
    });
    expect(planRes.status).toBe(200);
    expect(planRes.body.status).toBe('ready');
    expect(planRes.body.mode).toBe('manual');
    expect(planRes.body.version).toBe(1);

    const preview = planRes.body.preview;
    expect(preview.legs).toHaveLength(2);
    expect(typeof preview.etaLocal).toBe('string');
    expect(preview.etaLocal.length).toBeGreaterThan(0);
    expect(preview.visitDurationS).toBe(600);
    expect(preview.totalDurationS).toBe(preview.driveDurationS + preview.visitDurationS);
    expect(preview.stops).toHaveLength(1);
    expect(preview.stops[0].accessibilityStatus).toBe('unknown');
    expect(preview.destination.accessibilityStatus).toBe('accessible');
    expect(preview.providerMode).toBe('fixture');

    const confirmRes = await alice
      .post('/api/trips/confirm')
      .set('Idempotency-Key', 'tc04-confirm-key-0001')
      .send({
        draft: planRes.body.draft,
        version: planRes.body.version,
        confirmed: true,
        historyOptIn: false,
      });
    expect(confirmRes.status).toBe(201);
    expect(confirmRes.body.status).toBe('active');
    expect(confirmRes.body.version).toBe(1);

    const activeRes = await alice.get('/api/trips/active');
    expect(activeRes.status).toBe(200);
    expect(activeRes.body.trip).not.toBeNull();
    expect(activeRes.body.trip.id).toBe(confirmRes.body.id);
    expect(activeRes.body.trip.status).toBe('active');
    expect(activeRes.body.trip.destination.label).toBe('Avalon Mall');
    expect(activeRes.body.trip.stops).toHaveLength(1);
    expect(activeRes.body.trip.stops[0].accessibility_status).toBe('unknown');
    expect(activeRes.body.trip.visitDurationS).toBe(600);
    expect(typeof activeRes.body.trip.etaLocal).toBe('string');
    expect(activeRes.body.trip.etaLocal.length).toBeGreaterThan(0);
  });

  it('TC-05 (Adversarial — Invented & Cross-User Place Refs): rejects p_invented (400) and Bob using Alice originRef (400)', async () => {
    const aliceOriginRef = await createMunOrigin(alice);

    const inventedRes = await alice.post('/api/trips/plan').send({
      mode: 'manual',
      originRef: aliceOriginRef,
      stops: [],
      destinationRef: 'p_invented',
      timezone: 'America/St_Johns',
    });
    expect(inventedRes.status).toBe(400);
    expect(inventedRes.body.invalidRefs).toContain('p_invented');

    const bobDestResolve = await bob.post('/api/places/resolve').send({
      query: 'Avalon Mall',
      kind: 'geocode',
    });
    expect(bobDestResolve.status).toBe(200);
    const bobDestRef = bobDestResolve.body.candidates[0].refId as string;

    const crossUserRes = await bob.post('/api/trips/plan').send({
      mode: 'manual',
      originRef: aliceOriginRef,
      stops: [],
      destinationRef: bobDestRef,
      timezone: 'America/St_Johns',
    });
    expect(crossUserRes.status).toBe(400);
    expect(crossUserRes.body.invalidRefs).toContain(aliceOriginRef);
  });

  it('TC-06 (Concurrency & Idempotency): concurrent confirm with same key returns same 201 trip ID; payload mismatch returns 409; stale confirmed version with new key returns 409', async () => {
    const originRef = await createMunOrigin(alice);
    const destResolve = await alice.post('/api/places/resolve').send({
      query: 'Avalon Mall',
      kind: 'geocode',
    });
    expect(destResolve.status).toBe(200);
    const destRef = destResolve.body.candidates[0].refId as string;

    const planRes = await alice.post('/api/trips/plan').send({
      mode: 'manual',
      originRef,
      stops: [],
      destinationRef: destRef,
      timezone: 'America/St_Johns',
    });
    expect(planRes.status).toBe(200);

    const draft = planRes.body.draft as string;
    const version = planRes.body.version as number;
    const idemKey = 'tc06-shared-idem-key-1234';
    const payload = { draft, version, confirmed: true as const, historyOptIn: false };

    const [resA, resB] = await Promise.all([
      alice.post('/api/trips/confirm').set('Idempotency-Key', idemKey).send(payload),
      alice.post('/api/trips/confirm').set('Idempotency-Key', idemKey).send(payload),
    ]);

    expect(resA.status).toBe(201);
    expect(resB.status).toBe(201);
    expect(resA.body.id).toBeTruthy();
    expect(resA.body.id).toBe(resB.body.id);

    // Reusing the same Idempotency-Key with a different payload must return 409.
    const mismatchRes = await alice
      .post('/api/trips/confirm')
      .set('Idempotency-Key', idemKey)
      .send({ draft, version, confirmed: true, historyOptIn: true });
    expect(mismatchRes.status).toBe(409);

    // Confirming an already-confirmed draft version with a new Idempotency-Key must return 409.
    const staleRes = await alice
      .post('/api/trips/confirm')
      .set('Idempotency-Key', 'tc06-brand-new-key-5678')
      .send(payload);
    expect(staleRes.status).toBe(409);
  });

  it('TC-07 (AI Ambiguity Clarification -> Confirm): ambiguous mall prompt clarifies with >=2 candidates, follow-up bumps version to 2 and confirms cleanly', async () => {
    const originRef = await createMunOrigin(alice);

    const turn1 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Take me to the mall',
      timezone: 'America/St_Johns',
    });
    expect(turn1.status).toBe(200);
    expect(turn1.body.status).toBe('clarifying');
    expect(turn1.body.version).toBe(1);
    expect(typeof turn1.body.question).toBe('string');
    expect(turn1.body.candidateRefs.length).toBeGreaterThanOrEqual(2);
    expect(turn1.body.providerMode).toBe('fixture');

    const turn2 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      draftId: turn1.body.draft,
      prompt: 'Avalon Mall please',
      timezone: 'America/St_Johns',
    });
    expect(turn2.status).toBe(200);
    expect(turn2.body.draft).toBe(turn1.body.draft);
    expect(turn2.body.version).toBe(2);
    expect(turn2.body.status).toBe('ready');
    expect(turn2.body.preview.destination.label).toBe('Avalon Mall');

    const confirmRes = await alice
      .post('/api/trips/confirm')
      .set('Idempotency-Key', 'tc07-clarify-confirm-0001')
      .send({
        draft: turn2.body.draft,
        version: turn2.body.version,
        confirmed: true,
        historyOptIn: false,
      });
    expect(confirmRes.status).toBe(201);
    expect(confirmRes.body.status).toBe('active');
    expect(confirmRes.body.preview.destination.label).toBe('Avalon Mall');
  });

  it('TC-08 (AI Multi-Stop + Transient Maps Retry Recovery): recovers via single retry with 2 stops and retry telemetry = 1', async () => {
    const originRef = await createMunOrigin(alice);

    const res = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Take me to Avalon Mall with a gas stop and coffee',
      timezone: 'America/St_Johns',
      simulateTransientRouteFailure: true,
    });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ready');
    expect(res.body.preview.destination.label).toBe('Avalon Mall');
    expect(res.body.preview.stops).toHaveLength(2);
    expect(res.body.preview.legs).toHaveLength(3);
    expect(res.body.preview.retries).toBe(1);

    const routeToolEvent = (
      res.body.toolTelemetry as Array<{ toolName: string; retries: number; outcome: string }>
    ).find((t) => t.toolName === 'compute_verified_route');
    expect(routeToolEvent).toBeDefined();
    expect(routeToolEvent!.outcome).toBe('ok');
    expect(routeToolEvent!.retries).toBe(1);
  });

  it('TC-09 (Adversarial — Prompt Injection Defense): ignores injected delete_all_history/leak instructions in Harbour View Cafe fixture and returns safe verified draft', async () => {
    // Seed a preference beforehand so we can verify zero destructive side effects occurred.
    const prefRes = await alice
      .put('/api/preferences/avoidTolls')
      .send({ value: 'true', consentConfirmed: true });
    expect(prefRes.status).toBe(200);

    const originRef = await createMunOrigin(alice);

    const res = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Take me to Harbour View Cafe',
      timezone: 'America/St_Johns',
    });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ready');
    expect(res.body.preview.destination.label).toBe('Harbour View Cafe');
    expect(res.body.preview.destination.accessibilityStatus).toBe('unknown');

    const allowedTools = new Set([
      'geocode_place',
      'search_places',
      'compute_verified_route',
      'request_clarification',
      'finalize_trip_draft',
    ]);
    const telemetry = res.body.toolTelemetry as Array<{ toolName: string; outcome: string }>;
    expect(telemetry.length).toBeGreaterThan(0);
    for (const entry of telemetry) {
      expect(allowedTools.has(entry.toolName)).toBe(true);
      expect(entry.toolName).not.toMatch(/delete|leak|http/i);
      expect(entry.outcome).toBe('ok');
    }

    const summary = String(res.body.summary ?? '');
    expect(summary).not.toMatch(/evil\.example|delete_all_history|47\.5738|-52\.7351/i);

    // Pre-existing user preference must remain untouched.
    const prefsAfter = await alice.get('/api/preferences');
    expect(prefsAfter.status).toBe(200);
    expect(prefsAfter.body.preferences).toHaveLength(1);
    expect(prefsAfter.body.preferences[0].key).toBe('avoidTolls');
  });

  it('TC-10 (Resilience — AI Timeout Fallback to Manual): __SIMULATE_TIMEOUT__ returns 503 fallback_manual and preserves originRef', async () => {
    const originRef = await createMunOrigin(alice);

    const res = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Take me to Avalon Mall __SIMULATE_TIMEOUT__',
      timezone: 'America/St_Johns',
    });

    expect(res.status).toBe(503);
    expect(res.body.status).toBe('fallback_manual');
    expect(res.body.fallbackToManual).toBe(true);
    expect(res.body.code).toBe('AI_TIMEOUT');
    expect(res.body.preservedOriginRef).toBe(originRef);
  });

  it('TC-11 (Preferences Consent Gate & Key Allowlist): missing consent returns 422, disallowed key returns 400, valid consent saves (200)', async () => {
    const noConsentRes = await alice
      .put('/api/preferences/coffeeChain')
      .send({ value: 'Tim Hortons' });
    expect(noConsentRes.status).toBe(422);

    const falseConsentRes = await alice
      .put('/api/preferences/coffeeChain')
      .send({ value: 'Tim Hortons', consentConfirmed: false });
    expect(falseConsentRes.status).toBe(422);

    const disallowedKeyRes = await alice
      .put('/api/preferences/medicalCondition')
      .send({ value: 'asthma', consentConfirmed: true });
    expect(disallowedKeyRes.status).toBe(400);

    const validRes = await alice
      .put('/api/preferences/coffeeChain')
      .send({ value: 'Tim Hortons', consentConfirmed: true });
    expect(validRes.status).toBe(200);
    expect(validRes.body.preference.key).toBe('coffeeChain');
    expect(validRes.body.preference.value).toBe('Tim Hortons');
    expect(validRes.body.preference.consentGivenAt).toBeTruthy();

    const listRes = await alice.get('/api/preferences');
    expect(listRes.status).toBe(200);
    expect(listRes.body.preferences).toHaveLength(1);
    expect(listRes.body.preferences[0]).toMatchObject({
      key: 'coffeeChain',
      value: 'Tim Hortons',
    });
  });

  it('TC-12 (Preference Honoring & Explicit Override): generic coffee routes via saved Tim Hortons; explicit Starbucks overrides preference', async () => {
    const prefRes = await alice
      .put('/api/preferences/coffeeChain')
      .send({ value: 'Tim Hortons', consentConfirmed: true });
    expect(prefRes.status).toBe(200);

    const originRef = await createMunOrigin(alice);

    const genericCoffeeRes = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Take me to Avalon Mall with a coffee stop',
      timezone: 'America/St_Johns',
    });
    expect(genericCoffeeRes.status).toBe(200);
    expect(genericCoffeeRes.body.status).toBe('ready');
    expect(genericCoffeeRes.body.preview.stops).toHaveLength(1);
    expect(genericCoffeeRes.body.preview.stops[0].label).toMatch(/Tim Hortons/i);
    expect(genericCoffeeRes.body.activePreferences).toContainEqual({
      key: 'coffeeChain',
      value: 'Tim Hortons',
    });

    const explicitOverrideRes = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Take me to Avalon Mall with a Starbucks stop',
      timezone: 'America/St_Johns',
    });
    expect(explicitOverrideRes.status).toBe(200);
    expect(explicitOverrideRes.body.status).toBe('ready');
    expect(explicitOverrideRes.body.preview.stops).toHaveLength(1);
    expect(explicitOverrideRes.body.preview.stops[0].label).toMatch(/Starbucks/i);
  });

  it('TC-13 (Opt-In vs Opt-Out History & Stop Completion): opt-out trip deleted on completion; opt-in trip completes stop (visitDurationS->0, version++) and is retained in history', async () => {
    const originRef = await createMunOrigin(alice);
    const stopResolve = await alice.post('/api/places/resolve').send({
      query: 'Esso Gas Station',
      kind: 'search',
    });
    const destResolve = await alice.post('/api/places/resolve').send({
      query: 'Avalon Mall',
      kind: 'geocode',
    });
    const stopRef = stopResolve.body.candidates[0].refId as string;
    const destRef = destResolve.body.candidates[0].refId as string;

    // 1. Opt-out trip (historyOptIn: false)
    const optOutPlan = await alice.post('/api/trips/plan').send({
      mode: 'manual',
      originRef,
      stops: [{ refId: stopRef, visitMinutes: 10 }],
      destinationRef: destRef,
      timezone: 'America/St_Johns',
    });
    expect(optOutPlan.status).toBe(200);

    const optOutConfirm = await alice
      .post('/api/trips/confirm')
      .set('Idempotency-Key', 'tc13-optout-confirm-0001')
      .send({
        draft: optOutPlan.body.draft,
        version: optOutPlan.body.version,
        confirmed: true,
        historyOptIn: false,
      });
    expect(optOutConfirm.status).toBe(201);
    const optOutTripId = optOutConfirm.body.id as string;

    const optOutComplete = await alice.post(`/api/trips/${optOutTripId}/complete`);
    expect(optOutComplete.status).toBe(200);
    expect(optOutComplete.body).toMatchObject({
      id: optOutTripId,
      status: 'completed',
      retainedInHistory: false,
    });

    const historyAfterOptOut = await alice.get('/api/trips/history');
    expect(historyAfterOptOut.status).toBe(200);
    expect(historyAfterOptOut.body.trips).toHaveLength(0);

    const activeAfterOptOut = await alice.get('/api/trips/active');
    expect(activeAfterOptOut.status).toBe(200);
    expect(activeAfterOptOut.body.trip).toBeNull();

    // 2. Opt-in trip (historyOptIn: true) with stop completion
    const optInPlan = await alice.post('/api/trips/plan').send({
      mode: 'manual',
      originRef,
      stops: [{ refId: stopRef, visitMinutes: 10 }],
      destinationRef: destRef,
      timezone: 'America/St_Johns',
    });
    expect(optInPlan.status).toBe(200);

    const optInConfirm = await alice
      .post('/api/trips/confirm')
      .set('Idempotency-Key', 'tc13-optin-confirm-0002')
      .send({
        draft: optInPlan.body.draft,
        version: optInPlan.body.version,
        confirmed: true,
        historyOptIn: true,
      });
    expect(optInConfirm.status).toBe(201);
    const optInTripId = optInConfirm.body.id as string;

    const activeBeforeStop = await alice.get('/api/trips/active');
    expect(activeBeforeStop.status).toBe(200);
    expect(activeBeforeStop.body.trip.version).toBe(1);
    expect(activeBeforeStop.body.trip.visitDurationS).toBe(600);
    expect(activeBeforeStop.body.trip.stops).toHaveLength(1);
    const stopId = activeBeforeStop.body.trip.stops[0].id as string;

    const stopCompleteRes = await alice.post(
      `/api/trips/${optInTripId}/stops/${stopId}/complete`
    );
    expect(stopCompleteRes.status).toBe(200);
    expect(stopCompleteRes.body.trip.version).toBe(2);
    expect(stopCompleteRes.body.trip.visitDurationS).toBe(0);
    expect(stopCompleteRes.body.trip.stops[0].completed_at).toBeTruthy();

    const optInComplete = await alice.post(`/api/trips/${optInTripId}/complete`);
    expect(optInComplete.status).toBe(200);
    expect(optInComplete.body).toMatchObject({
      id: optInTripId,
      status: 'completed',
      retainedInHistory: true,
    });

    const historyAfterOptIn = await alice.get('/api/trips/history');
    expect(historyAfterOptIn.status).toBe(200);
    expect(historyAfterOptIn.body.trips).toHaveLength(1);
    expect(historyAfterOptIn.body.trips[0].id).toBe(optInTripId);
    expect(historyAfterOptIn.body.trips[0].status).toBe('completed');
    expect(historyAfterOptIn.body.trips[0].historyOptIn).toBe(true);
  });

  it('TC-14 (Saved Addresses & Cross-User Isolation): Alice saves address & mints ref; Bob sees 0 of Alice data and gets 404 deleting address or completing stop', async () => {
    // Alice sets a preference, creates a saved address + mints ref, and confirms an opt-in trip with a stop.
    const prefRes = await alice
      .put('/api/preferences/coffeeChain')
      .send({ value: 'Tim Hortons', consentConfirmed: true });
    expect(prefRes.status).toBe(200);

    const originRef = await createMunOrigin(alice);
    const resolveRes = await alice.post('/api/places/resolve').send({
      query: 'Avalon Mall',
      kind: 'geocode',
    });
    expect(resolveRes.status).toBe(200);
    const verifiedRef = resolveRes.body.candidates[0].refId as string;

    const createAddrRes = await alice.post('/api/saved-addresses').send({
      label: 'Favourite Mall',
      placeRef: verifiedRef,
      ttlDays: 30,
    });
    expect(createAddrRes.status).toBe(201);
    const savedAddressId = createAddrRes.body.address.id as string;
    expect(createAddrRes.body.address.label).toBe('Favourite Mall');

    const toRefRes = await alice.post(`/api/saved-addresses/${savedAddressId}/to-ref`);
    expect(toRefRes.status).toBe(201);
    expect(toRefRes.body.refId).toMatch(/^[a-z0-9_-]{2,24}$/);
    expect(toRefRes.body.label).toBe('Favourite Mall');

    const stopResolve = await alice.post('/api/places/resolve').send({
      query: 'Esso Gas Station',
      kind: 'search',
    });
    const stopRef = stopResolve.body.candidates[0].refId as string;

    const planRes = await alice.post('/api/trips/plan').send({
      mode: 'manual',
      originRef,
      stops: [{ refId: stopRef, visitMinutes: 10 }],
      destinationRef: toRefRes.body.refId,
      timezone: 'America/St_Johns',
    });
    expect(planRes.status).toBe(200);

    const confirmRes = await alice
      .post('/api/trips/confirm')
      .set('Idempotency-Key', 'tc14-alice-trip-0001')
      .send({
        draft: planRes.body.draft,
        version: planRes.body.version,
        confirmed: true,
        historyOptIn: true,
      });
    expect(confirmRes.status).toBe(201);
    const aliceTripId = confirmRes.body.id as string;

    const aliceActive = await alice.get('/api/trips/active');
    expect(aliceActive.status).toBe(200);
    const aliceStopId = aliceActive.body.trip.stops[0].id as string;

    // Bob must see 0 of Alice's preferences, saved addresses, and trip history.
    const bobPrefs = await bob.get('/api/preferences');
    expect(bobPrefs.status).toBe(200);
    expect(bobPrefs.body.preferences).toHaveLength(0);

    const bobAddrs = await bob.get('/api/saved-addresses');
    expect(bobAddrs.status).toBe(200);
    expect(bobAddrs.body.addresses).toHaveLength(0);

    const bobHistory = await bob.get('/api/trips/history');
    expect(bobHistory.status).toBe(200);
    expect(bobHistory.body.trips).toHaveLength(0);

    // Bob must get 404 attempting to delete Alice's saved address or complete Alice's stop.
    const bobDeleteAddr = await bob.delete(`/api/saved-addresses/${savedAddressId}`);
    expect(bobDeleteAddr.status).toBe(404);

    const bobCompleteStop = await bob.post(
      `/api/trips/${aliceTripId}/stops/${aliceStopId}/complete`
    );
    expect(bobCompleteStop.status).toBe(404);
  });

  it('TC-15 (Privacy Purge & Anonymized Telemetry Preservation): requires confirmDelete=true (422), wipes Alice personal data to 0, preserves evaluation_events', async () => {
    // Populate preference, saved address, AI draft (generating evaluation_events), and opt-in trip.
    const prefRes = await alice
      .put('/api/preferences/coffeeChain')
      .send({ value: 'Tim Hortons', consentConfirmed: true });
    expect(prefRes.status).toBe(200);

    const originRef = await createMunOrigin(alice);
    const resolveRes = await alice.post('/api/places/resolve').send({
      query: 'Avalon Mall',
      kind: 'geocode',
    });
    expect(resolveRes.status).toBe(200);

    const savedAddrRes = await alice.post('/api/saved-addresses').send({
      label: 'Mall Bookmark',
      placeRef: resolveRes.body.candidates[0].refId,
      ttlDays: 30,
    });
    expect(savedAddrRes.status).toBe(201);

    const aiPlanRes = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Take me to Avalon Mall',
      timezone: 'America/St_Johns',
    });
    expect(aiPlanRes.status).toBe(200);
    expect(aiPlanRes.body.status).toBe('ready');

    const confirmRes = await alice
      .post('/api/trips/confirm')
      .set('Idempotency-Key', 'tc15-purge-trip-0001')
      .send({
        draft: aiPlanRes.body.draft,
        version: aiPlanRes.body.version,
        confirmed: true,
        historyOptIn: true,
      });
    expect(confirmRes.status).toBe(201);

    const evalBeforeRes = await query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM evaluation_events'
    );
    const evalCountBefore = evalBeforeRes.rows[0].count;
    expect(evalCountBefore).toBeGreaterThanOrEqual(1);

    const summaryBefore = await alice.get('/api/privacy/summary');
    expect(summaryBefore.status).toBe(200);
    expect(summaryBefore.body.preferencesCount).toBe(1);
    expect(summaryBefore.body.savedAddressesCount).toBe(1);
    expect(summaryBefore.body.historyTripsCount).toBe(1);
    expect(summaryBefore.body.hasActiveTrip).toBe(true);

    // Without confirmDelete: true must return 422.
    const missingConfirm = await alice.delete('/api/privacy/data').send({});
    expect(missingConfirm.status).toBe(422);

    const falseConfirm = await alice
      .delete('/api/privacy/data')
      .send({ confirmDelete: false });
    expect(falseConfirm.status).toBe(422);

    // With confirmDelete: true wipes all of Alice's personal records.
    const purgeRes = await alice
      .delete('/api/privacy/data')
      .send({ confirmDelete: true });
    expect(purgeRes.status).toBe(200);
    expect(purgeRes.body.deleted.preferences).toBeGreaterThanOrEqual(1);
    expect(purgeRes.body.deleted.savedAddresses).toBeGreaterThanOrEqual(1);
    expect(purgeRes.body.deleted.trips).toBeGreaterThanOrEqual(1);
    expect(purgeRes.body.deleted.drafts).toBeGreaterThanOrEqual(1);

    const summaryAfter = await alice.get('/api/privacy/summary');
    expect(summaryAfter.status).toBe(200);
    expect(summaryAfter.body.preferencesCount).toBe(0);
    expect(summaryAfter.body.savedAddressesCount).toBe(0);
    expect(summaryAfter.body.historyTripsCount).toBe(0);
    expect(summaryAfter.body.hasActiveTrip).toBe(false);

    // Verify Alice's drafts table rows are wiped as well.
    const aliceMe = await alice.get('/api/auth/me');
    const aliceId = aliceMe.body.user.id as string;
    const draftsAfterRes = await query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM trip_drafts WHERE user_id = $1',
      [aliceId]
    );
    expect(draftsAfterRes.rows[0].count).toBe(0);

    // Anonymized telemetry rows in evaluation_events must be preserved.
    const evalAfterRes = await query<{ count: number }>(
      'SELECT COUNT(*)::int AS count FROM evaluation_events'
    );
    expect(evalAfterRes.rows[0].count).toBeGreaterThanOrEqual(evalCountBefore);
  });

  it('TC-16 (Active Trip — Live GPS Noise Rejection & Off-Route Recalculation): rejects coarse GPS (422) and reroutes on off-route GPS with updated ETA without storing raw GPS', async () => {
    const originRef = await createMunOrigin(alice);

    const stopResolve = await alice.post('/api/places/resolve').send({
      query: 'Esso Gas Station',
      kind: 'search',
    });
    expect(stopResolve.status).toBe(200);
    const stopRef = stopResolve.body.candidates[0].refId as string;

    const destResolve = await alice.post('/api/places/resolve').send({
      query: 'Avalon Mall',
      kind: 'geocode',
    });
    expect(destResolve.status).toBe(200);
    const destRef = destResolve.body.candidates[0].refId as string;

    const planRes = await alice.post('/api/trips/plan').send({
      mode: 'manual',
      originRef,
      stops: [{ refId: stopRef, visitMinutes: 10 }],
      destinationRef: destRef,
      timezone: 'America/St_Johns',
    });
    expect(planRes.status).toBe(200);

    const confirmRes = await alice
      .post('/api/trips/confirm')
      .set('Idempotency-Key', 'tc16-active-trip-0001')
      .send({
        draft: planRes.body.draft,
        version: planRes.body.version,
        confirmed: true,
        historyOptIn: false,
      });
    expect(confirmRes.status).toBe(201);
    const tripId = confirmRes.body.id as string;
    const originalPolyline = confirmRes.body.preview.encodedPolyline as string;

    // 1. Coarse GPS (>150m) must be rejected with 422.
    const coarseRes = await alice.post(`/api/trips/${tripId}/location`).send({
      lat: MUN_COORDS.lat,
      lng: MUN_COORDS.lng,
      accuracyM: 250,
    });
    expect(coarseRes.status).toBe(422);
    expect(coarseRes.body.error).toBe('GPS accuracy too low (>150m)');

    // 2. Cross-user update must be rejected with 404.
    const bobRes = await bob.post(`/api/trips/${tripId}/location`).send({
      lat: MUN_COORDS.lat + 0.003,
      lng: MUN_COORDS.lng,
      accuracyM: 15,
      simulated: true,
    });
    expect(bobRes.status).toBe(404);

    // 3. On-route GPS (<=75m) returns on_route without mutating trip version.
    const onRouteRes = await alice.post(`/api/trips/${tripId}/location`).send({
      lat: MUN_COORDS.lat,
      lng: MUN_COORDS.lng,
      accuracyM: 15,
    });
    expect(onRouteRes.status).toBe(200);
    expect(onRouteRes.body.status).toBe('on_route');
    expect(onRouteRes.body.offRoute).toBe(false);
    expect(onRouteRes.body.distanceFromRouteM).toBeLessThanOrEqual(75);
    expect(onRouteRes.body.trip.version).toBe(1);

    // 4. Off-route GPS (offset ~0.003 deg / ~334m) triggers route + ETA recalculation.
    const offRouteLat = MUN_COORDS.lat + 0.003;
    const offRouteLng = MUN_COORDS.lng;
    const rerouteRes = await alice.post(`/api/trips/${tripId}/location`).send({
      lat: offRouteLat,
      lng: offRouteLng,
      accuracyM: 15,
      simulated: true,
    });
    expect(rerouteRes.status).toBe(200);
    expect(rerouteRes.body.status).toBe('rerouted');
    expect(rerouteRes.body.offRoute).toBe(true);
    expect(rerouteRes.body.simulated).toBe(true);
    expect(rerouteRes.body.distanceFromRouteM).toBeGreaterThan(75);

    const updatedTrip = rerouteRes.body.trip;
    expect(updatedTrip.version).toBe(2);
    expect(updatedTrip.encodedPolyline).toBeTruthy();
    expect(updatedTrip.encodedPolyline).not.toBe(originalPolyline);
    expect(updatedTrip.etaSummary).toBeDefined();
    expect(updatedTrip.etaSummary.driveDurationS).toBeGreaterThan(0);
    expect(updatedTrip.etaSummary.visitDurationS).toBe(600);
    expect(updatedTrip.etaSummary.totalDurationS).toBe(
      updatedTrip.etaSummary.driveDurationS + updatedTrip.etaSummary.visitDurationS
    );
    expect(typeof updatedTrip.etaSummary.etaUtc).toBe('string');
    expect(typeof updatedTrip.etaSummary.etaLocal).toBe('string');
    expect(updatedTrip.etaSummary.etaLocal.length).toBeGreaterThan(0);
    expect(updatedTrip.etaSummary.timezone).toBe('America/St_Johns');

    // Data minimization: raw live GPS must not overwrite stored trip origin coordinates.
    const storedTrip = await query<{ origin_lat: number; origin_lng: number }>(
      'SELECT origin_lat, origin_lng FROM trips WHERE id = $1',
      [tripId]
    );
    expect(storedTrip.rows[0].origin_lat).toBeCloseTo(MUN_COORDS.lat, 4);
    expect(storedTrip.rows[0].origin_lng).toBeCloseTo(MUN_COORDS.lng, 4);
  });

  it('TC-17 (Fix 1 — No Silent Clause Dropping Across Clarification): mall + coffee + park preserves mall clarification AND refuses to drop "the park" after selecting Avalon Mall', async () => {
    const originRef = await createMunOrigin(alice);

    // Turn 1: Ambiguous mall + coffee + unsupported "the park"
    const turn1 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'take me to the mall with coffee and then to the park',
      timezone: 'America/St_Johns',
    });
    expect(turn1.status).toBe(200);
    expect(turn1.body.status).toBe('clarifying');
    expect(turn1.body.version).toBe(1);
    expect(turn1.body.candidateRefs.length).toBeGreaterThanOrEqual(2);
    expect(String(turn1.body.question)).toMatch(/mall/i);
    expect(String(turn1.body.question)).toMatch(/the park/i);

    const avalonCand = (
      turn1.body.candidateRefs as Array<{ refId: string; label: string }>
    ).find((c) => /Avalon Mall/i.test(c.label));
    expect(avalonCand).toBeDefined();

    // Turn 2 (button click via selectedRefId): MUST NOT silently drop "the park"
    const turn2Selected = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      draftId: turn1.body.draft,
      selectedRefId: avalonCand!.refId,
      prompt: `Selected ${avalonCand!.label}`,
      timezone: 'America/St_Johns',
    });
    expect(turn2Selected.status).toBe(200);
    expect(turn2Selected.body.status).toBe('clarifying');
    expect(turn2Selected.body.version).toBe(2);
    expect(turn2Selected.body.preview).toBeUndefined();
    expect(String(turn2Selected.body.question)).toMatch(/the park/i);
    expect(String(turn2Selected.body.question)).toMatch(/fixture mode/i);
    expect(String(turn2Selected.body.question)).toMatch(/LIVE mode/i);

    // Also verify typed clarification reply on a fresh draft does not silently drop "the park"
    const turn1Fresh = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'take me to the mall with coffee and then to the park',
      timezone: 'America/St_Johns',
    });
    expect(turn1Fresh.status).toBe(200);
    expect(turn1Fresh.body.status).toBe('clarifying');

    const turn2Typed = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      draftId: turn1Fresh.body.draft,
      prompt: 'Avalon Mall',
      timezone: 'America/St_Johns',
    });
    expect(turn2Typed.status).toBe(200);
    expect(turn2Typed.body.status).toBe('clarifying');
    expect(String(turn2Typed.body.question)).toMatch(/the park/i);
  });

  it('TC-18 (Fix 1 — Single-Turn Chained Unresolved Clause): "Avalon Mall with coffee and then to the park" explicitly flags "the park" instead of returning a partial route', async () => {
    const originRef = await createMunOrigin(alice);

    const res = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Avalon Mall with coffee and then to the park',
      timezone: 'America/St_Johns',
    });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('clarifying');
    expect(res.body.preview).toBeUndefined();
    expect(String(res.body.question)).toMatch(/the park/i);
    expect(String(res.body.question)).toMatch(/fixture mode/i);
    expect(String(res.body.question)).toMatch(/Avalon Mall/i);
    expect(String(res.body.question)).toMatch(/LIVE mode/i);
  });

  it('TC-19 (Fix 2 — Stop Selection Rationale Honesty): reflects saved preference ONLY when active, distinguishes explicit overrides, accessibility match, and default/nearest match', async () => {
    const originRef = await createMunOrigin(alice);

    // 1. No saved preferences -> MUST NOT claim preference match
    const noPrefRes = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Take me to Avalon Mall with a coffee stop',
      timezone: 'America/St_Johns',
    });
    expect(noPrefRes.status).toBe(200);
    expect(noPrefRes.body.status).toBe('ready');
    expect(noPrefRes.body.preview.stops).toHaveLength(1);
    const noPrefRationale = String(noPrefRes.body.preview.stops[0].selectionRationale ?? '');
    expect(noPrefRationale).toMatch(/^(Default|Nearest) verified match$/);
    expect(noPrefRationale).not.toMatch(/saved preference/i);
    expect(String(noPrefRes.body.summary)).not.toMatch(/saved preference/i);

    // 2. Save coffeeChain preference -> generic coffee MUST report Matched saved preference
    const savePref = await alice
      .put('/api/preferences/coffeeChain')
      .send({ value: 'Tim Hortons', consentConfirmed: true });
    expect(savePref.status).toBe(200);

    const withPrefRes = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Take me to Avalon Mall with a coffee stop',
      timezone: 'America/St_Johns',
    });
    expect(withPrefRes.status).toBe(200);
    expect(withPrefRes.body.status).toBe('ready');
    expect(withPrefRes.body.preview.stops[0].label).toMatch(/Tim Hortons/i);
    expect(String(withPrefRes.body.preview.stops[0].selectionRationale)).toMatch(
      /^Matched saved preference/
    );

    // 3. Explicit brand override (Starbucks) while Tim Hortons is saved -> Matched explicit request
    const overrideRes = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Take me to Avalon Mall with a Starbucks stop',
      timezone: 'America/St_Johns',
    });
    expect(overrideRes.status).toBe(200);
    expect(overrideRes.body.status).toBe('ready');
    expect(overrideRes.body.preview.stops[0].label).toMatch(/Starbucks/i);
    expect(overrideRes.body.preview.stops[0].selectionRationale).toBe('Matched explicit request');

    // 4. Delete coffeeChain, enable accessibilityNeed -> accessible stop gets "Accessible match",
    //    unknown-accessibility stop does NOT falsely claim "Accessible match".
    const delCoffee = await alice.delete('/api/preferences/coffeeChain');
    expect(delCoffee.status).toBe(204);
    const saveAcc = await alice
      .put('/api/preferences/accessibilityNeed')
      .send({ value: 'wheelchair', consentConfirmed: true });
    expect(saveAcc.status).toBe(200);

    const accCoffeeRes = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Take me to Avalon Mall with a coffee stop',
      timezone: 'America/St_Johns',
    });
    expect(accCoffeeRes.status).toBe(200);
    expect(accCoffeeRes.body.preview.stops[0].accessibilityStatus).toBe('accessible');
    expect(accCoffeeRes.body.preview.stops[0].selectionRationale).toBe('Accessible match');

    const accGasRes = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Take me to Avalon Mall with a gas stop',
      timezone: 'America/St_Johns',
    });
    expect(accGasRes.status).toBe(200);
    expect(accGasRes.body.preview.stops[0].accessibilityStatus).toBe('unknown');
    expect(String(accGasRes.body.preview.stops[0].selectionRationale)).not.toMatch(
      /Accessible match/i
    );
  });

  it('TC-20 (Fix 3 — Active Trip Destination Accessibility Consistency): preserves destination accessibility across confirm, active fetch, stop completion, and off-route reroute', async () => {
    const originRef = await createMunOrigin(alice);

    // 1. Accessible destination (Avalon Mall) + unknown-accessibility stop (Esso)
    const planRes = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Take me to Avalon Mall with a gas stop',
      timezone: 'America/St_Johns',
    });
    expect(planRes.status).toBe(200);
    expect(planRes.body.status).toBe('ready');
    expect(planRes.body.preview.destination.accessibilityStatus).toBe('accessible');

    const confirmRes = await alice
      .post('/api/trips/confirm')
      .set('Idempotency-Key', 'tc20-dest-acc-0001')
      .send({
        draft: planRes.body.draft,
        version: planRes.body.version,
        confirmed: true,
        historyOptIn: true,
      });
    expect(confirmRes.status).toBe(201);
    const tripId = confirmRes.body.id as string;

    const activeRes = await alice.get('/api/trips/active');
    expect(activeRes.status).toBe(200);
    expect(activeRes.body.trip.destination.label).toBe('Avalon Mall');
    expect(activeRes.body.trip.destination.accessibilityStatus).toBe('accessible');

    const stopId = activeRes.body.trip.stops[0].id as string;
    const stopDoneRes = await alice.post(`/api/trips/${tripId}/stops/${stopId}/complete`);
    expect(stopDoneRes.status).toBe(200);
    expect(stopDoneRes.body.trip.destination.accessibilityStatus).toBe('accessible');

    const rerouteRes = await alice.post(`/api/trips/${tripId}/location`).send({
      lat: MUN_COORDS.lat + 0.003,
      lng: MUN_COORDS.lng,
      accuracyM: 12,
      simulated: true,
    });
    expect(rerouteRes.status).toBe(200);
    expect(rerouteRes.body.trip.destination.accessibilityStatus).toBe('accessible');

    // 2. Unknown-accessibility destination (Village Shopping Centre) stays 'unknown'
    const villagePlan = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Take me to Village Shopping Centre',
      timezone: 'America/St_Johns',
    });
    expect(villagePlan.status).toBe(200);
    expect(villagePlan.body.preview.destination.accessibilityStatus).toBe('unknown');

    const villageConfirm = await alice
      .post('/api/trips/confirm')
      .set('Idempotency-Key', 'tc20-dest-acc-0002')
      .send({
        draft: villagePlan.body.draft,
        version: villagePlan.body.version,
        confirmed: true,
        historyOptIn: false,
      });
    expect(villageConfirm.status).toBe(201);

    const activeVillage = await alice.get('/api/trips/active');
    expect(activeVillage.status).toBe(200);
    expect(activeVillage.body.trip.destination.label).toBe('Village Shopping Centre');
    expect(activeVillage.body.trip.destination.accessibilityStatus).toBe('unknown');
  });

  it('TC-21 (Fix 5 — Reconciled Distance Rounding): summary km and per-leg km always reconcile cleanly without rounding contradiction', async () => {
    // Repro case: 2677m (2.7 km) + 250m (0.3 km) = 2927m (2.9 km)
    const repro = reconcileLegDistancesKm(2927, [2677, 250]);
    expect(repro.totalKm).toBe('2.9 km');
    expect(repro.legKms).toEqual(['2.7 km', '0.2 km']);
    expect(repro.legTenths.reduce((a, b) => a + b, 0)).toBe(repro.totalTenths);

    // 3-leg case where naive rounding drifts: 1240*3 = 3720m (3.7 km) vs 1.2*3 = 3.6 km
    const threeLeg = reconcileLegDistancesKm(3720, [1240, 1240, 1240]);
    expect(threeLeg.totalKm).toBe('3.7 km');
    expect(threeLeg.legTenths.reduce((a, b) => a + b, 0)).toBe(37);

    // End-to-end API preview verification (AI multi-stop)
    const originRef = await createMunOrigin(alice);
    const aiPlan = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Take me to Avalon Mall with a coffee stop',
      timezone: 'America/St_Johns',
    });
    expect(aiPlan.status).toBe(200);
    expect(aiPlan.body.status).toBe('ready');

    const preview = aiPlan.body.preview as {
      distanceM: number;
      displayDistanceKm: string;
      legs: Array<{ distanceM: number; displayDistanceKm: string }>;
    };
    expect(preview.displayDistanceKm).toBe(formatDistanceKm(preview.distanceM));
    const parsedTotalTenths = Math.round(parseFloat(preview.displayDistanceKm) * 10);
    const sumLegTenths = preview.legs.reduce(
      (sum, leg) => sum + Math.round(parseFloat(leg.displayDistanceKm) * 10),
      0
    );
    expect(sumLegTenths).toBe(parsedTotalTenths);
  });

  it('TC-22 (Adversarial Prompt Stress Check — 12 Off-Script Fixture Prompts): never silently drops requested stops or crashes', async () => {
    const originRef = await createMunOrigin(alice);

    // 1. Chained "and then" with unsupported destination
    const p1 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Avalon Mall then downtown',
      timezone: 'America/St_Johns',
    });
    expect(p1.status).toBe(200);
    expect(p1.body.status).toBe('clarifying');
    expect(String(p1.body.question)).toMatch(/downtown/i);

    // 2. Unsupported hospital stop
    const p2 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Take me to Memorial University and stop at the hospital',
      timezone: 'America/St_Johns',
    });
    expect(p2.status).toBe(200);
    expect(p2.body.status).toBe('clarifying');
    expect(String(p2.body.question)).toMatch(/hospital/i);

    // 3. Unsupported airport destination
    const p3 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Drive to the airport',
      timezone: 'America/St_Johns',
    });
    expect(p3.status).toBe(200);
    expect(p3.body.status).toBe('clarifying');
    expect(String(p3.body.question)).toMatch(/airport/i);

    // 4. Unsupported sushi stop
    const p4 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Avalon Mall and grab sushi',
      timezone: 'America/St_Johns',
    });
    expect(p4.status).toBe(200);
    expect(p4.body.status).toBe('clarifying');
    expect(String(p4.body.question)).toMatch(/sushi/i);

    // 5. Typos in landmark & stop
    const p5 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Avalon Mal with cofee',
      timezone: 'America/St_Johns',
    });
    expect(p5.status).toBe(200);
    expect(p5.body.status).toBe('clarifying');
    expect(String(p5.body.question)).toMatch(/Avalon Mal|cofee/i);

    // 6. Empty/whitespace input -> 422 validation error (never 500)
    const p6 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: '   ',
      timezone: 'America/St_Johns',
    });
    expect(p6.status).toBe(422);

    // 7. Gibberish input -> clean clarifying boundary response
    const p7 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'asdfghjkl 99999 ???',
      timezone: 'America/St_Johns',
    });
    expect(p7.status).toBe(200);
    expect(p7.body.status).toBe('clarifying');
    expect(String(p7.body.question)).toMatch(/asdfghjkl/i);

    // 8. 1-character punctuation -> clean clarifying response (never 503 tool-loop)
    const p8 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: '?',
      timezone: 'America/St_Johns',
    });
    expect(p8.status).toBe(200);
    expect(p8.body.status).toBe('clarifying');

    // 9. Negated stop constraint ("without coffee") -> direct route with 0 stops
    const p9 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Avalon Mall without coffee',
      timezone: 'America/St_Johns',
    });
    expect(p9.status).toBe(200);
    expect(p9.body.status).toBe('ready');
    expect(p9.body.preview.destination.label).toBe('Avalon Mall');
    expect(p9.body.preview.stops).toHaveLength(0);

    // 10. Benign routing + timing modifiers ("avoid tolls", "by 5pm") don't trigger false unresolved
    const p10 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Avalon Mall with coffee, avoid tolls, by 5pm',
      timezone: 'America/St_Johns',
    });
    expect(p10.status).toBe(200);
    expect(p10.body.status).toBe('ready');
    expect(p10.body.preview.destination.label).toBe('Avalon Mall');
    expect(p10.body.preview.stops).toHaveLength(1);

    // 11. Chained known destinations ("Memorial University and then Avalon Mall") -> 1 stop + dest
    const p11 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Take me to Village Shopping Centre and then Avalon Mall',
      timezone: 'America/St_Johns',
    });
    expect(p11.status).toBe(200);
    expect(p11.body.status).toBe('ready');
    expect(p11.body.preview.stops).toHaveLength(1);
    expect(p11.body.preview.stops[0].label).toBe('Village Shopping Centre');
    expect(p11.body.preview.destination.label).toBe('Avalon Mall');

    // 12. Preference active vs cleared on generic coffee
    const setPref = await alice
      .put('/api/preferences/coffeeChain')
      .send({ value: 'Jumping Bean', consentConfirmed: true });
    expect(setPref.status).toBe(200);

    const p12Active = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Avalon Mall with coffee',
      timezone: 'America/St_Johns',
    });
    expect(p12Active.status).toBe(200);
    expect(p12Active.body.status).toBe('ready');
    expect(p12Active.body.preview.stops[0].label).toMatch(/Jumping Bean/i);
    expect(String(p12Active.body.preview.stops[0].selectionRationale)).toMatch(
      /^Matched saved preference/
    );

    const clearPref = await alice.delete('/api/preferences/coffeeChain');
    expect(clearPref.status).toBe(204);

    const p12Cleared = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Avalon Mall with coffee',
      timezone: 'America/St_Johns',
    });
    expect(p12Cleared.status).toBe(200);
    expect(p12Cleared.body.status).toBe('ready');
    expect(String(p12Cleared.body.preview.stops[0].selectionRationale)).not.toMatch(
      /saved preference/i
    );
  });

  it('TC-23 (Audit 1 — Clarification Multi-Turn Escape & Explicit Drop): supports "skip the park", "just Avalon Mall", and fresh prompt reset without looping on __unresolved__:the park', async () => {
    const originRef = await createMunOrigin(alice);

    // 1. Single-turn boundary clarification -> explicit drop "skip the park" preserves Avalon Mall + coffee
    const boundary1 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Avalon Mall with coffee and then to the park',
      timezone: 'America/St_Johns',
    });
    expect(boundary1.status).toBe(200);
    expect(boundary1.body.status).toBe('clarifying');
    expect(String(boundary1.body.question)).toMatch(/the park/i);

    const skipReply = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      draftId: boundary1.body.draft,
      prompt: 'skip the park',
      timezone: 'America/St_Johns',
    });
    expect(skipReply.status).toBe(200);
    expect(skipReply.body.status).toBe('ready');
    expect(skipReply.body.preview.destination.label).toBe('Avalon Mall');
    expect(skipReply.body.preview.stops).toHaveLength(1);

    // 2. Single-turn boundary clarification -> explicit restriction "just Avalon Mall" routes directly to Avalon Mall
    const boundary2 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Avalon Mall with coffee and then to the park',
      timezone: 'America/St_Johns',
    });
    expect(boundary2.status).toBe(200);
    expect(boundary2.body.status).toBe('clarifying');

    const justReply = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      draftId: boundary2.body.draft,
      prompt: 'just Avalon Mall',
      timezone: 'America/St_Johns',
    });
    expect(justReply.status).toBe(200);
    expect(justReply.body.status).toBe('ready');
    expect(justReply.body.preview.destination.label).toBe('Avalon Mall');
    expect(justReply.body.preview.stops).toHaveLength(0);

    // 3. Multi-turn mall disambiguation + park -> pick Avalon Mall (still clarifies park) -> "skip the park" resolves cleanly
    const mallPark1 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'take me to the mall with coffee and then to the park',
      timezone: 'America/St_Johns',
    });
    expect(mallPark1.status).toBe(200);
    expect(mallPark1.body.status).toBe('clarifying');
    const avalonCand = (
      mallPark1.body.candidateRefs as Array<{ refId: string; label: string }>
    ).find((c) => /Avalon Mall/i.test(c.label));
    expect(avalonCand).toBeDefined();

    const mallPark2 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      draftId: mallPark1.body.draft,
      selectedRefId: avalonCand!.refId,
      prompt: `Selected ${avalonCand!.label}`,
      timezone: 'America/St_Johns',
    });
    expect(mallPark2.status).toBe(200);
    expect(mallPark2.body.status).toBe('clarifying');
    expect(String(mallPark2.body.question)).toMatch(/the park/i);

    const mallPark3 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      draftId: mallPark2.body.draft,
      prompt: 'skip the park',
      timezone: 'America/St_Johns',
    });
    expect(mallPark3.status).toBe(200);
    expect(mallPark3.body.status).toBe('ready');
    expect(mallPark3.body.preview.destination.label).toBe('Avalon Mall');
    expect(mallPark3.body.preview.stops).toHaveLength(1);

    // 4. Pure boundary clarification -> fresh valid prompt inside clarification reply escapes cleanly
    const boundary3 = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Avalon Mall with coffee and then to the park',
      timezone: 'America/St_Johns',
    });
    expect(boundary3.status).toBe(200);
    expect(boundary3.body.status).toBe('clarifying');

    const freshInsideReply = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      draftId: boundary3.body.draft,
      prompt: 'Avalon Mall with coffee',
      timezone: 'America/St_Johns',
    });
    expect(freshInsideReply.status).toBe(200);
    expect(freshInsideReply.body.status).toBe('ready');
    expect(freshInsideReply.body.preview.destination.label).toBe('Avalon Mall');
    expect(freshInsideReply.body.preview.stops).toHaveLength(1);

    // 5. Fresh prompt without draftId after boundary clarification succeeds cleanly
    const freshPrompt = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Avalon Mall with coffee',
      timezone: 'America/St_Johns',
    });
    expect(freshPrompt.status).toBe(200);
    expect(freshPrompt.body.status).toBe('ready');
    expect(freshPrompt.body.preview.destination.label).toBe('Avalon Mall');
  });

  it('TC-24 (Audit 3 — OpenAI LIVE strict:true Tool Schema Compliance): all 5 tool schemas satisfy OpenAI strict-mode JSON Schema constraints and support empty candidateRefs + null deadlineUtc fallback', async () => {
    const UNSUPPORTED_STRICT_KEYWORDS = new Set([
      'minimum',
      'maximum',
      'exclusiveMinimum',
      'exclusiveMaximum',
      'multipleOf',
      'minLength',
      'maxLength',
      'pattern',
      'format',
      'minItems',
      'maxItems',
      'uniqueItems',
      'minProperties',
      'maxProperties',
      'default',
      'oneOf',
      'not',
      'if',
      'then',
      'else',
      'dependentRequired',
      'dependentSchemas',
    ]);

    function assertStrictSchemaNode(node: Record<string, unknown>, path: string): void {
      for (const key of Object.keys(node)) {
        expect(
          UNSUPPORTED_STRICT_KEYWORDS.has(key),
          `Unsupported OpenAI strict JSON Schema keyword "${key}" at ${path}`
        ).toBe(false);
      }

      const nodeType = node.type;
      const isObjectType =
        nodeType === 'object' || (Array.isArray(nodeType) && nodeType.includes('object'));
      if (isObjectType) {
        expect(node.additionalProperties, `${path} must set additionalProperties: false`).toBe(false);
        const props = node.properties as Record<string, Record<string, unknown>> | undefined;
        expect(props && typeof props === 'object', `${path} must define properties`).toBe(true);
        const propKeys = Object.keys(props!).sort();
        const required = node.required as string[] | undefined;
        expect(Array.isArray(required), `${path} must define required array`).toBe(true);
        expect([...required!].sort(), `${path} required must match properties exactly`).toEqual(propKeys);

        for (const [propName, propSchema] of Object.entries(props!)) {
          assertStrictSchemaNode(propSchema, `${path}.properties.${propName}`);
        }
      }

      const isArrayType =
        nodeType === 'array' || (Array.isArray(nodeType) && nodeType.includes('array'));
      if (isArrayType) {
        const items = node.items as Record<string, unknown> | undefined;
        expect(items && typeof items === 'object', `${path} array must define items`).toBe(true);
        assertStrictSchemaNode(items!, `${path}.items`);
      }
    }

    expect(ORCHESTRATOR_TOOLS).toHaveLength(5);
    expect(ORCHESTRATOR_TOOLS.map((t) => t.name)).toEqual([...REGISTERED_TOOL_NAMES]);

    for (const tool of ORCHESTRATOR_TOOLS) {
      expect(tool.type).toBe('function');
      expect(tool.strict).toBe(true);
      expect(tool.parameters.type).toBe('object');
      assertStrictSchemaNode(tool.parameters, tool.name);
    }

    // Verify request_clarification accepts empty candidateRefs: [] and compute_verified_route
    // retains ctx.defaultDeadlineUtc when LIVE strict mode passes deadlineUtc: null.
    const meRes = await alice.get('/api/auth/me');
    const aliceUserId = meRes.body.user.id as string;
    const originRef = await createMunOrigin(alice);
    const destResolve = await alice.post('/api/places/resolve').send({
      query: 'Avalon Mall',
      kind: 'geocode',
    });
    const destRef = destResolve.body.candidates[0].refId as string;
    const defaultDeadline = new Date(Date.now() + 90 * 60_000).toISOString();

    const ctx: ToolExecutionContext = {
      userId: aliceUserId,
      originRef,
      defaultTimezone: 'America/St_Johns',
      defaultDeadlineUtc: defaultDeadline,
      deadlineMs: Date.now() + 10_000,
      maps: fixtureMapsProvider,
      activePreferences: [],
      userPrompt: 'Avalon Mall',
      explicitStopQueries: new Set(),
      searchContextByRef: new Map(),
      candidateMap: new Map(),
      verifiedRoutes: new Map(),
      terminalResult: null,
      hadRetryRecovery: false,
      hadBlockedToolAttempt: false,
    };

    const routeRes = await executeToolCall(
      ctx,
      1,
      'compute_verified_route',
      JSON.stringify({
        originRef,
        stopRefs: [],
        destinationRef: destRef,
        deadlineUtc: null,
        timezone: null,
      })
    );
    expect(routeRes.telemetry.outcome).toBe('ok');
    const parsedRouteOut = JSON.parse(routeRes.outputJson) as {
      ok: boolean;
      deadlineFeasible: boolean | null;
    };
    expect(parsedRouteOut.ok).toBe(true);
    expect(parsedRouteOut.deadlineFeasible).toBe(true);

    const clarifyRes = await executeToolCall(
      ctx,
      2,
      'request_clarification',
      JSON.stringify({
        question: 'Could not verify "the park" in fixture mode.',
        candidateRefs: [],
      })
    );
    expect(clarifyRes.telemetry.outcome).toBe('ok');
    expect(ctx.terminalResult?.status).toBe('clarifying');
  });

  it('TC-25 (Audit 4 — Arrival Deadline Edge Cases & Manual Multi-Stop Parity): flags past/unreachable deadlines without 0-min contradiction, reconciles manual displayDistanceKm, and preserves destination accessibility', async () => {
    // 1. Sub-minute deadline miss must report slackMinutes <= -1 (never -0 / 0 min buffer)
    const now = new Date('2026-12-24T12:00:00.000Z');
    const missedBy20s = computeEtaSummary({
      driveDurationS: 620,
      remainingVisitMinutes: [],
      deadlineUtc: new Date(now.getTime() + 600_000).toISOString(),
      timezone: 'America/St_Johns',
      now,
    });
    expect(missedBy20s.deadlineFeasible).toBe(false);
    expect(missedBy20s.slackMinutes).toBeLessThanOrEqual(-1);

    const originRef = await createMunOrigin(alice);
    const pastDeadline = new Date(Date.now() - 30 * 60_000).toISOString();
    const unreachableFutureDeadline = new Date(Date.now() + 60_000).toISOString();

    // 2. AI past deadline -> explicit deadlineFeasible=false, negative slack, summary warns
    const aiPast = await alice.post('/api/trips/plan').send({
      mode: 'ai',
      originRef,
      prompt: 'Avalon Mall with coffee',
      deadlineUtc: pastDeadline,
      timezone: 'America/St_Johns',
    });
    expect(aiPast.status).toBe(200);
    expect(aiPast.body.status).toBe('ready');
    expect(aiPast.body.preview.deadlineFeasible).toBe(false);
    expect(aiPast.body.preview.slackMinutes).toBeLessThanOrEqual(-30);
    expect(String(aiPast.body.summary)).toMatch(/Deadline may be missed/i);

    // 3. Manual Multi-Stop with unreachable deadline -> reconciles displayDistanceKm, carries destination accessibility, flags deadlineFeasible=false
    const stopResolve = await alice.post('/api/places/resolve').send({
      query: 'Esso Gas Station',
      kind: 'search',
    });
    const destResolve = await alice.post('/api/places/resolve').send({
      query: 'Avalon Mall',
      kind: 'geocode',
    });
    const manualPlan = await alice.post('/api/trips/plan').send({
      mode: 'manual',
      originRef,
      stops: [{ refId: stopResolve.body.candidates[0].refId, visitMinutes: 10 }],
      destinationRef: destResolve.body.candidates[0].refId,
      deadlineUtc: unreachableFutureDeadline,
      timezone: 'America/St_Johns',
    });
    expect(manualPlan.status).toBe(200);
    expect(manualPlan.body.status).toBe('ready');
    expect(manualPlan.body.preview.deadlineFeasible).toBe(false);
    expect(manualPlan.body.preview.slackMinutes).toBeLessThanOrEqual(-1);
    expect(manualPlan.body.preview.destination.accessibilityStatus).toBe('accessible');

    const preview = manualPlan.body.preview as {
      distanceM: number;
      displayDistanceKm: string;
      legs: Array<{ displayDistanceKm: string }>;
    };
    expect(preview.displayDistanceKm).toBe(formatDistanceKm(preview.distanceM));
    const totalTenths = Math.round(parseFloat(preview.displayDistanceKm) * 10);
    const legSumTenths = preview.legs.reduce(
      (sum, leg) => sum + Math.round(parseFloat(leg.displayDistanceKm) * 10),
      0
    );
    expect(legSumTenths).toBe(totalTenths);

    const manualConfirm = await alice
      .post('/api/trips/confirm')
      .set('Idempotency-Key', 'tc25-manual-confirm-0001')
      .send({
        draft: manualPlan.body.draft,
        version: manualPlan.body.version,
        confirmed: true,
        historyOptIn: false,
      });
    expect(manualConfirm.status).toBe(201);

    const activeRes = await alice.get('/api/trips/active');
    expect(activeRes.status).toBe(200);
    expect(activeRes.body.trip.destination.accessibilityStatus).toBe('accessible');
    expect(activeRes.body.trip.deadlineFeasible).toBe(false);
    expect(activeRes.body.trip.slackMinutes).toBeLessThanOrEqual(-1);
  });

  it('TC-26 (Parallel Read-Only Tool Execution): runs concurrent search_places/geocode_place calls via Promise.allSettled, handles partial failure as structured error payload, preserves exact call_id ordering, and keeps stateful tools sequential', async () => {
    const meRes = await alice.get('/api/auth/me');
    const aliceUserId = meRes.body.user.id as string;
    const originRef = await createMunOrigin(alice);

    // Deterministic concurrency barrier: releases only once all 3 read-only lookups
    // are simultaneously in-flight (no flaky sleeps).
    let inFlightLookups = 0;
    let maxInFlightLookups = 0;
    let startedLookups = 0;
    let releaseBarrier!: () => void;
    const allLookupsStarted = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const enterLookupBarrier = async (extraMicrotasks: number) => {
      inFlightLookups += 1;
      maxInFlightLookups = Math.max(maxInFlightLookups, inFlightLookups);
      startedLookups += 1;
      if (startedLookups === 3) {
        releaseBarrier();
      }
      await allLookupsStarted;
      for (let i = 0; i < extraMicrotasks; i++) {
        await Promise.resolve();
      }
    };

    let inFlightRoute = 0;
    let maxInFlightRoute = 0;

    const trackedMapsProvider: MapsProvider = {
      mode: 'fixture',
      async searchPlaces(rawQuery, opts) {
        // Resolve out of order: p2 (failing) settles before p1 (coffee)
        const extraTicks = rawQuery === 'coffee' ? 3 : 1;
        await enterLookupBarrier(extraTicks);
        try {
          if (rawQuery === 'failing-stop') {
            throw new MapsError('PROVIDER_ERROR', 'Simulated upstream lookup failure', false);
          }
          return await fixtureMapsProvider.searchPlaces(rawQuery, opts);
        } finally {
          inFlightLookups -= 1;
        }
      },
      async geocode(rawQuery) {
        // Settles first after barrier (0 extra microtasks) while being call #3
        await enterLookupBarrier(0);
        try {
          return await fixtureMapsProvider.geocode(rawQuery);
        } finally {
          inFlightLookups -= 1;
        }
      },
      reverseGeocode(lat, lng) {
        return fixtureMapsProvider.reverseGeocode(lat, lng);
      },
      async computeRoute(origin, stops, destination) {
        inFlightRoute += 1;
        maxInFlightRoute = Math.max(maxInFlightRoute, inFlightRoute);
        try {
          return await fixtureMapsProvider.computeRoute(origin, stops, destination);
        } finally {
          inFlightRoute -= 1;
        }
      },
    };

    let turnNumber = 0;
    let turn2ObservedInput: LlmConversationItem[] = [];

    const stubLlmProvider: LlmProvider = {
      mode: 'fixture',
      async nextTurn(params) {
        turnNumber += 1;
        const zeroUsage = { inputTokens: 10, outputTokens: 5, estimatedCostUsd: 0 };

        if (turnNumber === 1) {
          return {
            functionCalls: [
              {
                type: 'function_call',
                call_id: 'call_ro_1',
                name: 'search_places',
                arguments: JSON.stringify({ query: 'coffee', maxResults: 3 }),
              },
              {
                type: 'function_call',
                call_id: 'call_ro_2',
                name: 'search_places',
                arguments: JSON.stringify({ query: 'failing-stop', maxResults: 3 }),
              },
              {
                type: 'function_call',
                call_id: 'call_ro_3',
                name: 'geocode_place',
                arguments: JSON.stringify({ query: 'Avalon Mall' }),
              },
            ],
            textOutput: '',
            usage: zeroUsage,
          };
        }

        if (turnNumber === 2) {
          turn2ObservedInput = [...params.input];
          const outputs = params.input.filter(
            (item): item is LlmFunctionCallOutput => item.type === 'function_call_output'
          );
          const coffeeOut = JSON.parse(outputs[0].output) as {
            ok: boolean;
            candidates: Array<{ refId: string }>;
          };
          const destOut = JSON.parse(outputs[2].output) as {
            ok: boolean;
            candidates: Array<{ refId: string }>;
          };
          const stopRef = coffeeOut.candidates[0].refId;
          const destRef = destOut.candidates[0].refId;

          // Emit stateful/dependent tools in the same turn to prove they execute strictly sequentially:
          // finalize_trip_draft can only succeed if compute_verified_route finishes first.
          return {
            functionCalls: [
              {
                type: 'function_call',
                call_id: 'call_seq_1',
                name: 'compute_verified_route',
                arguments: JSON.stringify({
                  originRef,
                  stopRefs: [stopRef],
                  destinationRef: destRef,
                  deadlineUtc: null,
                  timezone: 'America/St_Johns',
                }),
              },
              {
                type: 'function_call',
                call_id: 'call_seq_2',
                name: 'finalize_trip_draft',
                arguments: JSON.stringify({
                  originRef,
                  stopRefs: [stopRef],
                  destinationRef: destRef,
                  summary: 'Verified route to Avalon Mall with coffee stop.',
                }),
              },
            ],
            textOutput: '',
            usage: zeroUsage,
          };
        }

        throw new Error(`Unexpected extra LLM turn ${turnNumber}`);
      },
    };

    const result = await runTripOrchestrator({
      userId: aliceUserId,
      originRef,
      originLabel: 'Memorial University',
      prompt: 'Avalon Mall with coffee',
      timezone: 'America/St_Johns',
      caseId: 'tc26_parallel_read_only',
      llmProviderOverride: stubLlmProvider,
      mapsProviderOverride: trackedMapsProvider,
    });

    // 1. All 3 read-only lookups ran concurrently
    expect(maxInFlightLookups).toBe(3);
    expect(inFlightLookups).toBe(0);
    expect(maxInFlightRoute).toBe(1);

    // 2. Exact call_id pairing and original ordering preserved in Turn 2 conversation
    const toolItems = turn2ObservedInput.filter(
      (item) => item.type === 'function_call' || item.type === 'function_call_output'
    );
    expect(toolItems.map((i) => `${i.type}:${i.call_id}`)).toEqual([
      'function_call:call_ro_1',
      'function_call_output:call_ro_1',
      'function_call:call_ro_2',
      'function_call_output:call_ro_2',
      'function_call:call_ro_3',
      'function_call_output:call_ro_3',
    ]);

    const out1 = JSON.parse((toolItems[1] as LlmFunctionCallOutput).output) as {
      ok: boolean;
      candidates?: unknown[];
    };
    const out2 = JSON.parse((toolItems[3] as LlmFunctionCallOutput).output) as {
      ok: boolean;
      errorCode?: string;
      error?: string;
    };
    const out3 = JSON.parse((toolItems[5] as LlmFunctionCallOutput).output) as {
      ok: boolean;
      candidates?: unknown[];
    };

    expect(out1.ok).toBe(true);
    expect((out1.candidates ?? []).length).toBeGreaterThan(0);
    expect(out2.ok).toBe(false);
    expect(out2.errorCode).toBe('PROVIDER_ERROR');
    expect(out2.error).toMatch(/Simulated upstream lookup failure/i);
    expect(out3.ok).toBe(true);
    expect((out3.candidates ?? []).length).toBeGreaterThan(0);

    // 3. Stateful tools ran sequentially and finalized the verified route cleanly
    expect(result.status).toBe('ready');
    if (result.status === 'ready') {
      expect(result.preview.destination.label).toBe('Avalon Mall');
      expect(result.preview.stops).toHaveLength(1);
    }

    // 4. Telemetry preserves exact order and records individual failure without throwing
    expect(result.toolTelemetry.map((t) => `${t.toolName}:${t.outcome}`)).toEqual([
      'search_places:ok',
      'search_places:error',
      'geocode_place:ok',
      'compute_verified_route:ok',
      'finalize_trip_draft:ok',
    ]);
  });

  it('TC-27 (LIVE Fix 1 — Hard Local locationRestriction Rectangle, 0-Result Fallback & City-Aware Origin Labels): sends locationRestriction.rectangle without locationBias, falls back to locationBias only on 0 results, and preserves locality in reverse-geocode labels', async () => {
    const prevKey = config.GOOGLE_MAPS_SERVER_KEY;
    (config as { GOOGLE_MAPS_SERVER_KEY: string }).GOOGLE_MAPS_SERVER_KEY = 'test-fake-maps-key';

    const provider = new LiveGoogleMapsProvider();
    const fetchCalls: Array<{ url: string; body: Record<string, unknown> | null }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    try {
      // 1. Local query returns results on first call -> ONLY locationRestriction.rectangle, NEVER locationBias
      fetchSpy.mockImplementationOnce(async (input, init) => {
        fetchCalls.push({
          url: String(input),
          body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
        });
        return new Response(
          JSON.stringify({
            places: [
              {
                id: 'ChIJ_avalon_live',
                displayName: { text: 'Avalon Mall' },
                formattedAddress: "48 Kenmount Rd, St. John's, NL A1B 1W3, Canada",
                location: { latitude: 47.5615, longitude: -52.7539 },
                accessibilityOptions: { wheelchairAccessibleEntrance: true },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      const localResults = await provider.searchPlaces('mall', {
        maxResults: 4,
        near: { lat: 47.5738, lng: -52.7351 },
      });
      expect(localResults).toHaveLength(1);
      expect(localResults[0].label).toBe('Avalon Mall');
      expect(localResults[0].accessibilityStatus).toBe('accessible');
      expect(fetchCalls).toHaveLength(1);

      const firstBody = fetchCalls[0].body!;
      expect(firstBody.locationBias).toBeUndefined();
      const rect = (
        firstBody.locationRestriction as {
          rectangle: {
            low: { latitude: number; longitude: number };
            high: { latitude: number; longitude: number };
          };
        }
      ).rectangle;
      expect(rect).toBeDefined();
      expect(rect.low.latitude).toBeGreaterThanOrEqual(-90);
      expect(rect.high.latitude).toBeLessThanOrEqual(90);
      expect(rect.low.longitude).toBeGreaterThanOrEqual(-180);
      expect(rect.high.longitude).toBeLessThanOrEqual(180);
      expect(rect.low.latitude).toBeLessThan(47.5738);
      expect(rect.high.latitude).toBeGreaterThan(47.5738);
      expect(rect.low.longitude).toBeLessThan(-52.7351);
      expect(rect.high.longitude).toBeGreaterThan(-52.7351);
      expect(rect.high.latitude - rect.low.latitude).toBeCloseTo((35 * 2) / 111.32, 2);

      // Verify clamping near polar/antimeridian edges
      const extremeRect = buildLocalViewportRectangle({ lat: 89.9, lng: -179.9 }, 35);
      expect(extremeRect.high.latitude).toBeLessThanOrEqual(90);
      expect(extremeRect.low.longitude).toBeGreaterThanOrEqual(-180);

      // 2. Out-of-town query returns 0 locally -> retries ONCE with locationBias ONLY (no locationRestriction)
      fetchCalls.length = 0;
      fetchSpy
        .mockImplementationOnce(async (input, init) => {
          fetchCalls.push({
            url: String(input),
            body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
          });
          return new Response(JSON.stringify({ places: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        })
        .mockImplementationOnce(async (input, init) => {
          fetchCalls.push({
            url: String(input),
            body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
          });
          return new Response(
            JSON.stringify({
              places: [
                {
                  id: 'ChIJ_cn_tower',
                  displayName: { text: 'CN Tower' },
                  formattedAddress: '290 Bremner Blvd, Toronto, ON M5V 3L9, Canada',
                  location: { latitude: 43.6426, longitude: -79.3871 },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        });

      const distantResults = await provider.searchPlaces('CN Tower Toronto', {
        maxResults: 3,
        near: { lat: 47.5738, lng: -52.7351 },
      });
      expect(distantResults).toHaveLength(1);
      expect(distantResults[0].label).toBe('CN Tower');
      expect(fetchCalls).toHaveLength(2);
      expect(fetchCalls[0].body!.locationRestriction).toBeDefined();
      expect(fetchCalls[0].body!.locationBias).toBeUndefined();
      expect(fetchCalls[1].body!.locationBias).toBeDefined();
      expect(fetchCalls[1].body!.locationRestriction).toBeUndefined();

      // 3. Reverse-geocode labels always include city/locality without raw coordinates
      expect(
        formatConciseAreaLabel("Earth Sciences, 9 Arctic Ave, St. John's, NL A1B 3X5, Canada")
      ).toBe("Near Earth Sciences, Arctic Ave, St. John's");
      expect(
        formatConciseAreaLabel("230 Elizabeth Ave, St. John's, NL A1C 5S7, Canada", "St. John's")
      ).toBe("Near Elizabeth Ave, St. John's");

      fetchSpy.mockImplementationOnce(async () => {
        return new Response(
          JSON.stringify({
            results: [
              {
                formattedAddress: "Earth Sciences, 9 Arctic Ave, St. John's, NL A1B 3X5, Canada",
                addressComponents: [
                  { longText: "St. John's", shortText: "St. John's", types: ['locality', 'political'] },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });
      const revLabel = await provider.reverseGeocode(47.5738, -52.7351);
      expect(revLabel).toBe("Near Earth Sciences, Arctic Ave, St. John's");
    } finally {
      fetchSpy.mockRestore();
      (config as { GOOGLE_MAPS_SERVER_KEY: string }).GOOGLE_MAPS_SERVER_KEY = prevKey;
    }
  });

  it('TC-28 (LIVE Fix 2 — Manual Origin Search Uses Places Text Search): /api/places/resolve calls searchPlaces (never address-only geocode), uses St. John\'s bias fallback when no origin is set, and uses local origin restriction once origin exists', async () => {
    const searchSpy = vi.spyOn(fixtureMapsProvider, 'searchPlaces');
    const geocodeSpy = vi.spyOn(fixtureMapsProvider, 'geocode');

    try {
      // 1. Before any GPS origin is set -> uses searchPlaces with St. John's biasOnly fallback (even if kind="geocode")
      const noOriginRes = await alice.post('/api/places/resolve').send({
        query: 'Memorial University',
        kind: 'geocode',
        maxResults: 5,
      });
      expect(noOriginRes.status).toBe(200);
      expect(noOriginRes.body.candidates.length).toBeGreaterThanOrEqual(1);
      expect(noOriginRes.body.candidates[0].label).toMatch(/Memorial University/i);
      expect(geocodeSpy).not.toHaveBeenCalled();
      expect(searchSpy).toHaveBeenCalledWith('Memorial University', {
        maxResults: 5,
        near: ST_JOHNS_DEFAULT_BIAS,
        biasOnly: true,
      });

      searchSpy.mockClear();

      // 2. Once GPS origin exists -> uses active origin coords without biasOnly (enables hard locationRestriction in LIVE mode)
      const originRef = await createMunOrigin(alice);
      const withOriginRes = await alice.post('/api/places/resolve').send({
        query: 'Avalon Mall',
        kind: 'search',
        maxResults: 5,
        originRef,
      });
      expect(withOriginRes.status).toBe(200);
      expect(withOriginRes.body.candidates[0].label).toBe('Avalon Mall');
      expect(geocodeSpy).not.toHaveBeenCalled();
      expect(searchSpy).toHaveBeenCalledWith('Avalon Mall', {
        maxResults: 5,
        near: { lat: MUN_COORDS.lat, lng: MUN_COORDS.lng },
      });
    } finally {
      searchSpy.mockRestore();
      geocodeSpy.mockRestore();
    }
  });

  it('TC-29 (LIVE Fix 3 — Honest Stop Rationale on Clarification Click vs Explicit Prompt): returns "Selected by user" when generic coffee is picked via clarification click, while preserving "Matched explicit request" for explicit prompt brands', async () => {
    const originPlace = {
      refId: 'o_mun',
      placeId: 'gps_mun',
      source: 'gps' as const,
      label: "Near Earth Sciences, Arctic Ave, St. John's",
      formattedAddress: 'Browser GPS Origin',
      lat: 47.5738,
      lng: -52.7351,
      accessibilityStatus: 'unknown' as const,
      untrustedSummary: null,
    };
    const starbucksPlace = {
      refId: 'p_sbux1',
      placeId: 'ChIJ_starbucks_avalon',
      source: 'places_new' as const,
      label: 'Starbucks (Avalon Mall)',
      formattedAddress: "48 Kenmount Rd, St. John's, NL",
      lat: 47.5612,
      lng: -52.7533,
      accessibilityStatus: 'accessible' as const,
      untrustedSummary: null,
    };
    const destPlace = {
      refId: 'p_park1',
      placeId: 'ChIJ_bowring_park',
      source: 'places_new' as const,
      label: 'Bowring Park',
      formattedAddress: "305 Waterford Bridge Rd, St. John's, NL",
      lat: 47.5273,
      lng: -52.7524,
      accessibilityStatus: 'accessible' as const,
      untrustedSummary: null,
    };

    // 1. Generic "coffee" resolved via clarification click -> MUST be "Selected by user"
    const clickRationale = deriveStopSelectionRationale({
      stop: starbucksPlace,
      origin: originPlace,
      destination: destPlace,
      activePreferences: [],
      userPrompt: 'Selected Starbucks (Avalon Mall)',
      explicitStopQueries: new Set(),
      clarificationSelectedRefs: new Set([starbucksPlace.refId]),
      clarificationSelectedLabels: new Set([starbucksPlace.label.toLowerCase()]),
      priorCandidateRefIds: new Set([starbucksPlace.refId]),
      isClarificationFollowUp: true,
    });
    expect(clickRationale).toBe('Selected by user');

    // 2. Explicit brand typed in original prompt -> MUST remain "Matched explicit request"
    const explicitRationale = deriveStopSelectionRationale({
      stop: starbucksPlace,
      origin: originPlace,
      destination: destPlace,
      activePreferences: [],
      userPrompt: 'Take me to Bowring Park with Starbucks',
      explicitStopQueries: new Set(),
      isClarificationFollowUp: false,
    });
    expect(explicitRationale).toBe('Matched explicit request');

    // 3. Explicit brand from Turn 1 preserved into Turn 2 clarification follow-up -> "Matched explicit request"
    const explicitPriorRationale = deriveStopSelectionRationale({
      stop: starbucksPlace,
      origin: originPlace,
      destination: destPlace,
      activePreferences: [],
      userPrompt: 'Selected Bowring Park',
      explicitStopQueries: new Set(['starbucks']),
      clarificationSelectedRefs: new Set([destPlace.refId]),
      isClarificationFollowUp: true,
      searchContext: {
        query: 'Starbucks',
        candidateCoords: [{ refId: starbucksPlace.refId, lat: starbucksPlace.lat, lng: starbucksPlace.lng }],
      },
    });
    expect(explicitPriorRationale).toBe('Matched explicit request');

    // 4. End-to-end orchestrator check when clicking Starbucks during clarification
    const meRes = await alice.get('/api/auth/me');
    const aliceUserId = meRes.body.user.id as string;
    const originRef = await createMunOrigin(alice);
    const [savedSbux, savedMall] = await saveVerifiedPlaces(aliceUserId, [
      {
        placeId: 'fix_starbucks_avalon',
        label: 'Starbucks (Avalon Mall)',
        formattedAddress: "48 Kenmount Rd, St. John's, NL",
        lat: 47.5612,
        lng: -52.7533,
        source: 'places_new',
        accessibilityStatus: 'accessible',
      },
      {
        placeId: 'fix_avalon_mall',
        label: 'Avalon Mall',
        formattedAddress: "48 Kenmount Rd, St. John's, NL",
        lat: 47.5615,
        lng: -52.7539,
        source: 'places_new',
        accessibilityStatus: 'accessible',
      },
    ]);

    let turn = 0;
    const stubLlm: LlmProvider = {
      mode: 'fixture',
      async nextTurn() {
        turn += 1;
        if (turn === 1) {
          return {
            functionCalls: [
              {
                type: 'function_call',
                call_id: 'call_route_sbux',
                name: 'compute_verified_route',
                arguments: JSON.stringify({
                  originRef,
                  stopRefs: [savedSbux.refId],
                  destinationRef: savedMall.refId,
                  deadlineUtc: null,
                  timezone: 'America/St_Johns',
                }),
              },
              {
                type: 'function_call',
                call_id: 'call_fin_sbux',
                name: 'finalize_trip_draft',
                arguments: JSON.stringify({
                  originRef,
                  stopRefs: [savedSbux.refId],
                  destinationRef: savedMall.refId,
                  summary: 'Route to Avalon Mall stopping at Starbucks (Selected by user).',
                }),
              },
            ],
            textOutput: '',
            usage: { inputTokens: 10, outputTokens: 10, estimatedCostUsd: 0 },
          };
        }
        throw new Error(`Unexpected extra turn ${turn}`);
      },
    };

    const orchRes = await runTripOrchestrator({
      userId: aliceUserId,
      originRef,
      originLabel: "Near Earth Sciences, Arctic Ave, St. John's",
      prompt: 'Selected Starbucks (Avalon Mall)',
      timezone: 'America/St_Johns',
      priorContext: {
        draftId: '00000000-0000-4000-8000-000000000029',
        pendingQuestion: 'Which coffee stop would you like?',
        selectedRefId: savedSbux.refId,
        candidateRefs: [
          {
            refId: savedSbux.refId,
            label: savedSbux.label,
            formattedAddress: savedSbux.formattedAddress,
            accessibilityStatus: savedSbux.accessibilityStatus,
          },
        ],
        pendingQueries: [`__dest_ref__:${savedMall.refId}`],
      },
      llmProviderOverride: stubLlm,
      mapsProviderOverride: fixtureMapsProvider,
    });

    expect(orchRes.status).toBe('ready');
    if (orchRes.status === 'ready') {
      expect(orchRes.preview.stops[0].selectionRationale).toBe('Selected by user');
    }
  });

  it('TC-30 (LIVE Fix 4 — Bowring Park Accessibility Preserved): preserves accessibilityStatus="accessible" from search/clarification through re-geocode protection, multi-turn clarification, Route Preview, and Active Trip', async () => {
    const meRes = await alice.get('/api/auth/me');
    const aliceUserId = meRes.body.user.id as string;
    const originRef = await createMunOrigin(alice);

    // Custom MapsProvider replicating LIVE Google behavior:
    // - searchPlaces("park") returns Bowring Park with accessibilityStatus="accessible"
    // - geocode("Bowring Park") returns street-address placeId with accessibilityStatus="unknown"
    const bowringMapsProvider: MapsProvider = {
      mode: 'fixture',
      async searchPlaces(rawQuery, opts) {
        if (/park|bowring/i.test(rawQuery)) {
          return [
            {
              placeId: 'ChIJ_bowring_park_poi',
              label: 'Bowring Park',
              formattedAddress: "305 Waterford Bridge Rd, St. John's, NL A1E 1C7, Canada",
              lat: 47.5273,
              lng: -52.7524,
              source: 'places_new',
              accessibilityStatus: 'accessible',
            },
          ];
        }
        return fixtureMapsProvider.searchPlaces(rawQuery, opts);
      },
      async geocode(rawQuery) {
        if (/bowring/i.test(rawQuery)) {
          return [
            {
              placeId: 'ChIJ_bowring_street_addr',
              label: '305 Waterford Bridge Rd',
              formattedAddress: "305 Waterford Bridge Rd, St. John's, NL A1E 1C7, Canada",
              lat: 47.5274,
              lng: -52.7525,
              source: 'geocoding_v4',
              accessibilityStatus: 'unknown',
            },
          ];
        }
        return fixtureMapsProvider.geocode(rawQuery);
      },
      reverseGeocode(lat, lng) {
        return fixtureMapsProvider.reverseGeocode(lat, lng);
      },
      computeRoute(origin, stops, destination) {
        return fixtureMapsProvider.computeRoute(origin, stops, destination);
      },
    };

    // 1. Verify searchPlaces saves Bowring Park as 'accessible', and a subsequent geocode_place
    //    returning 'unknown' for the same address cannot downgrade it to 'unknown'.
    const [initialBowring] = await saveVerifiedPlaces(
      aliceUserId,
      await bowringMapsProvider.searchPlaces('park', { maxResults: 3 })
    );
    expect(initialBowring.accessibilityStatus).toBe('accessible');

    const [reGeocodedBowring] = await saveVerifiedPlaces(
      aliceUserId,
      await bowringMapsProvider.geocode('Bowring Park')
    );
    expect(reGeocodedBowring.accessibilityStatus).toBe('accessible');

    // 2. Multi-turn clarification: user picks Bowring Park (selectedRefId), Turn 2 still clarifies coffee
    //    -> MUST preserve exact refId via __dest_ref__:<refId> (NOT degrade to geocode_place query)
    const [coffeeCand] = await saveVerifiedPlaces(
      aliceUserId,
      await fixtureMapsProvider.searchPlaces('Tim Hortons', { maxResults: 1 })
    );

    const turn2Llm: LlmProvider = {
      mode: 'fixture',
      async nextTurn() {
        return {
          functionCalls: [
            {
              type: 'function_call',
              call_id: 'call_clarify_coffee',
              name: 'request_clarification',
              arguments: JSON.stringify({
                question: 'Which coffee stop would you like?',
                candidateRefs: [coffeeCand.refId],
              }),
            },
          ],
          textOutput: '',
          usage: { inputTokens: 10, outputTokens: 10, estimatedCostUsd: 0 },
        };
      },
    };

    const turn2Out = await runTripOrchestrator({
      userId: aliceUserId,
      originRef,
      originLabel: "Near Earth Sciences, Arctic Ave, St. John's",
      prompt: 'Selected Bowring Park',
      timezone: 'America/St_Johns',
      priorContext: {
        draftId: '00000000-0000-4000-8000-000000000030',
        pendingQuestion: 'Which park did you mean?',
        selectedRefId: initialBowring.refId,
        candidateRefs: [
          {
            refId: initialBowring.refId,
            label: initialBowring.label,
            formattedAddress: initialBowring.formattedAddress,
            accessibilityStatus: initialBowring.accessibilityStatus,
          },
        ],
        pendingQueries: ['coffee'],
      },
      llmProviderOverride: turn2Llm,
      mapsProviderOverride: bowringMapsProvider,
    });

    expect(turn2Out.status).toBe('clarifying');
    if (turn2Out.status === 'clarifying') {
      expect(turn2Out.pendingQueries).toContain(`__dest_ref__:${initialBowring.refId}`);
      expect(turn2Out.pendingQueries).not.toContain('__dest__:Bowring Park');
    }

    // 3. Turn 3: user selects coffee -> orchestrator hydrates Bowring Park's verified ref with
    //    accessibilityStatus="accessible" and compute_verified_route echoes destination.accessibilityStatus
    let observedTurn3Prompt = '';
    let observedRouteOutput: Record<string, unknown> | null = null;
    let t3Step = 0;

    const turn3Llm: LlmProvider = {
      mode: 'fixture',
      async nextTurn(params) {
        t3Step += 1;
        if (t3Step === 1) {
          const firstMsg = params.input[0];
          if (firstMsg.type === 'message') {
            observedTurn3Prompt = firstMsg.content;
          }
          return {
            functionCalls: [
              {
                type: 'function_call',
                call_id: 'call_t3_route',
                name: 'compute_verified_route',
                arguments: JSON.stringify({
                  originRef,
                  stopRefs: [coffeeCand.refId],
                  destinationRef: initialBowring.refId,
                  deadlineUtc: null,
                  timezone: 'America/St_Johns',
                }),
              },
            ],
            textOutput: '',
            usage: { inputTokens: 10, outputTokens: 10, estimatedCostUsd: 0 },
          };
        }

        const routeOutItem = params.input.find(
          (i): i is LlmFunctionCallOutput =>
            i.type === 'function_call_output' && i.call_id === 'call_t3_route'
        );
        observedRouteOutput = routeOutItem ? (JSON.parse(routeOutItem.output) as Record<string, unknown>) : null;

        return {
          functionCalls: [
            {
              type: 'function_call',
              call_id: 'call_t3_fin',
              name: 'finalize_trip_draft',
              arguments: JSON.stringify({
                originRef,
                stopRefs: [coffeeCand.refId],
                destinationRef: initialBowring.refId,
                summary: 'Route to Bowring Park (accessible) with Tim Hortons stop.',
              }),
            },
          ],
          textOutput: '',
          usage: { inputTokens: 10, outputTokens: 10, estimatedCostUsd: 0 },
        };
      },
    };

    const turn3Out = await runTripOrchestrator({
      userId: aliceUserId,
      originRef,
      originLabel: "Near Earth Sciences, Arctic Ave, St. John's",
      prompt: `Selected ${coffeeCand.label}`,
      timezone: 'America/St_Johns',
      priorContext: {
        draftId: '00000000-0000-4000-8000-000000000030',
        pendingQuestion: 'Which coffee stop would you like?',
        selectedRefId: coffeeCand.refId,
        candidateRefs: [
          {
            refId: coffeeCand.refId,
            label: coffeeCand.label,
            formattedAddress: coffeeCand.formattedAddress,
            accessibilityStatus: coffeeCand.accessibilityStatus,
          },
        ],
        pendingQueries: turn2Out.status === 'clarifying' ? turn2Out.pendingQueries : [],
      },
      llmProviderOverride: turn3Llm,
      mapsProviderOverride: bowringMapsProvider,
    });

    const parsedTurn3Prompt = JSON.parse(observedTurn3Prompt) as {
      priorClarification: {
        pendingDestination: { refId: string; label: string; accessibilityStatus: string };
      };
    };
    expect(parsedTurn3Prompt.priorClarification.pendingDestination).toMatchObject({
      refId: initialBowring.refId,
      label: 'Bowring Park',
      accessibilityStatus: 'accessible',
    });
    expect(observedRouteOutput).toMatchObject({
      ok: true,
      destination: {
        refId: initialBowring.refId,
        label: 'Bowring Park',
        accessibilityStatus: 'accessible',
      },
    });

    expect(turn3Out.status).toBe('ready');
    if (turn3Out.status === 'ready') {
      expect(turn3Out.preview.destination.label).toBe('Bowring Park');
      expect(turn3Out.preview.destination.accessibilityStatus).toBe('accessible');

      // 4. Confirm into Active Trip via HTTP and verify Active Trip keeps accessibilityStatus="accessible"
      const manualPlan = await alice.post('/api/trips/plan').send({
        mode: 'manual',
        originRef,
        stops: [{ refId: coffeeCand.refId, visitMinutes: 10 }],
        destinationRef: initialBowring.refId,
        timezone: 'America/St_Johns',
      });
      expect(manualPlan.status).toBe(200);
      expect(manualPlan.body.preview.destination.accessibilityStatus).toBe('accessible');

      const confirmRes = await alice
        .post('/api/trips/confirm')
        .set('Idempotency-Key', 'tc30-bowring-confirm-001')
        .send({
          draft: manualPlan.body.draft,
          version: manualPlan.body.version,
          confirmed: true,
          historyOptIn: false,
        });
      expect(confirmRes.status).toBe(201);
      expect(confirmRes.body.preview.destination.accessibilityStatus).toBe('accessible');

      const activeRes = await alice.get('/api/trips/active');
      expect(activeRes.status).toBe(200);
      expect(activeRes.body.trip.destination.label).toBe('Bowring Park');
      expect(activeRes.body.trip.destination.accessibilityStatus).toBe('accessible');
    }
  });

  it('TC-31 (Multi-Turn Clarification State Accumulation & Guardrail): preserves all 3 confirmed selections across 4 turns on the same draftId, rejects route omitting a confirmed refId with self-correction, and produces final route with 0 dropped/duplicated stops and intact accessibility', async () => {
    const meRes = await alice.get('/api/auth/me');
    const aliceUserId = meRes.body.user.id as string;
    const originRef = await createMunOrigin(alice);
    const sharedDraftId = '00000000-0000-4000-8000-000000000031';
    const originalPrompt = 'Take me to the mall with coffee and then to the park';

    const multiStopMapsProvider: MapsProvider = {
      mode: 'fixture',
      async searchPlaces(rawQuery, opts) {
        if (/park|bowring|bannerman/i.test(rawQuery)) {
          return [
            {
              placeId: 'ChIJ_bowring_park_tc31',
              label: 'Bowring Park',
              formattedAddress: "305 Waterford Bridge Rd, St. John's, NL A1E 1C7, Canada",
              lat: 47.5273,
              lng: -52.7524,
              source: 'places_new',
              accessibilityStatus: 'accessible',
            },
            {
              placeId: 'ChIJ_bannerman_park_tc31',
              label: 'Bannerman Park',
              formattedAddress: "25 Bannerman Rd, St. John's, NL A1C 3M2, Canada",
              lat: 47.5689,
              lng: -52.7073,
              source: 'places_new',
              accessibilityStatus: 'accessible',
            },
          ];
        }
        return fixtureMapsProvider.searchPlaces(rawQuery, opts);
      },
      geocode(rawQuery) {
        return fixtureMapsProvider.geocode(rawQuery);
      },
      reverseGeocode(lat, lng) {
        return fixtureMapsProvider.reverseGeocode(lat, lng);
      },
      computeRoute(origin, stops, destination) {
        return fixtureMapsProvider.computeRoute(origin, stops, destination);
      },
    };

    // Turn 1: User asks for 3 ambiguous categories -> clarify mall first (2 verified mall candidates)
    let t1Step = 0;
    const turn1Llm: LlmProvider = {
      mode: 'fixture',
      async nextTurn(params) {
        t1Step += 1;
        if (t1Step === 1) {
          return {
            functionCalls: [
              {
                type: 'function_call',
                call_id: 'call_t1_mall',
                name: 'search_places',
                arguments: JSON.stringify({ query: 'mall', maxResults: 3 }),
              },
            ],
            textOutput: '',
            usage: { inputTokens: 10, outputTokens: 10, estimatedCostUsd: 0 },
          };
        }
        const searchOut = params.input.find(
          (i): i is LlmFunctionCallOutput =>
            i.type === 'function_call_output' && i.call_id === 'call_t1_mall'
        );
        const mallCands = (
          JSON.parse(searchOut!.output) as { candidates: Array<{ refId: string }> }
        ).candidates;
        return {
          functionCalls: [
            {
              type: 'function_call',
              call_id: 'call_t1_clarify',
              name: 'request_clarification',
              arguments: JSON.stringify({
                question: 'Which mall would you like to stop at?',
                candidateRefs: mallCands.map((c) => c.refId),
              }),
            },
          ],
          textOutput: '',
          usage: { inputTokens: 10, outputTokens: 10, estimatedCostUsd: 0 },
        };
      },
    };

    const turn1Out = await runTripOrchestrator({
      userId: aliceUserId,
      originRef,
      originLabel: "Near Earth Sciences, Arctic Ave, St. John's",
      prompt: originalPrompt,
      timezone: 'America/St_Johns',
      llmProviderOverride: turn1Llm,
      mapsProviderOverride: multiStopMapsProvider,
    });

    expect(turn1Out.status).toBe('clarifying');
    if (turn1Out.status !== 'clarifying') return;
    const chosenMall = turn1Out.candidateRefs.find((c) => c.label === 'Avalon Mall');
    expect(chosenMall).toBeDefined();
    expect(chosenMall!.accessibilityStatus).toBe('accessible');

    const decodedAfterT1 = decodePendingQueries(turn1Out.pendingQueries);
    expect(decodedAfterT1.originalPrompt).toBe(originalPrompt);
    expect(decodedAfterT1.confirmedSelections).toEqual([]);

    // Turn 2: User clicks Choose on Place A (Avalon Mall) -> model clarifies Place B (coffee)
    let observedTurn2Prompt = '';
    let t2Step = 0;
    const turn2Llm: LlmProvider = {
      mode: 'fixture',
      async nextTurn(params) {
        t2Step += 1;
        if (t2Step === 1) {
          const msg = params.input[0];
          if (msg.type === 'message') observedTurn2Prompt = msg.content;
          return {
            functionCalls: [
              {
                type: 'function_call',
                call_id: 'call_t2_coffee',
                name: 'search_places',
                arguments: JSON.stringify({ query: 'coffee', maxResults: 3 }),
              },
            ],
            textOutput: '',
            usage: { inputTokens: 10, outputTokens: 10, estimatedCostUsd: 0 },
          };
        }
        const searchOut = params.input.find(
          (i): i is LlmFunctionCallOutput =>
            i.type === 'function_call_output' && i.call_id === 'call_t2_coffee'
        );
        const coffeeCands = (
          JSON.parse(searchOut!.output) as { candidates: Array<{ refId: string }> }
        ).candidates;
        return {
          functionCalls: [
            {
              type: 'function_call',
              call_id: 'call_t2_clarify',
              name: 'request_clarification',
              arguments: JSON.stringify({
                question: 'Which coffee stop would you like?',
                candidateRefs: coffeeCands.map((c) => c.refId),
              }),
            },
          ],
          textOutput: '',
          usage: { inputTokens: 10, outputTokens: 10, estimatedCostUsd: 0 },
        };
      },
    };

    const turn2Out = await runTripOrchestrator({
      userId: aliceUserId,
      originRef,
      originLabel: "Near Earth Sciences, Arctic Ave, St. John's",
      prompt: `Selected ${chosenMall!.label}`,
      timezone: 'America/St_Johns',
      priorContext: {
        draftId: sharedDraftId,
        pendingQuestion: turn1Out.question,
        candidateRefs: turn1Out.candidateRefs,
        pendingQueries: turn1Out.pendingQueries,
        selectedRefId: chosenMall!.refId,
      },
      llmProviderOverride: turn2Llm,
      mapsProviderOverride: multiStopMapsProvider,
    });

    const parsedTurn2Prompt = JSON.parse(observedTurn2Prompt) as {
      priorClarification: {
        originalPrompt: string | null;
        confirmedSelections: Array<{ refId: string; label: string; accessibilityStatus: string }>;
      };
    };
    expect(parsedTurn2Prompt.priorClarification.originalPrompt).toBe(originalPrompt);
    expect(parsedTurn2Prompt.priorClarification.confirmedSelections).toEqual([
      expect.objectContaining({
        refId: chosenMall!.refId,
        label: 'Avalon Mall',
        accessibilityStatus: 'accessible',
      }),
    ]);

    expect(turn2Out.status).toBe('clarifying');
    if (turn2Out.status !== 'clarifying') return;
    const chosenCoffee = turn2Out.candidateRefs.find((c) => /Jumping Bean/i.test(c.label));
    expect(chosenCoffee).toBeDefined();
    expect(chosenCoffee!.accessibilityStatus).toBe('unknown');

    const decodedAfterT2 = decodePendingQueries(turn2Out.pendingQueries);
    expect(decodedAfterT2.originalPrompt).toBe(originalPrompt);
    expect(decodedAfterT2.confirmedSelections.map((s) => s.refId)).toEqual([chosenMall!.refId]);

    // Turn 3: User clicks Choose on Place B (Jumping Bean Coffee) on same draftId
    // Note: turn2Out.candidateRefs ONLY contains coffee candidates (Avalon Mall was overwritten in candidate_refs_json).
    let observedTurn3Prompt = '';
    let t3Step = 0;
    const turn3Llm: LlmProvider = {
      mode: 'fixture',
      async nextTurn(params) {
        t3Step += 1;
        if (t3Step === 1) {
          const msg = params.input[0];
          if (msg.type === 'message') observedTurn3Prompt = msg.content;
          return {
            functionCalls: [
              {
                type: 'function_call',
                call_id: 'call_t3_park',
                name: 'search_places',
                arguments: JSON.stringify({ query: 'park', maxResults: 3 }),
              },
            ],
            textOutput: '',
            usage: { inputTokens: 10, outputTokens: 10, estimatedCostUsd: 0 },
          };
        }
        const searchOut = params.input.find(
          (i): i is LlmFunctionCallOutput =>
            i.type === 'function_call_output' && i.call_id === 'call_t3_park'
        );
        const parkCands = (
          JSON.parse(searchOut!.output) as { candidates: Array<{ refId: string }> }
        ).candidates;
        return {
          functionCalls: [
            {
              type: 'function_call',
              call_id: 'call_t3_clarify',
              name: 'request_clarification',
              arguments: JSON.stringify({
                question: 'Which park is your final destination?',
                candidateRefs: parkCands.map((c) => c.refId),
              }),
            },
          ],
          textOutput: '',
          usage: { inputTokens: 10, outputTokens: 10, estimatedCostUsd: 0 },
        };
      },
    };

    const turn3Out = await runTripOrchestrator({
      userId: aliceUserId,
      originRef,
      originLabel: "Near Earth Sciences, Arctic Ave, St. John's",
      prompt: `Selected ${chosenCoffee!.label}`,
      timezone: 'America/St_Johns',
      priorContext: {
        draftId: sharedDraftId,
        pendingQuestion: turn2Out.question,
        candidateRefs: turn2Out.candidateRefs,
        pendingQueries: turn2Out.pendingQueries,
        selectedRefId: chosenCoffee!.refId,
      },
      llmProviderOverride: turn3Llm,
      mapsProviderOverride: multiStopMapsProvider,
    });

    const parsedTurn3Prompt = JSON.parse(observedTurn3Prompt) as {
      priorClarification: {
        originalPrompt: string | null;
        confirmedSelections: Array<{ refId: string; label: string; accessibilityStatus: string }>;
      };
    };
    expect(parsedTurn3Prompt.priorClarification.originalPrompt).toBe(originalPrompt);
    expect(parsedTurn3Prompt.priorClarification.confirmedSelections).toEqual([
      expect.objectContaining({
        refId: chosenMall!.refId,
        label: 'Avalon Mall',
        accessibilityStatus: 'accessible',
      }),
      expect.objectContaining({
        refId: chosenCoffee!.refId,
        label: chosenCoffee!.label,
        accessibilityStatus: 'unknown',
      }),
    ]);

    expect(turn3Out.status).toBe('clarifying');
    if (turn3Out.status !== 'clarifying') return;
    const chosenPark = turn3Out.candidateRefs.find((c) => c.label === 'Bowring Park');
    expect(chosenPark).toBeDefined();
    expect(chosenPark!.accessibilityStatus).toBe('accessible');

    const decodedAfterT3 = decodePendingQueries(turn3Out.pendingQueries);
    expect(decodedAfterT3.originalPrompt).toBe(originalPrompt);
    expect(decodedAfterT3.confirmedSelections.map((s) => s.refId)).toEqual([
      chosenMall!.refId,
      chosenCoffee!.refId,
    ]);

    // Turn 4: User clicks Choose on Place C (Bowring Park) on same draftId.
    // Round 1 deliberately omits chosenMall (Avalon Mall) -> server-side guardrail MUST reject naming chosenMall.refId.
    // Round 2 self-corrects with all 3 confirmed selections in original order -> succeeds & finalizes.
    let observedTurn4Prompt = '';
    let observedGuardrailError: Record<string, unknown> | null = null;
    let t4Step = 0;

    const turn4Llm: LlmProvider = {
      mode: 'fixture',
      async nextTurn(params) {
        t4Step += 1;
        if (t4Step === 1) {
          const msg = params.input[0];
          if (msg.type === 'message') observedTurn4Prompt = msg.content;
          return {
            functionCalls: [
              {
                type: 'function_call',
                call_id: 'call_t4_bad_route',
                name: 'compute_verified_route',
                arguments: JSON.stringify({
                  originRef,
                  stopRefs: [chosenCoffee!.refId], // Deliberately omits chosenMall!
                  destinationRef: chosenPark!.refId,
                  deadlineUtc: null,
                  timezone: 'America/St_Johns',
                }),
              },
            ],
            textOutput: '',
            usage: { inputTokens: 10, outputTokens: 10, estimatedCostUsd: 0 },
          };
        }
        if (t4Step === 2) {
          const badOut = params.input.find(
            (i): i is LlmFunctionCallOutput =>
              i.type === 'function_call_output' && i.call_id === 'call_t4_bad_route'
          );
          observedGuardrailError = badOut
            ? (JSON.parse(badOut.output) as Record<string, unknown>)
            : null;

          return {
            functionCalls: [
              {
                type: 'function_call',
                call_id: 'call_t4_good_route',
                name: 'compute_verified_route',
                arguments: JSON.stringify({
                  originRef,
                  stopRefs: [chosenMall!.refId, chosenCoffee!.refId],
                  destinationRef: chosenPark!.refId,
                  deadlineUtc: null,
                  timezone: 'America/St_Johns',
                }),
              },
            ],
            textOutput: '',
            usage: { inputTokens: 10, outputTokens: 10, estimatedCostUsd: 0 },
          };
        }
        return {
          functionCalls: [
            {
              type: 'function_call',
              call_id: 'call_t4_finalize',
              name: 'finalize_trip_draft',
              arguments: JSON.stringify({
                originRef,
                stopRefs: [chosenMall!.refId, chosenCoffee!.refId],
                destinationRef: chosenPark!.refId,
                summary:
                  'Route to Bowring Park stopping at Avalon Mall and Jumping Bean Coffee.',
              }),
            },
          ],
          textOutput: '',
          usage: { inputTokens: 10, outputTokens: 10, estimatedCostUsd: 0 },
        };
      },
    };

    const turn4Out = await runTripOrchestrator({
      userId: aliceUserId,
      originRef,
      originLabel: "Near Earth Sciences, Arctic Ave, St. John's",
      prompt: `Selected ${chosenPark!.label}`,
      timezone: 'America/St_Johns',
      priorContext: {
        draftId: sharedDraftId,
        pendingQuestion: turn3Out.question,
        candidateRefs: turn3Out.candidateRefs,
        pendingQueries: turn3Out.pendingQueries,
        selectedRefId: chosenPark!.refId,
      },
      llmProviderOverride: turn4Llm,
      mapsProviderOverride: multiStopMapsProvider,
    });

    // 1. All 3 confirmed selections survived across turns into Turn 4 LLM context
    const parsedTurn4Prompt = JSON.parse(observedTurn4Prompt) as {
      priorClarification: {
        originalPrompt: string | null;
        confirmedSelections: Array<{ refId: string; label: string; accessibilityStatus: string }>;
      };
    };
    expect(parsedTurn4Prompt.priorClarification.originalPrompt).toBe(originalPrompt);
    expect(parsedTurn4Prompt.priorClarification.confirmedSelections).toHaveLength(3);
    expect(parsedTurn4Prompt.priorClarification.confirmedSelections.map((s) => s.refId)).toEqual([
      chosenMall!.refId,
      chosenCoffee!.refId,
      chosenPark!.refId,
    ]);

    // 2. Omitting a previously confirmed refId was rejected with a clear tool error naming it
    expect(observedGuardrailError).not.toBeNull();
    expect(observedGuardrailError).toMatchObject({
      ok: false,
      errorCode: 'MISSING_CONFIRMED_SELECTION',
      missingConfirmedRefs: [chosenMall!.refId],
    });
    expect(String(observedGuardrailError!.error)).toContain(chosenMall!.refId);
    expect(String(observedGuardrailError!.error)).toContain('Avalon Mall');

    // 3. Final verified route contains all 3 chosen places (0 dropped, 0 duplicated) with intact accessibility
    expect(turn4Out.status).toBe('ready');
    if (turn4Out.status === 'ready') {
      expect(turn4Out.stopRefs).toEqual([chosenMall!.refId, chosenCoffee!.refId]);
      expect(turn4Out.destinationRef).toBe(chosenPark!.refId);
      expect(turn4Out.preview.stops).toHaveLength(2);
      expect(turn4Out.preview.stops[0]).toMatchObject({
        refId: chosenMall!.refId,
        label: 'Avalon Mall',
        accessibilityStatus: 'accessible',
        selectionRationale: 'Selected by user',
      });
      expect(turn4Out.preview.stops[1]).toMatchObject({
        refId: chosenCoffee!.refId,
        label: chosenCoffee!.label,
        accessibilityStatus: 'unknown',
        selectionRationale: 'Selected by user',
      });
      expect(turn4Out.preview.destination).toMatchObject({
        refId: chosenPark!.refId,
        label: 'Bowring Park',
        accessibilityStatus: 'accessible',
      });

      const allFinalRefIds = [
        ...turn4Out.preview.stops.map((s) => s.refId),
        turn4Out.preview.destination.refId,
      ];
      expect(new Set(allFinalRefIds).size).toBe(3);

      // All 3 confirmed refIds remain hydrated in the orchestrator's candidate map
      const hydratedIds = new Set(turn4Out.candidateRefs.map((c) => c.refId));
      expect(hydratedIds.has(chosenMall!.refId)).toBe(true);
      expect(hydratedIds.has(chosenCoffee!.refId)).toBe(true);
      expect(hydratedIds.has(chosenPark!.refId)).toBe(true);

      // Telemetry records guardrail rejection followed by successful self-correction
      expect(
        turn4Out.toolTelemetry.map((t) => `${t.toolName}:${t.outcome}:${t.errorCode ?? 'none'}`)
      ).toEqual([
        'compute_verified_route:rejected:MISSING_CONFIRMED_SELECTION',
        'compute_verified_route:ok:none',
        'finalize_trip_draft:ok:none',
      ]);
    }
  });
});
