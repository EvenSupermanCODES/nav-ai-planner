import request from 'supertest';
import type { Express } from 'express';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { config } from '../src/config.js';
import { pool, query } from '../src/db.js';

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
});
