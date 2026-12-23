# Architecture — Nav AI Planner (`nav-ai-planner`)

**Nav AI Planner (`nav-ai-planner`)** splits untrusted browser input and LLM tool proposals from a trusted Express + PostgreSQL server boundary. The server owns authentication, place-reference resolution, route/ETA math, idempotent writes, and all outbound API calls so the model can never invent places, coordinates, or travel times.

---

## 1. System & Trust-Boundary Diagram

```text
+-------------------------------------------------------------------------+
| UNTRUSTED CLIENT: Browser (React 19 + Vite 6 + TypeScript)              |
|  - Planner UI (AI chat + Manual Route Form fallback)                    |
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
|  REST Routes: /api/auth, /api/places, /api/trips, /api/preferences,     |
|               /api/saved-addresses, /api/privacy, /api/health           |
|      |                                |                                 |
|      | mode=ai                        | mode=manual                     |
|      v                                v                                 |
|  AI Orchestrator                  Deterministic ETA Engine              |
|  - nav-orchestrator-v1            - Intl timezone + remaining stops     |
|  - 25s budget, max 6 rounds       - Editable visit durations            |
|  - Strict 5-tool registry + Zod                                         |
|  - <untrusted_place_data> fence                                         |
|      |                                |                                 |
|      v                                v                                 |
|  Dual LLM Adapter                 Dual Maps Adapter                     |
|  - fixture | live OpenAI          - fixture | live Google Maps          |
|    (gpt-6-luna, store=false)      - 1x transient retry, 7s req timeout  |
|      |                                |                                 |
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
  - No raw GPS coordinates sent            Routes v2 (field-masked, no UGC)
```

---

## 2. Components & Storage

| Layer | Implementation | Responsibility |
|---|---|---|
| **Web Client** (`client/`) | React 19, Vite 6, TypeScript, `@googlemaps/js-api-loader` | AI planner with clarification chips, full Manual Route Form (bypasses LLM), GPS capture with manual fallback, active-trip ETA & stop completion, saved addresses, and consent-gated privacy controls. |
| **API Server** (`server/src/`) | Node.js 20+, Express 5, TypeScript, Zod | Auth, CSRF Origin guard, rate limiting, opaque ref minting, AI orchestration, deterministic ETA math, idempotent commits, and provider adapters. |
| **Maps Adapter** (`server/src/maps/`) | `FixtureMapsProvider` \| `LiveGoogleMapsProvider` | Zero-key St. John's catalog with Haversine routing (`fixture`) or live Geocoding v4, Places API (New) without UGC photos/reviews, and Routes API v2 (`DRIVE`, `TRAFFIC_UNAWARE`). Enforces `MAPS_DAILY_CALL_CAP` (`75`/service/day), 7s per-call timeout, and at most 1 retry on transient errors when >=500 ms remains. |
| **LLM Adapter** (`server/src/ai/`) | `FixtureLlmProvider` \| `LiveOpenAiProvider` | Deterministic multi-round tool simulator (`fixture`) or live OpenAI Responses API (`gpt-6-luna`). |
| **Database** (`server/migrations/001_init.sql`) | PostgreSQL 16 (`hariat_owner` DDL, `hariat_app` runtime) | Stores `users`, `sessions`, `session_place_refs`, versioned `trip_drafts`, `trips` + `trip_stops`, allowlisted `preferences`, `saved_addresses`, `idempotency_keys`, `api_usage_counters`, and anonymized `evaluation_events`. |

---

## 3. Model, Prompt Strategy & Parameters

* **Provider & Model:** OpenAI Responses API using `gpt-6-luna` (`LLM_MODE=live`), paired with `FixtureLlmProvider` (`LLM_MODE=fixture`) for zero-key development and CI.
* **Prompt Versioning:** Every run tags its draft response and `evaluation_events` row with `PROMPT_VERSION = 'nav-orchestrator-v1'`.
* **Context Minimization & Isolation:**
  * User prompts pass `{ originRef, originLabel }` (e.g., `"Near Earth Sciences, Arctic Ave"`), active preferences, and deadline/timezone—never raw latitude or longitude.
  * External place descriptions returned by `search_places` are stripped of nested delimiter tags and wrapped in `<untrusted_place_data>...</untrusted_place_data>`. The system prompt treats wrapped text strictly as inert descriptive data.
* **Accessibility Honesty:** Live Places `wheelchairAccessibleParking` / `wheelchairAccessibleEntrance` map to `accessible`, `not_accessible`, or `unknown` (Geocoding v4 defaults to `unknown`). The prompt and UI never guess missing accessibility facts.

| Parameter | Value | Why |
|---|---|---|
| `model` | `gpt-6-luna` (`config.OPENAI_MODEL`) | Fast structured tool calling via Responses API |
| `store` | `false` | Disables server-side OpenAI response retention |
| `max_output_tokens` | `800` | Caps per-turn latency and token spend |
| `maxRetries` (SDK) | `0` | Prevents silent SDK retries from burning the shared deadline |
| Turn replay | Stateless | Omits `previous_response_id`, strips server item IDs, skips reasoning items without `encrypted_content` |
| `MAX_TOOL_ROUNDS` | `6` | Hard ceiling on agent tool loops |
| `AI_TIMEOUT_MS` | `25000` (configurable to `10000`) | Shared deadline across all LLM + tool calls; falls back to `503 fallback_manual` on expiry |

---

## 4. Strict Tool Schemas & Grounding

Only **5 read/drafting tools** are registered in `server/src/ai/tools.ts`. Destructive actions (deleting history, modifying preferences, confirming trips, arbitrary URLs, SQL, or shell execution) are never exposed to the model.

| Tool | Strict Inputs | Server Enforcement |
|---|---|---|
| `geocode_place` | `{ query: string }` | Calls Maps adapter; stores result in `session_place_refs` and returns opaque `p_*` ref. |
| `search_places` | `{ query: string, maxResults: integer \| null }` | Caps results server-side in Zod; wraps external text in `<untrusted_place_data>`. |
| `compute_verified_route` | `{ originRef, stopRefs, destinationRef, deadlineUtc, timezone }` | Verifies every ref belongs to `req.authUser.id`; computes route via Maps adapter and timezone-aware ETA server-side. |
| `request_clarification` | `{ question, candidateRefs }` | Validates candidate ref ownership; pauses draft in `status: "clarifying"`. |
| `finalize_trip_draft` | `{ originRef, destinationRef, stopRefs, summary }` | Rejected (`UNVERIFIED_ROUTE`) unless `compute_verified_route` already succeeded for the exact `(originRef, stopRefs, destinationRef)` tuple in the same run. |

**Schema & Reference Rules:**
* All tool schemas declare `strict: true` and `additionalProperties: false` (optional fields use nullable union types listed in `required` to satisfy OpenAI's strict schema compiler). Because OpenAI's `strict: true` JSON Schema compiler rejects numeric `minimum`/`maximum` bounds (e.g., `search_places.maxResults` 1–5), those numeric bounds are enforced server-side in `.strict()` Zod schemas (`server/src/ai/tools.ts`).
* Every GPS origin (`o_<8-hex>`) and candidate (`p_<8-hex>`) is scoped to `(user_id, ref_id)` in `session_place_refs` with a 2-hour TTL. Foreign, expired, or invented refs fail with `400` (`UNOWNED_PLACE_REF`).

---

## 5. REST API Surface & Examples

| Route Group | Endpoints | Notes |
|---|---|---|
| **Health** | `GET /api/health` | DB liveness + active `mapsMode` / `llmMode` |
| **Auth** | `POST /api/auth/login`, `/demo-login`, `/logout`, `GET /me` | `/demo-login` returns `403` when `NODE_ENV=production` |
| **Places** | `POST /api/places/origin-gps`, `POST /api/places/resolve` | Rejects GPS `accuracyM > 150` (`422`); mints opaque refs |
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
  "promptVersion": "nav-orchestrator-v1",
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
* **Row-Level Isolation:** Every query on user tables scopes strictly by `user_id = req.authUser.id`.
* **Deployment Assumptions:** Single trusted origin (`CLIENT_ORIGIN`), HTTPS terminated in front of Express in production, and demo login disabled in production (`NODE_ENV=production`).

---

## 7. Measured Live Latency & Cost (Dec 21, 2026)

Tested against local PostgreSQL 16 + live Google Maps Platform (`geocoding_v4`, `places_new`) + live OpenAI Responses API (`gpt-6-luna`, `store: false`, `nav-orchestrator-v1`). Headline live benchmarks: **6.46s** orchestrator latency, **~$0.00036/plan**, and clean **10.0s** timeout fallback to manual planning.

| Run | Configuration | Measured Result |
|---|---|---|
| **Live E2E Multi-Stop Clarification** | `MAPS_MODE=live`, `LLM_MODE=live`, `AI_TIMEOUT_MS=25000` | HTTP `200`, `status: "clarifying"` — **6.46s** (`6,460 ms` orchestrator / `6,481 ms` wall) |
| **Token Usage & Estimated Cost** | `gpt-6-luna` (`(in * 0.1 + out * 0.5) / 1_000_000`) | **1,975** input / **329** output tokens — **~$0.00036/plan** (`$0.000362 USD`) |
| **Live 10s Timeout Check** | `AI_TIMEOUT_MS=10000` on multi-round live request | Aborted at **10.0s** (`10,003 ms`) -> HTTP `503` `fallback_manual` (`preservedOriginRef` kept) |

---

## 8. Known v1 Limits & Weaknesses

* **Read-time expiry checks only:** Expired rows in `sessions`, `session_place_refs`, `trip_drafts`, `saved_addresses`, `trips`, and `idempotency_keys` are filtered on reads (`expires_at > NOW()`), so physical disk cleanup still needs a scheduled background SQL sweeper.
* **In-memory rate limiting:** `express-rate-limit` (60 req/min on `/api`) uses an in-memory store; horizontal scaling requires moving it to Redis.
* **Traffic-unaware live routing:** Live Routes API v2 currently requests `TRAFFIC_UNAWARE` durations to stay within free/low-tier API budgets.
* **25s default AI deadline:** Raised from `10000 ms` to avoid aborting real multi-turn tool calls; teams needing a strict 10s SLA must lower `AI_TIMEOUT_MS` in `.env` and accept more manual fallbacks.
* **Manual `hariat_app` DB role setup & Windows TLS 1.3 note:** Creating the `hariat_owner` / `hariat_app` PostgreSQL roles and running `server/migrations/001_init.sql` is currently a manual one-time setup (`docker-compose.yml` boots Postgres 16 without an auto-init script yet). On Windows hosts with certain local VPN/virtual network adapters, Node's TLS 1.3 handshake to `api.openai.com` can stall; launch live runs with `NODE_OPTIONS=--tls-max-v1.2` rather than downgrading TLS in application code.

---

## 9. v2 Extensibility & Capability Roadmap (A–J)

**v2 Extensibility:** Deferred capabilities **B–H** plug directly into the existing Express route layer, `ORCHESTRATOR_TOOLS` registry (`server/src/ai/tools.ts`), and provider-adapter interfaces (`server/src/maps/`, `server/src/ai/`) without relaxing the server trust boundary. New read/analysis tools (e.g., constraint scoring, traffic/disruption lookup, vision extraction, local RAG notes) return Zod-validated payloads wrapped in `<untrusted_place_data>` where external text is involved, operate exclusively on server-minted `originRef`/`placeRef` tokens, and still funnel every state-changing trip commit through versioned `trip_drafts` and idempotent `POST /api/trips/confirm`.

> **Priority Note:** `P0`/`P1`/`P2` tiers reflect real-world user impact and trust dependencies, while letters **A–J** map to the assessment's capability list.

| Priority | Capability | Status | Integration Point (Express + PostgreSQL + AI Orchestrator) |
|---|---|---|---|
| **P0** *(Core MVP — Shipped)* | **A · Agentic Trip-Planning Orchestrator** | `implemented` | `server/src/ai/orchestrator.ts` and `server/src/ai/tools.ts` behind `POST /api/trips/plan` and `POST /api/trips/confirm` (`nav-orchestrator-v1`, strict 5-tool registry, opaque `session_place_refs`, versioned `trip_drafts`, idempotent commits, and manual route form fallback). |
| **P0** *(Core MVP — Shipped)* | **D · Persistent, Privacy-Aware Trip Memory** | `implemented` | `/api/preferences` (consent-gated 3-key allowlist), `/api/saved-addresses`, `/api/privacy/summary`, `DELETE /api/privacy/data` (`confirmDelete: true`), and opt-in `historyOptIn` trip storage scoped to `user_id` in PostgreSQL. |
| **P0** *(Core MVP — Shipped)* | **I · Evaluation & Regression Harness — core** | `partial` *(`evaluation_events` + 16-test suite shipped; offline CLI benchmark deferred)* | `server/src/ai/orchestrator.ts` already logs anonymized latency, outcome, tokens, and cost to `evaluation_events`, paired with `server/tests/regression.test.ts`; v2+ adds an offline CLI runner comparing `PROMPT_VERSION` revisions against golden fixtures. |
| **P0** *(Core MVP — Shipped)* | **J · Security & Prompt-Injection Defense — core** | `implemented` *(core auth, CSRF, isolation, tool allowlist, prompt-injection defense; ops hardening deferred)* | Enforced across `server/src/app.ts`, `server/src/auth/session.ts`, `server/src/ai/tools.ts`, `<untrusted_place_data>` fencing, and least-privilege `hariat_app` queries; v2+ moves rate limiting to Redis and adds a scheduled `expires_at <= NOW()` SQL sweeper. |
| **P1** *(Highest-Impact Next — v2.0)* | **B · Constraint-Solving & Route Optimization** | `design-only` *(v1 has basic deadline slack & `avoidTolls`)* | Deterministic scorer (`server/src/services/constraints.ts`) invoked inside `compute_verified_route` (`server/src/ai/tools.ts`) and `POST /api/trips/plan` to evaluate opening hours, strict accessibility/toll rules, and stop order before writing `trip_drafts`. |
| **P1** *(Highest-Impact Next — v2.0)* | **F · Proactive Disruption Intelligence** | `design-only` *(transient Maps retry verified in fixture mode)* | Server-side disruption adapter (`server/src/maps/`) polled from `GET /api/trips/active` or `/api/trips/:id/reroute`, writing a new versioned `trip_drafts` proposal that requires explicit confirmation before mutating `trips`. |
| **P2** *(Differentiators — v2.1+)* | **C · Real-Time Voice Agent** | `design-only` | Client STT/TTS wrapper in `client/src/` posting transcripts to `POST /api/trips/plan` and speaking returned `question`/`summary` text; trip activation still requires `POST /api/trips/confirm` with `Idempotency-Key`. |
| **P2** *(Differentiators — v2.1+)* | **E · Predictive ETA Ranges** | `design-only` *(fixture uses Haversine; live uses `TRAFFIC_UNAWARE`)* | `LiveGoogleMapsProvider` (`server/src/maps/liveGoogleProvider.ts`) switches Routes v2 to traffic-aware routing; `server/src/services/eta.ts` applies anonymized calibration offsets from PostgreSQL while keeping ETA math out of the LLM. |
| **P2** *(Differentiators — v2.1+)* | **G · Multimodal Scene Understanding** | `design-only` | Authenticated upload route (`POST /api/places/sign-check`) with strict MIME/size caps calling a server-side vision adapter whose Zod-validated output is wrapped in `<untrusted_place_data>` for `server/src/ai/orchestrator.ts`. |
| **P2** *(Differentiators — v2.1+)* | **H · Retrieval-Augmented Local Knowledge** | `design-only` | Read-only `search_local_notes` tool added to `server/src/ai/tools.ts`, querying a PostgreSQL full-text/`pgvector` table under `hariat_app` and wrapping returned snippets in `<untrusted_place_data>`. |
