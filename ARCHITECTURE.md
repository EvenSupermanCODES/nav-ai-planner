# Architecture — Nav AI Planner (`nav-ai-planner`)

**Nav AI Planner (`nav-ai-planner`)** splits untrusted browser input and LLM tool proposals from a trusted Express + PostgreSQL server boundary. The server owns authentication, place-reference resolution, route/ETA math, multi-turn clarification state, idempotent writes, and all outbound API calls so the model can never invent places, coordinates, or travel times.

---

## 1. System & Trust-Boundary Diagram

```text
+-------------------------------------------------------------------------+
| UNTRUSTED CLIENT: Browser (React 19 + Vite 6 + TypeScript)              |
|  - Planner UI (AI chat + Manual Route Form fallback)                    |
|  - Keyed/abort-guarded multi-user state isolation (accountEpoch/Abort)  |
|  - Active Trip tracker, Preferences & Privacy controls                  |
|  - MapView (Google Maps JS API w/ structured fallback)                  |
+------------------------------------+------------------------------------+
                                     | HttpOnly cookie (hariat_sid) + JSON
=====================================v=====================================
                        TRUST BOUNDARY (Express 5 API)
===========================================================================
+-------------------------------------------------------------------------+
| TRUSTED SERVER: Express 5 + TypeScript (server/src/)                    |
|                                                                         |
|  Middleware: CORS (CLIENT_ORIGIN), 64 KB JSON cap, rate limit (60/min), |
|              CSRF Origin/Referer guard, HMAC-SHA256 session auth        |
|                                                                         |
|  REST Routes: /api/auth, /api/places (Places Text Search POI lookup),   |
|               /api/trips, /api/preferences, /api/saved-addresses,       |
|               /api/privacy, /api/health                                 |
|      |                                |                                 |
|      | mode=ai                        | mode=manual                     |
|      v                                v                                 |
|  AI Orchestrator                  Deterministic ETA Engine              |
|  - nav-orchestrator-v3            - Intl timezone + remaining stops     |
|  - 25s budget, max 6 rounds       - Editable visit durations            |
|  - Parallel read-only tools       - Reconciled leg/total km rounding    |
|    (Promise.allSettled, max 5)                                          |
|  - Server-owned confirmedSelections + MISSING_CONFIRMED_SELECTION /     |
|    DUPLICATE_ROUTE_REF guardrails                                       |
|  - Backend-derived stop rationales + <untrusted_place_data> fence       |
|      |                                |                                 |
|      v                                v                                 |
|  Dual LLM Adapter                 Dual Maps Adapter                     |
|  - fixture (St. John's clause     - fixture (local catalog + Haversine) |
|    parser, no silent drops)       - live Google Maps: Geocoding v4,     |
|  - live OpenAI (gpt-6-luna,         Places New (+/-35 km rect + 0-res   |
|    reasoning: low, store=false)     locationBias fallback), Routes v2   |
|      |                            - 1x transient retry, 7s req timeout  |
|      +---------------+----------------+                                 |
|                      v                                                  |
|  PostgreSQL 16 (least-privilege runtime role: hariat_app)               |
|  - sessions, session_place_refs, trip_drafts, trips, trip_stops,        |
|    preferences, saved_addresses, idempotency_keys,                      |
|    api_usage_counters, evaluation_events (anonymized)                   |
+----------------------+-----------------------+--------------------------+
                       |                       |
=======================v=======================v===========================
                   EXTERNAL PROVIDERS (Untrusted Data)
===========================================================================
  OpenAI Responses API                   Google Maps Platform
  - gpt-6-luna (store: false)            - Geocoding v4, Places (New),
  - reasoning: { effort: 'low' }           Routes v2 (field-masked, no UGC)
  - No raw GPS coordinates sent          - Active-origin +/-35 km viewport
```

---

## 2. Components, Runtime Modes & Storage

| Layer | Implementation | Responsibility |
|---|---|---|
| **Web Client** (`client/`) | React 19, Vite 6, TypeScript, `@googlemaps/js-api-loader` | AI planner with clarification chips, full Manual Route Form (bypasses LLM), GPS capture with manual fallback, keyed/abort-guarded multi-user state reset (`accountEpoch`, `accountSeqRef`, `accountAbortRef`), active-trip ETA & stop completion, saved addresses, and consent-gated privacy controls. |
| **API Server** (`server/src/`) | Node.js 20+ *(CI validated on Node 24 LTS)*, Express 5, TypeScript, Zod | Auth, CSRF Origin guard, rate limiting, opaque ref minting, Places Text Search POI/address lookup (`/api/places/resolve`), AI orchestration, deterministic ETA & reconciled km math, idempotent commits, and provider adapters. |
| **Maps Adapter** (`server/src/maps/`) | `FixtureMapsProvider` \| `LiveGoogleMapsProvider` | Zero-key St. John's catalog with Haversine routing (`fixture`) or live Geocoding v4 (city-aware `"Near ..."` reverse-geocode labels), Places API (New) without UGC photos/reviews (active-origin ±35 km `locationRestriction.rectangle` with 0-result `locationBias` fallback), and Routes API v2 (`DRIVE`, `TRAFFIC_UNAWARE`). Enforces `MAPS_DAILY_CALL_CAP` (`75`/service/day), 7s per-call timeout, and at most 1 retry on transient errors when >=500 ms remains. |
| **LLM Adapter** (`server/src/ai/`) | `FixtureLlmProvider` \| `LiveOpenAiProvider` | Deterministic St. John's clause parser (`fixture`) that explicitly flags unrecognized places rather than silently dropping them, or live OpenAI Responses API (`gpt-6-luna`, `/v1/responses`, `reasoning: { effort: 'low' }`, `store: false`). |
| **Live Launcher & Eval Harness** (`server/scripts/`) | `dev-live.mjs`, `run-eval-live.mjs`, `eval-live.ts`, `evalGrader.ts` | Cross-platform zero-`.env`-edit live runner (`npm run dev:live`) and opt-in 5-case evaluation harness (`npm run eval:live`, plus zero-cost `--fixture` dry-run and 10 unit tests in `server/tests/evalGrader.test.ts`). Validates live keys up front, overrides modes in the child process only, and applies `NODE_OPTIONS=--tls-max-v1.2` on Windows for live runs. |
| **Database & Container Bootstrap** (`docker-compose.yml`, `docker/postgres/init.sql`, `server/migrations/001_init.sql`) | PostgreSQL 16 (`postgres:16-alpine` on loopback `127.0.0.1:5433`; `hariat_owner` DDL, `hariat_app` runtime) | `docker-compose.yml` mounts `docker/postgres/init.sql` to idempotently provision `hariat_owner` and least-privilege `hariat_app` roles + default DML privileges. Stores `users`, `sessions`, `session_place_refs`, versioned `trip_drafts`, `trips` + `trip_stops`, allowlisted `preferences`, `saved_addresses`, `idempotency_keys`, `api_usage_counters`, and anonymized `evaluation_events`. |
| **E2E & CI Verification** (`e2e/`, `scripts/check-docs.mjs`, `.github/workflows/ci.yml`) | Playwright Chromium (`E2E-01`–`E2E-04`), Doc/Hygiene Checker, GitHub Actions (`ubuntu-latest`, Node 24 LTS) | Runs Docker Compose Postgres 16 least-privilege verification (`hariat_app` denied `CREATE TABLE`), 41 Vitest tests, 5 `eval:live -- --fixture` checks, server/client builds, 4 headless Playwright E2E smoke tests, and `scripts/check-docs.mjs` secret/path/link checks (`1m 1s` PASS). |

### Explicit `FIXTURE` vs. `LIVE` Boundary

* **`FIXTURE` mode (`npm run dev`, `MAPS_MODE=fixture`, `LLM_MODE=fixture`):** Zero-key deterministic mode designed for local verification, CI, and automated testing (**41 / 41 PASS** Vitest backend tests, **4 / 4 PASS** Playwright Chromium E2E tests, and **5 / 5 PASS** `eval:live -- --fixture` checks). `FixtureLlmProvider` parses St. John's landmarks and stop categories (`Avalon Mall`, `Village Shopping Centre`, `Memorial University`, `Harbour View Cafe`, `coffee`, `gas`, `pharmacy`) and **never silently drops unrecognized clauses** (such as `"and then to the park"` or `"stop at the hospital"`)—instead it pauses in `clarifying`, names the unrecognized clause, supports explicit drop/escape replies (`"skip the park"`, `"just Avalon Mall"`), and informs the user that open-ended places require `LIVE` mode.
* **`LIVE` mode (`npm run dev:live`, `MAPS_MODE=live`, `LLM_MODE=live`):** Handles open-ended natural-language requests via OpenAI Responses API (`gpt-6-luna`, `/v1/responses`, `reasoning: { effort: 'low' }`, `store: false`) paired with live Google Maps Geocoding v4, Places API (New), and Routes API v2.

---

## 3. Model, Prompt Strategy & Parameters

* **Provider & Model:** OpenAI Responses API (`/v1/responses`) using `gpt-6-luna` with `reasoning: { effort: 'low' }` (`LLM_MODE=live`), paired with `FixtureLlmProvider` (`LLM_MODE=fixture`) for zero-key development and testing.
* **Prompt Versioning:** Every run tags its draft response and `evaluation_events` row with `PROMPT_VERSION = 'nav-orchestrator-v3'`.
* **Privacy-Preserving Origin Context & Untrusted Fencing:**
  * GPS origins are reverse-geocoded by `formatConciseAreaLabel` (`server/src/maps/liveGoogleProvider.ts`) into a street-number-stripped, **city-aware `"Near ..."` area label** (e.g., `"Near Earth Sciences, Arctic Ave, St. John's"`). User prompts pass `{ originRef, originLabel }`, active preferences, `priorClarification` (including `originalPrompt` and `confirmedSelections`), and deadline/timezone—never raw latitude or longitude.
  * External place descriptions returned by `search_places` are stripped of nested delimiter tags and wrapped in `<untrusted_place_data>...</untrusted_place_data>`. The system prompt treats wrapped text strictly as inert descriptive data.
* **Parallel Read-Only Tool Execution (`server/src/ai/orchestrator.ts`):** Consecutive read-only lookups (`search_places`, `geocode_place`) emitted in a single turn run concurrently via `Promise.allSettled` (bounded to `MAX_PARALLEL_READ_ONLY_TOOLS = 5` per batch). Original `call_id` ordering is preserved in the replay transcript, individual lookup failures convert to structured `{ ok: false, errorCode, error }` tool outputs rather than aborting sibling lookups, and stateful tools (`compute_verified_route`, `request_clarification`, `finalize_trip_draft`) always run strictly sequentially.
* **Server-Owned Multi-Turn State & Route Guardrails:** Across clarification turns on the same `draftId`, the server accumulates an append-only, ownership-verified `confirmedSelections` list (plus `originalPrompt` and `__dest_ref__` references) inside `trip_drafts.pending_queries_json` and re-hydrates every ref before the next turn. In `compute_verified_route`, the server rejects any proposal that drops a confirmed selection (`MISSING_CONFIRMED_SELECTION`, naming the missing `refId` so the model self-corrects) or repeats a waypoint (`DUPLICATE_ROUTE_REF`).
* **Backend-Derived Stop-Selection Rationales (`deriveStopSelectionRationale` in `server/src/ai/tools.ts`):** Every stop in a verified route preview receives a deterministic server-computed rationale—`Matched saved preference (<value>)`, `Matched explicit request`, `Selected by user`, `Accessible match`, `Nearest verified match`, or `Default verified match`—so the model cannot fabricate preference matches or mislabel clarification picks as explicit prompts.
* **Accessibility Honesty:** Live Google Places API (New) `accessibilityOptions` (`wheelchairAccessibleParking` / `wheelchairAccessibleEntrance`) map to `accessible` (`Access: Accessible`), `not_accessible` (`Access: Not accessible`), or `unknown` (`Access: Unknown`). Geocoding v4 defaults to `unknown`, and `saveVerifiedPlaces` preserves an existing verified `accessible` status so address-only re-geocoding cannot downgrade a known-accessible POI (`TC-30`).

| Parameter | Value | Why |
|---|---|---|
| `model` | `gpt-6-luna` (`config.OPENAI_MODEL`) | Fast structured tool calling via `/v1/responses` |
| `reasoning` | `{ effort: 'low' }` | Reduces multi-turn live orchestration latency (~3.8s–5.1s) without sacrificing strict tool accuracy |
| `store` | `false` | Disables server-side OpenAI response retention |
| `max_output_tokens` | `800` | Caps per-turn latency and token spend |
| `maxRetries` (SDK) | `0` | Prevents silent SDK retries from burning the shared deadline |
| Turn replay | Stateless | Omits `previous_response_id`, strips server item IDs, skips reasoning items without `encrypted_content` |
| `MAX_PARALLEL_READ_ONLY_TOOLS` | `5` | Bounds concurrent `Promise.allSettled` read-only tool calls per batch |
| `MAX_TOOL_ROUNDS` | `6` | Hard ceiling on agent tool loops |
| `AI_TIMEOUT_MS` | `25000` (configurable to `10000`) | Shared deadline across all LLM + tool calls; falls back to `503 fallback_manual` on expiry |

---

## 4. Strict Tool Schemas, Local Viewport Grounding & Reference Rules

Only **5 read/drafting tools** are registered in `server/src/ai/tools.ts`. Destructive actions (deleting history, modifying preferences, confirming trips, arbitrary URLs, SQL, or shell execution) are never exposed to the model.

| Tool | Strict Inputs | Server Enforcement |
|---|---|---|
| `geocode_place` | `{ query: string }` | Calls Maps adapter; stores result in `session_place_refs` (preserving prior verified `accessible` metadata) and returns opaque `p_*` ref. Eligible for parallel read-only batching. |
| `search_places` | `{ query: string, maxResults: integer \| null }` | Caps results server-side in Zod (max 4 for AI); passes active `originCoords` as `near` for ±35 km `locationRestriction.rectangle` (with 0-result `locationBias` fallback); wraps external text in `<untrusted_place_data>`. Eligible for parallel read-only batching. |
| `compute_verified_route` | `{ originRef, stopRefs, destinationRef, deadlineUtc, timezone }` | Verifies every ref belongs to `req.authUser.id`; enforces `MISSING_CONFIRMED_SELECTION` and `DUPLICATE_ROUTE_REF` guardrails; computes route, reconciled km (`reconcileLegDistancesKm`), stop rationales, and timezone-aware ETA server-side. Sequential only. |
| `request_clarification` | `{ question, candidateRefs }` | Validates candidate ref ownership (accepts `[]` when no verified candidates exist); pauses draft in `status: "clarifying"`. Sequential only. |
| `finalize_trip_draft` | `{ originRef, destinationRef, stopRefs, summary }` | Rejected (`UNVERIFIED_ROUTE`) unless `compute_verified_route` already succeeded for the exact `(originRef, stopRefs, destinationRef)` tuple in the same run. Sequential only. |

**Local Viewport Bounding & Manual Origin POI Lookup:**
* **Hard ±35 km `locationRestriction.rectangle` (`server/src/maps/liveGoogleProvider.ts`):** Whenever `searchPlaces` receives `near` (active origin coordinates) without `biasOnly`, it sends Google Places `places:searchText` a clamped ±35 km `locationRestriction.rectangle` (`buildLocalViewportRectangle`) and **never** sends `locationBias` in the same payload (Google returns `400` if both are present). This prevents VPN exit IPs from skewing local searches out of province. If the restricted search returns `0` results (e.g., an intentional out-of-town search such as `"CN Tower Toronto"`), the adapter retries once with a soft 50 km `locationBias.circle` only (`TC-27`).
* **Places Text Search for Manual Origin POI Lookup (`server/src/routes/places.ts`):** `POST /api/places/resolve` always routes through `maps.searchPlaces` rather than address-only geocoding so named POIs/landmarks (e.g., `"Queen Elizabeth II Library"`, `"Memorial University"`) and street addresses return up to 5 real verified candidates with accessibility metadata. Before an origin is set, it uses `ST_JOHNS_DEFAULT_BIAS` with `biasOnly: true`; once an origin exists, it passes active origin coordinates to engage the hard ±35 km viewport bound (`TC-28`).

**Schema & Reference Rules:**
* All tool schemas declare `strict: true` and `additionalProperties: false` (optional fields use nullable union types listed in `required` to satisfy OpenAI's strict schema compiler). Because OpenAI's `strict: true` JSON Schema compiler rejects keywords such as `minimum`/`maximum`, those bounds are enforced server-side in `.strict()` Zod schemas (`server/src/ai/tools.ts`) and verified recursively by `TC-24`.
* Every GPS origin (`o_<8-hex>`) and candidate (`p_<8-hex>`) is scoped to `(user_id, ref_id)` in `session_place_refs` with a 2-hour TTL. Foreign, expired, or invented refs fail with `400` (`UNOWNED_PLACE_REF`).

---

## 5. REST API Surface & Examples

| Route Group | Endpoints | Notes |
|---|---|---|
| **Health** | `GET /api/health` | DB liveness + active `mapsMode` / `llmMode` |
| **Auth** | `POST /api/auth/login`, `/demo-login`, `/logout`, `GET /me` | `/demo-login` returns `403` when `NODE_ENV=production` |
| **Places** | `POST /api/places/origin-gps`, `POST /api/places/resolve` | Rejects GPS `accuracyM > 150` (`422`), reverse-geocodes city-aware `"Near ..."` labels; `/resolve` uses Places Text Search for POIs & addresses |
| **Trips** | `POST /api/trips/plan`, `/confirm`, `GET /active`, `/history`, `DELETE /history/:id`, `POST /:id/stops/:stopId/complete`, `/:id/location`, `/:id/complete`, `/:id/cancel` | `plan` writes versioned `trip_drafts`; `confirm` commits atomically; `/:id/location` runs off-route (`>75m`) recalculation |
| **Memory** | `GET /api/preferences`, `PUT /api/preferences/:key`, `DELETE /api/preferences/:key` | Requires `consentConfirmed: true` + 3-key allowlist |
| **Addresses** | `GET /api/saved-addresses`, `POST /`, `POST /:id/to-ref`, `DELETE /:id` | Only accepts verified owned `placeRef` |
| **Privacy** | `GET /api/privacy/summary`, `DELETE /api/privacy/data` | Requires `{ confirmDelete: true }` (`422` otherwise) |

### Example: Plan -> Clarify -> Confirm

```http
POST /api/trips/plan
Content-Type: application/json

{
  "mode": "ai",
  "originRef": "o_7a91c4e2",
  "prompt": "Take me to the mall with a coffee stop",
  "timezone": "America/St_Johns"
}
```

```json
{
  "draft": "7f6b3c10-4c92-4d3f-9b2a-2d8f0c3a4104",
  "version": 1,
  "mode": "ai",
  "status": "clarifying",
  "promptVersion": "nav-orchestrator-v3",
  "question": "Which mall would you like to visit?",
  "candidateRefs": [
    { "refId": "p_31f8a201", "label": "Avalon Mall", "accessibilityStatus": "accessible" },
    { "refId": "p_9c42e110", "label": "Village Shopping Centre", "accessibilityStatus": "unknown" }
  ]
}
```

```http
POST /api/trips/confirm
Content-Type: application/json
Idempotency-Key: confirm-d104-v2-a91f

{
  "draft": "7f6b3c10-4c92-4d3f-9b2a-2d8f0c3a4104",
  "version": 2,
  "confirmed": true,
  "historyOptIn": false
}
```

**Commit Guarantees (`POST /api/trips/confirm`):** Runs inside one PostgreSQL transaction with `pg_advisory_xact_lock(hashtext(userId:trip_confirm:idemKey))`, checks `idempotency_keys` before draft state, and locks `trip_drafts FOR UPDATE`. Identical retries replay the original `201` trip ID; reusing a key with a changed body returns `409`; stale or already-confirmed draft versions return `409`; expired drafts return `410`.

**Timeout Degradation (`POST /api/trips/plan`):** When the AI deadline expires, the server aborts the in-flight request and returns `503` with `{ "status": "fallback_manual", "fallbackToManual": true, "code": "AI_TIMEOUT", "preservedOriginRef": "o_7a91c4e2" }`. Upstream Maps failures propagate separately as `MapsError` (`502`/`503`) so the client distinguishes AI outages from mapping outages.

---

## 6. Auth & Trust Assumptions

* **Password Hashing:** `crypto.scryptSync` with per-user 16-byte random salt and `crypto.timingSafeEqual`.
* **Session Cookies:** 256-bit random session token in `hariat_sid` (`HttpOnly`, `SameSite=Lax`, `Secure` in production); PostgreSQL `sessions` stores only the HMAC-SHA256 `token_hash` (24-hour TTL). Logout deletes the row immediately.
* **CSRF Protection:** Non-safe methods (`POST`, `PUT`, `DELETE`, `PATCH`) on `/api/*` must match `config.CLIENT_ORIGIN` on `Origin` (or fallback `Referer`), otherwise `403`.
* **Row-Level & Client-State Isolation:** Every query on user tables scopes strictly by `user_id = req.authUser.id`. On the client (`client/src/App.tsx`), switching accounts or logging out aborts all in-flight fetches (`accountAbortRef`), increments `accountSeqRef`/`accountEpoch`, clears workspace state, and remounts user-scoped tabs via React keys (`${user?.id ?? 'anon'}-${accountEpoch}`)—verified end-to-end in headless Chromium by `E2E-02` and `E2E-04` (`e2e/tests/smoke.spec.ts`).
* **Least-Privilege DB & CI Enforcement:** `docker-compose.yml` + `docker/postgres/init.sql` provisions `hariat_owner` (DDL) and `hariat_app` (DML-only runtime) on loopback `127.0.0.1:5433`, and `.github/workflows/ci.yml` actively probes that `hariat_app` is denied `CREATE TABLE` alongside running `scripts/check-docs.mjs` for doc/secret/path hygiene.
* **Deployment Assumptions:** Single trusted origin (`CLIENT_ORIGIN`), HTTPS terminated in front of Express in production, and demo login disabled in production (`NODE_ENV=production`).

---

## 7. Measured Live Latency & Cost

Tested against local PostgreSQL 16 + live Google Maps Platform (`geocoding_v4`, `places_new`, `compute_routes`) + live OpenAI Responses API (`gpt-6-luna`, `store: false`).

| Run | Configuration | Measured Result |
|---|---|---|
| **Live 3-Stop Multi-Turn Flow (Dec 24, 2026)** | `npm run dev:live`, `nav-orchestrator-v3`, `gpt-6-luna` (`reasoning: { effort: 'low' }`), active out-of-province VPN | **5 sequential live calls**: `turns=2` per call, **3.76s–5.10s** (avg **4.20s**), **0** timeouts, **0** out-of-province leaks; complete 3-stop route (`Village Shopping Centre -> Estee Cafe Restaurant -> Kenny's Pond Park`, **14.4 km**) + opt-in history verified |
| **Live E2E Multi-Stop Clarification Baseline (Dec 21, 2026)** | `nav-orchestrator-v1`, `AI_TIMEOUT_MS=25000` | HTTP `200`, `status: "clarifying"` — **6.46s** (`6,460 ms` orchestrator / `6,481 ms` wall); **1,975** input / **329** output tokens — **~$0.00036/plan** (`$0.000362 USD`) |
| **Live 10s Timeout Check (Dec 21, 2026)** | `AI_TIMEOUT_MS=10000` on multi-round live request | Aborted at **10.0s** (`10,003 ms`) -> HTTP `503` `fallback_manual` (`preservedOriginRef` kept) |

---

## 8. Known v1 Limits & v2 Polish Items

* **Read-time expiry checks only:** Expired rows in `sessions`, `session_place_refs`, `trip_drafts`, `saved_addresses`, `trips`, and `idempotency_keys` are filtered on reads (`expires_at > NOW()`), so physical disk cleanup still needs a scheduled background SQL sweeper.
* **In-memory rate limiting:** `express-rate-limit` (60 req/min on `/api`) uses an in-memory store; horizontal scaling requires moving it to Redis.
* **Traffic-unaware live routing:** Live Routes API v2 currently requests `TRAFFIC_UNAWARE` durations to stay within free/low-tier API budgets.
* **25s default AI deadline:** Kept at `25000 ms` as a safety margin even though `nav-orchestrator-v3` averages `4.20s` live; teams needing a strict 10s SLA can lower `AI_TIMEOUT_MS=10000` in `.env`.
* **One-time schema migration & seeding:** `docker-compose.yml` mounts `docker/postgres/init.sql` to auto-provision `hariat_owner` / `hariat_app` roles on loopback port `5433` (verified in CI), while applying `server/migrations/001_init.sql` and running `npm run seed` remain explicit setup steps. On Windows behind an active out-of-province VPN, use `npm run dev:live` or `npm run eval:live`, which automatically apply `NODE_OPTIONS=--tls-max-v1.2`.
* **v2 UX & Architecture Polish:**
  * Live Places Autocomplete dropdowns on manual origin, stop, and destination search inputs.
  * SSE streaming for incremental planning status, TanStack Query for client server-state caching, and React Testing Library component tests.
  * Clearer wheelchair badge copy (making it explicit in the UI that `Access: Accessible` / `Access: Unknown` reflects Google Places `accessibilityOptions` wheelchair parking/entrance metadata).
  * Server-side non-empty `candidateRefs` enforcement on `request_clarification` whenever verified candidates already exist for the ambiguous slot.

---

## 9. v2 Extensibility & Capability Roadmap (A–J)

**v2 Extensibility:** Deferred capabilities **B–H** plug directly into the existing Express route layer, `ORCHESTRATOR_TOOLS` registry (`server/src/ai/tools.ts`), and provider-adapter interfaces (`server/src/maps/`, `server/src/ai/`) without relaxing the server trust boundary. New read/analysis tools (e.g., constraint scoring, traffic/disruption lookup, vision extraction, local RAG notes) return Zod-validated payloads wrapped in `<untrusted_place_data>` where external text is involved, operate exclusively on server-minted `originRef`/`placeRef` tokens, and still funnel every state-changing trip commit through versioned `trip_drafts` and idempotent `POST /api/trips/confirm`.

> **Priority Note:** `P0`/`P1`/`P2` tiers reflect real-world user impact and trust dependencies, while letters **A–J** map to the assessment's capability list.

| Priority | Capability | Status | Integration Point (Express + PostgreSQL + AI Orchestrator) |
|---|---|---|---|
| **P0** *(Core MVP — Shipped)* | **A · Agentic Trip-Planning Orchestrator** | `implemented` | `server/src/ai/orchestrator.ts` and `server/src/ai/tools.ts` behind `POST /api/trips/plan` and `POST /api/trips/confirm` (`nav-orchestrator-v3`, strict 5-tool registry, parallel read-only tools, opaque `session_place_refs`, ±35 km viewport bounds, multi-turn `confirmedSelections` + guardrails, versioned `trip_drafts`, idempotent commits, and manual route form fallback). |
| **P0** *(Core MVP — Shipped)* | **D · Persistent, Privacy-Aware Trip Memory** | `implemented` | `/api/preferences` (consent-gated 3-key allowlist), `/api/saved-addresses`, `/api/privacy/summary`, `DELETE /api/privacy/data` (`confirmDelete: true`), keyed/abort-guarded multi-user UI isolation, and opt-in `historyOptIn` trip storage scoped to `user_id` in PostgreSQL. |
| **P0** *(Core MVP — Shipped)* | **I · Evaluation & Regression Harness — core** | `partial` *(`evaluation_events`, 41 Vitest tests, 4 Playwright E2E, opt-in `eval:live` & CI shipped; scheduled budget-capped live evals deferred)* | `server/src/ai/orchestrator.ts` logs phase timing and anonymized latency, outcome, tokens, and cost to `evaluation_events`, paired with `server/tests/regression.test.ts` (`TC-01`–`TC-31`), `server/tests/evalGrader.test.ts` (`10` unit tests), `e2e/tests/smoke.spec.ts` (`E2E-01`–`E2E-04`), `server/scripts/eval-live.ts` (`EVAL-01`–`EVAL-05`, `--fixture` dry-run in CI), `scripts/check-docs.mjs`, and `.github/workflows/ci.yml`; v2+ adds scheduled/automated live LLM evals with budget caps and React Testing Library component tests. |
| **P0** *(Core MVP — Shipped)* | **J · Security & Prompt-Injection Defense — core** | `implemented` *(core auth, CSRF, DB & browser isolation, tool allowlist, prompt-injection defense, CI least-privilege & secret hygiene; ops hardening deferred)* | Enforced across `server/src/app.ts`, `server/src/auth/session.ts`, `server/src/ai/tools.ts`, `client/src/App.tsx` (verified by `E2E-02`/`E2E-04`), `<untrusted_place_data>` fencing, least-privilege `hariat_app` queries (`docker/postgres/init.sql`, verified in `.github/workflows/ci.yml`), and `scripts/check-docs.mjs`; v2+ moves rate limiting to Redis and adds a scheduled `expires_at <= NOW()` SQL sweeper. |
| **P1** *(Highest-Impact Next — v2.0)* | **B · Constraint-Solving & Route Optimization** | `design-only` *(v1 has deadline slack/past-deadline flags & stored `avoidTolls`)* | Deterministic scorer (`server/src/services/constraints.ts`) invoked inside `compute_verified_route` (`server/src/ai/tools.ts`) and `POST /api/trips/plan` to evaluate opening hours, strict accessibility/toll rules, and stop order before writing `trip_drafts`. |
| **P1** *(Highest-Impact Next — v2.0)* | **F · Proactive Disruption Intelligence** | `design-only` *(transient Maps retry verified in fixture mode)* | Server-side disruption adapter (`server/src/maps/`) polled from `GET /api/trips/active` or `/api/trips/:id/reroute`, writing a new versioned `trip_drafts` proposal that requires explicit confirmation before mutating `trips`. |
| **P2** *(Differentiators — v2.1+)* | **C · Real-Time Voice Agent** | `design-only` | Client STT/TTS wrapper in `client/src/` posting transcripts to `POST /api/trips/plan` and speaking returned `question`/`summary` text; trip activation still requires `POST /api/trips/confirm` with `Idempotency-Key`. |
| **P2** *(Differentiators — v2.1+)* | **E · Predictive ETA Ranges** | `design-only` *(fixture uses Haversine; live uses `TRAFFIC_UNAWARE`)* | `LiveGoogleMapsProvider` (`server/src/maps/liveGoogleProvider.ts`) switches Routes v2 to traffic-aware routing; `server/src/services/eta.ts` applies anonymized calibration offsets from PostgreSQL while keeping ETA math out of the LLM. |
| **P2** *(Differentiators — v2.1+)* | **G · Multimodal Scene Understanding** | `design-only` | Authenticated upload route (`POST /api/places/sign-check`) with strict MIME/size caps calling a server-side vision adapter whose Zod-validated output is wrapped in `<untrusted_place_data>` for `server/src/ai/orchestrator.ts`. |
| **P2** *(Differentiators — v2.1+)* | **H · Retrieval-Augmented Local Knowledge** | `design-only` | Read-only `search_local_notes` tool added to `server/src/ai/tools.ts`, querying a PostgreSQL full-text/`pgvector` table under `hariat_app` and wrapping returned snippets in `<untrusted_place_data>`. |
