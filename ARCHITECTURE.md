# System Architecture — Hariat Nav AI

## Overview

Hariat Nav AI separates untrusted browser inputs and model tool proposals from a trusted Express/PostgreSQL server boundary. The server exclusively owns authentication, place reference resolution, route/ETA arithmetic, idempotent writes, and outbound provider adapters.

```mermaid
flowchart TD
  subgraph Client["Browser (React 19 + Vite + TypeScript)"]
    UI["Planner UI (AI + Manual), Active Trip, Preferences & Privacy"]
    Map["MapView (Google Maps JS API / Fallback)"]
  end

  subgraph Server["Express 5 + TypeScript (Trusted Boundary)"]
    MW["CORS, 64KB JSON, Rate Limit (60/min), CSRF Origin Guard"]
    Auth["Session Auth (hariat_sid HMAC-SHA256)"]
    Routes["REST Routes (/auth, /places, /trips, /preferences, /saved-addresses, /privacy)"]
    Orch["AI Orchestrator (nav-orchestrator-v1, 25s budget, max 6 rounds)"]
    Tools["Strict Tool Registry (5 tools + Zod validation + Ref ownership)"]
    ETA["Deterministic ETA Engine (Intl timezone + remaining stops)"]
    MapsAdapter["Dual Maps Adapter (Fixture | Live Google + 1x transient retry)"]
    LlmAdapter["Dual LLM Adapter (Fixture | OpenAI Responses API)"]

    MW --> Auth --> Routes
    Routes -->|mode=ai| Orch
    Routes -->|mode=manual| MapsAdapter
    Routes --> ETA
    Orch --> LlmAdapter
    Orch --> Tools
    Tools --> MapsAdapter
    Tools --> ETA
  end

  UI <-->|HttpOnly cookie + JSON| MW
  UI --> Map
  MapsAdapter <-->|Geocoding v4 / Places New / Routes v2| Google["Google Maps Platform"]
  LlmAdapter <-->|Responses API store=false| OpenAI["OpenAI (gpt-6-luna)"]
  Routes --> DB[("PostgreSQL 16 (hariat_app least-privilege role)")]
  Tools --> DB
  Orch -->|Anonymized telemetry| DB
```

## Components

### 1. Client (`client/`)
- **Stack**: React 19, Vite 6, TypeScript, `@googlemaps/js-api-loader`.
- **Views**:
  - **Plan tab**: Supports GPS origin capture (with automatic manual origin fallback on permission denial or coarse GPS), AI natural-language planning with multi-turn clarification chips, and a full **Manual Route Form** that bypasses the LLM entirely.
  - **Route Preview & Active Trip**: Displays legs, distance, editable visit-time stops, accessibility badges, deadline slack, explicit confirmation with opt-in history toggle, and stop completion with live remaining-stop ETA updates.
  - **History & Saved Addresses tab**: Manages TTL-scoped saved addresses and opted-in trip history.
  - **Preferences & Privacy tab**: Explicit consent-gated preference editor, storage summary, and confirmed personal-data purge.
  - **MapView**: Renders color-coded SVG pin markers (`S`, `1..N`, `D`) and decoded route polylines via Google Maps JS API, degrading to a structured route status fallback when `VITE_GOOGLE_MAPS_JS_KEY` is absent or rejected.

### 2. REST API (`server/src/app.ts` & `server/src/routes/`)
- Middleware stack: `x-powered-by` disabled, `cors({ origin: CLIENT_ORIGIN, credentials: true })`, `express.json({ limit: '64kb' })`, `cookie-parser`, `express-rate-limit` (60 req/min on `/api`), and `csrfOriginCheck`.
- Endpoints:
  - `GET /api/health` — DB liveness and active `mapsMode` / `llmMode`.
  - `/api/auth`: `POST /login`, `POST /demo-login` (disabled in production), `POST /logout`, `GET /me`.
  - `/api/places`: `POST /origin-gps` (accuracy filter + reverse geocode), `POST /resolve` (`geocode` or `search`).
  - `/api/trips`: `POST /plan` (`ai` or `manual`), `POST /confirm`, `GET /active`, `GET /history`, `DELETE /history/:id`, `POST /:id/stops/:stopId/complete`, `POST /:id/complete`, `POST /:id/cancel`.
  - `/api/preferences`: `GET /`, `PUT /:key`, `DELETE /:key`.
  - `/api/saved-addresses`: `GET /`, `POST /`, `POST /:id/to-ref`, `DELETE /:id`.
  - `/api/privacy`: `GET /summary`, `DELETE /data`.

### 3. PostgreSQL 16 Storage (`server/migrations/001_init.sql`)
- **Role separation**: Schema DDL runs as `hariat_owner`; application runtime connects as least-privilege role `hariat_app`.
- **Tables**:
  - `users`, `sessions` (HMAC-SHA256 `token_hash`, 24h TTL).
  - `session_place_refs` (user-scoped opaque refs `o_*`/`p_*`, 2h TTL).
  - `trip_drafts` (versioned AI/manual previews and clarification state, 30-min TTL).
  - `trips` + `trip_stops` (confirmed trips, version counter, opt-in history flag + 30-day TTL).
  - `preferences` (PK `(user_id, key)`, DB `CHECK` allowlist, `consent_given_at`).
  - `saved_addresses` (verified coordinates, explicit `expires_at`).
  - `idempotency_keys` (PK `(user_id, operation, idem_key)`, SHA-256 `request_hash`, 24h replay cache).
  - `evaluation_events` (strictly anonymized: no `user_id`, no coordinates, no raw prompt text).
  - `api_usage_counters` (persistent daily per-service quota tracking across restarts).

### 4. Dual Maps Adapter (`server/src/maps/`)
- **`FixtureMapsProvider`** (`MAPS_MODE=fixture`): Deterministic St. John's, NL catalog (including an ambiguous mall pair, `unknown` accessibility POIs, and a prompt-injection POI), Haversine road-factor routing with encoded polylines, and an armable one-shot transient failure hook (`simulateTransientRouteFailure`, fixture-only).
- **`LiveGoogleMapsProvider`** (`MAPS_MODE=live`):
  - **Geocoding API v4** (`GET /v4/geocode/address/...` and `GET /v4/geocode/location/...`) with explicit `X-Goog-FieldMask`.
  - **Places API (New)** (`POST /v1/places:searchText`) with field mask `places.id,places.displayName,places.formattedAddress,places.location,places.accessibilityOptions` (strictly omitting UGC photos/reviews).
  - **Routes API v2** (`POST /directions/v2:computeRoutes`, `DRIVE`, `TRAFFIC_UNAWARE`) returning distance, duration, legs, and encoded polyline.
  - **Resilience & spend guard**: Atomic `api_usage_counters` quota reservation capped at `MAPS_DAILY_CALL_CAP` (default `75`/service/day), 7-second per-request `AbortSignal.timeout`, and `withSingleTransientRetry` (at most 1 retry for retryable `TRANSIENT` errors when ≥500 ms remains in the budget).

### 5. AI Orchestrator (`server/src/ai/`)
- **`LiveOpenAiProvider`** (`LLM_MODE=live`): Calls OpenAI Responses API (`config.OPENAI_MODEL`, default `gpt-6-luna`) with `store: false`, `max_output_tokens: 800`, `maxRetries: 0`, and stateless turn replay (omits `previous_response_id`, strips server-only item IDs, and skips reasoning items lacking `encrypted_content`).
- **`FixtureLlmProvider`** (`LLM_MODE=fixture`): Deterministic multi-round tool-calling simulator supporting ambiguity clarification, preference application/override, and `__SIMULATE_TIMEOUT__` testing.
- **Prompt versioning**: `PROMPT_VERSION = 'nav-orchestrator-v1'` is attached to every draft response and `evaluation_events` row.

## Core Engineering Decisions & Trade-Offs

### 1. Opaque Server-Minted `placeRef` / `originRef` Tokens
- **Design**: Every GPS origin (`o_<8-hex>`) and geocoded/searched candidate (`p_<8-hex>`) is stored in `session_place_refs` keyed by `(user_id, ref_id)` with a 2-hour TTL. Tool responses and LLM user context expose only opaque `refId`, label, formatted address, and accessibility status—never raw latitude/longitude.
- **Why**: Prevents the LLM from hallucinating coordinates or place IDs and blocks cross-user reference tampering (`getOwnedPlaceRefs` rejects foreign, expired, or invented refs with `400` / `UNOWNED_PLACE_REF`).
- **Trade-off**: Requires an extra DB lookup per route computation and short ref TTLs, which is negligible (~1–2 ms) compared to the strong grounding and isolation guarantee.

### 2. Explicit Confirmation + `Idempotency-Key` + Draft Versioning
- **Design**: `POST /api/trips/plan` only creates or bumps `version` on a `trip_drafts` row (`clarifying` or `ready`). Activating a trip requires `POST /api/trips/confirm` with `confirmed: true`, exact `{ draft, version }`, and an `Idempotency-Key` header (8–128 chars). Inside one PostgreSQL transaction, the server acquires `pg_advisory_xact_lock(hashtext(userId:trip_confirm:idemKey))`, checks `idempotency_keys` **before** checking draft state, locks the draft `FOR UPDATE`, creates `trips` + `trip_stops`, marks the draft `confirmed`, and persists the idempotency record.
- **Outcome**: Concurrent identical retries return the exact same `201` trip ID; reusing a key with a modified payload returns `409`; confirming a stale or already-confirmed draft version with a new key returns `409`; expired drafts return `410`.

### 3. Accessibility Honesty
- **Design**: Every place carries `accessibilityStatus` (`accessible`, `limited`, `not_accessible`, or `unknown`). In live Google Places responses, `wheelchairAccessibleParking`/`wheelchairAccessibleEntrance` map strictly to `accessible` (if either is `true`), `not_accessible` (if both are explicitly `false`), or `unknown` (otherwise). Geocoding v4 results default to `unknown`.
- **Why**: Avoids dangerous false accessibility assurances; both the system prompt and UI badges surface `unknown` explicitly.

### 4. Strict Tool Schemas, Bounded Rounds, and `AI_TIMEOUT_MS=25000` Fallback
- **Design**: Only 5 tools are registered (`geocode_place`, `search_places`, `compute_verified_route`, `request_clarification`, `finalize_trip_draft`). Every tool schema sets `strict: true` and `additionalProperties: false` (nullable optional fields explicit in `required` for OpenAI Structured Outputs compatibility), paired with server-side `.strict()` Zod validation. `finalize_trip_draft` is rejected (`UNVERIFIED_ROUTE`) unless `compute_verified_route` already succeeded for the exact `(originRef, stopRefs, destinationRef)` tuple in the same run.
- **Timeout trade-off**: The initial 10-second target (`AI_TIMEOUT_MS=10000`) was tested live and tripped `AI_TIMEOUT` at `10,003 ms` during multi-round live `gpt-6-luna` tool orchestration. Raising the default to `AI_TIMEOUT_MS=25000` (still bounded by `MAX_TOOL_ROUNDS=6` and `MAX_OUTPUT_TOKENS=800`) reliably completes live multi-round planning while preserving deterministic `503 fallback_manual` degradation (`preservedOriginRef` + discovered `candidateRefs` returned to the manual form). Mapping failures propagate separately as `MapsError` (`502`/`503`) so the UI distinguishes AI failure from mapping failure.

### 5. Observed Live E2E Benchmark (Dec 21, 2026)
- **Configuration**: `MAPS_MODE=live` (`geocoding_v4` + `places_new`), `LLM_MODE=live` (`gpt-6-luna`, `store: false`, `nav-orchestrator-v1`), `AI_TIMEOUT_MS=25000`.
- **Scenario**: Authenticated GPS reverse geocode (`Near Earth Sciences, Arctic Ave`) followed by ambiguous multi-stop AI planning (`POST /api/trips/plan`).
- **Observed Result**:
  - HTTP `200 OK`, `status: "clarifying"` with verified live candidate refs.
  - **Latency**: **6,460 ms** orchestrator elapsed (**6,481 ms** wall time).
  - **Token Usage**: **1,975** input tokens, **329** output tokens.
  - **Estimated Cost**: **$0.000362 USD** (computed server-side via `(inputTokens * 0.1 + outputTokens * 0.5) / 1_000_000`).

## Deferred Capabilities (B–J) Integration Design

Baseline (manual route form, active trip tracking, timezone-aware ETA), **Capability A** (AI multi-stop tool orchestration), and **Capability D** (explicit memory & privacy controls) are implemented in v1. The table below maps capabilities **B–J** to their current status and where each plugs into the existing Express + PostgreSQL + AI orchestrator pipeline.

| Capability | Current Status | Where It Connects (Express + PostgreSQL + AI Orchestrator) |
|---|---|---|
| **B · Hard Constraint Scoring & Stop Ordering** | `design-only` *(v1 has basic deadline slack & `avoidTolls` hint)* | Deterministic scorer module (`server/src/services/constraints.ts`) invoked by `compute_verified_route` in `server/src/ai/tools.ts` and `POST /api/trips/plan` to evaluate opening hours, strict accessibility/toll rules, and stop ordering before writing `trip_drafts`. |
| **C · Voice Input & Hands-Free Mode** | `design-only` | Client speech-to-text / text-to-speech layer in `client/src/` submitting transcripts to `POST /api/trips/plan` and speaking returned `question`/`summary` text; trip activation still routes through `POST /api/trips/confirm` with `Idempotency-Key`. |
| **E · Live Traffic & Learned ETA** | `design-only` *(fixture mode simulates Haversine times; live v1 uses `TRAFFIC_UNAWARE`)* | `LiveGoogleMapsProvider` (`server/src/maps/liveGoogleProvider.ts`) enables traffic-aware Routes v2 fields, and `server/src/services/eta.ts` optionally applies anonymized calibration offsets stored in PostgreSQL without giving the LLM ETA math. |
| **F · Live Disruptions & Rerouting** | `design-only` *(transient Maps retry is simulated in fixture mode)* | New server-side disruption adapter (`server/src/maps/`) polled by an active-trip status endpoint (`GET /api/trips/active` or `/api/trips/:id/reroute`) that writes a new versioned `trip_drafts` proposal requiring explicit user confirmation before updating `trips`. |
| **G · Visual Sign & Accessibility Image Understanding** | `design-only` | Authenticated upload route (`POST /api/places/sign-check`) with strict size/MIME limits calling a server-side vision adapter that returns Zod-validated constraints wrapped as `<untrusted_place_data>` for `server/src/ai/orchestrator.ts`. |
| **H · Local Knowledge & Transit RAG** | `design-only` | Read-only `search_local_notes` tool added to `server/src/ai/tools.ts`, querying a PostgreSQL full-text/`pgvector` table under `hariat_app` and wrapping snippets in `<untrusted_place_data>` before returning them to the orchestrator. |
| **I · Evaluation Harness & Telemetry** | `partial` *(core `evaluation_events` + 15-test suite implemented; offline benchmark runner deferred)* | `server/src/ai/orchestrator.ts` already logs anonymized latency, outcome, tokens, and cost to PostgreSQL `evaluation_events`, paired with `server/tests/regression.test.ts`; v2+ adds an offline CLI runner comparing prompt versions (`PROMPT_VERSION`) against golden fixtures. |
| **J · Security & Hardening** | `implemented` *(core auth, CSRF, isolation, tool allowlist, prompt-injection defense; v2+ ops hardening deferred)* | Enforced across Express middleware (`server/src/app.ts`, `server/src/auth/session.ts`), strict Zod/JSON tool schemas (`server/src/ai/tools.ts`), `<untrusted_place_data>` wrapping, and least-privilege `hariat_app` SQL scoping; v2+ swaps in-memory rate limits for Redis and adds a scheduled `expires_at <= NOW()` SQL sweeper. |
