# Nav AI Planner

A full-stack AI trip planner that turns natural-language travel requests into verified, multi-stop driving routes — combining **OpenAI Responses API tool calling (`gpt-6-luna`)**, **Google Maps APIs (with a zero-key local fixture mode)**, **PostgreSQL 16 persistence**, and **privacy-first location controls** so the model never invents coordinates, places, or ETAs.

---

## Deliverable 2 Summary

* **Shipped Features:**
  * **Baseline Navigation & Active Tracking:** Manual multi-stop route form (bypasses LLM), timezone-aware ETA with editable stop visit durations, stop completion, GPS accuracy rejection (`>150m` -> `422`), and active-trip off-route (`>75m`) recalculation (`POST /api/trips/:id/location`).
  * **Capability A — Trip-Planning Orchestrator (`Implemented`):** Strict 5-tool OpenAI Responses API loop (`gpt-6-luna`, `nav-orchestrator-v1`), server-minted opaque `originRef`/`placeRef` tokens, ambiguity clarification, versioned drafts, idempotent commits, single transient Maps retry, and `503` manual fallback.
  * **Capability D — Persistent, Privacy-Aware Trip Memory (`Implemented`):** Consent-gated 3-key preference allowlist (`coffeeChain`, `avoidTolls`, `accessibilityNeed`), opt-in trip history (`historyOptIn`), verified saved addresses, privacy summary, and atomic `Delete All My Data` (`DELETE /api/privacy/data`).
  * **Evaluation (I — `Partial`) & Security (J — `Core Implemented`):** `16 / 16 PASS` automated Vitest/Supertest suite (`TC-01`–`TC-16`, `786 ms` / `1.37s` runner total, Dec 23, 2026), anonymized `evaluation_events` telemetry, `<untrusted_place_data>` fencing, strict tool allowlist, CSRF/HttpOnly session auth, rate limiting (`60/min`), and least-privilege `hariat_app` PostgreSQL role.
* **Acceptance Scenarios Satisfied (4 of 7 in v1; 1 `Partial`, 2 `Design Only (v2)`):**
  1. **Ambiguous request** — pauses for targeted clarification with verified candidates and versioned draft updates before explicit confirmation (`TC-07`; live `gpt-6-luna` verified in `6.46s`, `~$0.00036/plan`).
  2. **Provider/model outage** — enforces shared AI timeout (`10.0s` live / fixture `__SIMULATE_TIMEOUT__`), returning `503 fallback_manual` while preserving origin/prompt context (`TC-10`), and recovers from transient Maps errors via single retry (`TC-08`).
  3. **Untrusted place content** — fences external place text in `<untrusted_place_data>`, enforces the 5-tool allowlist, and blocks leaks or unauthorized mutations (`TC-09`, fixture-verified; server controls active in live mode).
  4. **Personalization control** — requires explicit consent for allowlisted preferences, honors/overrides saved choices transparently, keeps history opt-in, and wipes user data atomically (`TC-11`, `TC-12`, `TC-13`, `TC-15`).
* **Personal Ownership (Md Jawad Khan):** I (**Md Jawad Khan**) personally designed the system architecture, server trust boundaries, PostgreSQL schema and least-privilege role model, privacy/security controls, and 16-case verification plan; drove implementation and API/UI integration; and personally verified the `16 / 16 PASS` regression suite, live OpenAI/Google Maps smoke & E2E runs, OpenAI `strict: true` schema fix, and Windows TLS 1.3 troubleshooting.
* **AI Coding Tools Used:** **Gemini** and **Antigravity** (used as AI coding assistants to accelerate implementation and documentation polish under my design, review, and verification).
* **Review Mode Note:** **FIXTURE mode (`MAPS_MODE=fixture`, `LLM_MODE=fixture`) is the default** so reviewers can run the full app and all 16 tests with **zero API keys**. **LIVE mode (`gpt-6-luna` + Google Maps Geocoding v4, Places New, Routes v2)** has also been verified end-to-end (`6.46s`, `~$0.00036/plan`, `10.0s` timeout fallback).

---

## Coverage Matrix (Capabilities & Scenarios)

> **Status tags:** `Implemented` = working code + runnable proof in this repo; `Core Implemented` = core controls built & verified with documented ops/testing gaps; `Partial` = narrow subset built, full capability deferred; `Design Only (v2)` = architecture roadmap only. Fixture/simulated verification paths are explicitly labeled.

### Table 1: Advanced AI Capabilities (A–J)

| ID | Capability | Status | What's Built / v2 Approach | Code & Test Proof | Honest Limit / Next Step |
|---|---|---|---|---|---|
| **A** | Trip-planning orchestrator | `Implemented` | Strict 5-tool loop (`geocode_place`, `search_places`, `compute_verified_route`, `request_clarification`, `finalize_trip_draft`), Zod validation, opaque refs, bounded rounds (`6`) & 1x transient Maps retry, versioned drafts, and idempotent `POST /api/trips/confirm`. | [server/src/ai/orchestrator.ts](server/src/ai/orchestrator.ts), [server/src/ai/tools.ts](server/src/ai/tools.ts), [server/src/routes/trips.ts](server/src/routes/trips.ts), [server/tests/regression.test.ts](server/tests/regression.test.ts) (`TC-05`–`TC-08`, `TC-10`), [Test_Log.md](Test_Log.md) (live `6.46s`, `10.0s` fallback) | Default `AI_TIMEOUT_MS` is `25000` (set `10000` for strict 10s SLA); malformed tool-arg handling (`INVALID_JSON`/`INVALID_ARGS`) lacks a dedicated unit test. |
| **B** | Constraint solving & multi-objective optimization | `Design Only (v2)` | Basic `deadlineFeasible`/`slackMinutes` check and stored `avoidTolls`/`accessibilityNeed` preferences exist; v2 adds a deterministic constraint solver (`constraints.ts`) for hard/soft rules, opening hours, stop order, and trade-offs. | [server/src/services/eta.ts](server/src/services/eta.ts), [ARCHITECTURE.md](ARCHITECTURE.md#9-v2-extensibility--capability-roadmap-aj) | `avoidTolls` is not wired into Routes API `routeModifiers`, and no conflict-resolution solver, stop reordering, or impossible-deadline test exists yet. |
| **C** | Real-time conversational voice agent | `Design Only (v2)` | No audio capture or TTS in v1; v2 adds browser STT/TTS with barge-in posting transcripts to `POST /api/trips/plan` while keeping confirmation explicit via `POST /api/trips/confirm`. | [ARCHITECTURE.md](ARCHITECTURE.md#9-v2-extensibility--capability-roadmap-aj) | Text-only UI in v1; needs streaming audio, barge-in cancellation, and hands-free confirmation UX. |
| **D** | Persistent, privacy-aware trip memory & personalization | `Implemented` | Consent-gated 3-key preference allowlist (`coffeeChain`, `avoidTolls`, `accessibilityNeed`), generic honoring with explicit override, opt-in trip history (`historyOptIn`), verified saved addresses (1–90d TTL), and atomic `DELETE /api/privacy/data`. | [server/src/routes/preferences.ts](server/src/routes/preferences.ts), [server/src/routes/savedAddresses.ts](server/src/routes/savedAddresses.ts), [server/src/routes/privacy.ts](server/src/routes/privacy.ts), [client/src/components/PreferencesPrivacyTab.tsx](client/src/components/PreferencesPrivacyTab.tsx), [server/tests/regression.test.ts](server/tests/regression.test.ts) (`TC-11`–`TC-15`) | Expired rows are filtered at read time (`expires_at > NOW()`); physical cleanup needs a scheduled SQL TTL sweeper. |
| **E** | Predictive ETA with uncertainty & confidence | `Design Only (v2)` | v1 computes deterministic single-point local ETA with editable stop visit times (fixture Haversine / live `TRAFFIC_UNAWARE`); v2 adds traffic-aware routing, historical calibration, and ETA confidence ranges. | [server/src/services/eta.ts](server/src/services/eta.ts), [server/src/maps/liveGoogleProvider.ts](server/src/maps/liveGoogleProvider.ts), [ARCHITECTURE.md](ARCHITECTURE.md#9-v2-extensibility--capability-roadmap-aj) | Single-point ETA only — no arrival range, confidence score, or traffic/weather uncertainty drivers. |
| **F** | Proactive event & disruption intelligence | `Design Only (v2)` | Baseline off-route GPS rerouting (`>75m`) and 1x transient Maps retry exist, not disruption feeds; v2 adds incident/weather polling that proposes versioned reroute drafts for explicit user confirmation. | [server/src/routes/trips.ts](server/src/routes/trips.ts) (baseline `/:id/location`), [ARCHITECTURE.md](ARCHITECTURE.md#9-v2-extensibility--capability-roadmap-aj) | No live traffic incident, closure, or weather feeds and no proactive mid-trip reroute alerts. |
| **G** | Multimodal scene understanding | `Design Only (v2)` | Not built in v1; v2 adds an authenticated image-upload route (`POST /api/places/sign-check`) with strict MIME/size caps and a server-side vision adapter returning `<untrusted_place_data>`-fenced extractions. | [ARCHITECTURE.md](ARCHITECTURE.md#9-v2-extensibility--capability-roadmap-aj) | No camera/image upload, sign/entrance OCR, or visual accessibility extraction in v1. |
| **H** | Retrieval-augmented local knowledge | `Design Only (v2)` | Not built in v1; v2 adds a read-only `search_local_notes` tool querying a PostgreSQL FTS/`pgvector` store under `hariat_app` with `<untrusted_place_data>` fencing and source freshness metadata. | [ARCHITECTURE.md](ARCHITECTURE.md#9-v2-extensibility--capability-roadmap-aj) | No local notes table, vector/FTS retrieval index, or retrieved-content citation flow in v1. |
| **I** | Self-checking AI, evaluation & observability | `Partial` | Prompt versioning (`nav-orchestrator-v1`), server-side route/ref/tool self-checks (`UNOWNED_PLACE_REF`, `UNVERIFIED_ROUTE`), anonymized `evaluation_events` (latency, tokens, cost, outcome), redacted error logs, and `16 / 16 PASS` local Vitest/Supertest suite + live smoke script. | [server/src/ai/orchestrator.ts](server/src/ai/orchestrator.ts), [server/migrations/001_init.sql](server/migrations/001_init.sql), [server/tests/regression.test.ts](server/tests/regression.test.ts) (`TC-01`–`TC-16`), [scripts/smoke-providers.mjs](scripts/smoke-providers.mjs), [Test_Log.md](Test_Log.md) | No `.github/` CI workflow, no offline prompt-comparison CLI benchmark, no malformed tool-output or impossible-deadline tests, and no automated browser E2E. |
| **J** | AI security & prompt-injection resistance | `Core Implemented` | Strict 5-tool allowlist (no destructive/URL/SQL/shell tools), `<untrusted_place_data>` stripping & fencing, user-scoped opaque refs, `scrypt` + `HttpOnly` sessions, CSRF `Origin` guard, 60/min rate limit, least-privilege `hariat_app` DB role, OpenAI `store: false`, and UGC-free Places field masks. | [server/src/ai/tools.ts](server/src/ai/tools.ts), [server/src/app.ts](server/src/app.ts), [server/src/auth/session.ts](server/src/auth/session.ts), [SECURITY_PRIVACY.md](SECURITY_PRIVACY.md), [server/tests/regression.test.ts](server/tests/regression.test.ts) (`TC-01`, `TC-02`, `TC-05`, `TC-09`, `TC-14`) | Rate limiter is in-memory without a `429` test; `TC-09` tests injection in fixture mode (needs live-LLM red-team eval, malformed-tool tests, Redis rate limit, and TTL sweeper). |

### Table 2: Acceptance Scenarios (All 7)

| Scenario | Status | Related Capability | Behavior / Demo Path | Verification Proof | Notes |
|---|---|---|---|---|---|
| **Ambiguous request** | `Implemented` | A | Underspecified requests pause in `clarifying` (`v1`) with one question and verified candidate chips; selecting or replying bumps draft to `ready` (`v2`) before explicit `POST /api/trips/confirm` (`Idempotency-Key`). | [server/tests/regression.test.ts](server/tests/regression.test.ts) (`TC-06`, `TC-07` fixture), [Test_Log.md](Test_Log.md) (Dec 21 live `gpt-6-luna` `6.46s`, `~$0.00036/plan`), [client/src/App.tsx](client/src/App.tsx) | Verified in both fixture (`TC-07`) and live E2E; no trip is committed without explicit confirmation. |
| **Constraint conflict** | `Partial` | B | Optional arrival deadline computes `deadlineFeasible` / `slackMinutes` and displays an `On Time` or `Misses Deadline` (`X min late`) badge in preview/active cards; unknown accessibility is flagged honestly. | [server/src/services/eta.ts](server/src/services/eta.ts), [client/src/components/RoutePreviewCard.tsx](client/src/components/RoutePreviewCard.tsx), [client/src/components/ActiveTripCard.tsx](client/src/components/ActiveTripCard.tsx) | Basic overrun flag only — no automated impossible-deadline test, no `avoidTolls` routing enforcement, and no trade-off or alternative-stop solver (v2). |
| **Mid-trip change** | `Design Only (v2)` | A, C, F | Active trips currently support manual stop completion (`/:id/stops/:stopId/complete`) and baseline off-route GPS rerouting (`/:id/location`), not conversational mid-trip edits; v2 adds versioned active-trip change drafts. | [server/src/routes/trips.ts](server/src/routes/trips.ts) (baseline `TC-13`, `TC-16`), [ARCHITECTURE.md](ARCHITECTURE.md#9-v2-extensibility--capability-roadmap-aj) | Baseline off-route GPS recalculation (`TC-16`) and stop completion (`TC-13`) do not satisfy natural-language mid-trip stop/destination changes. |
| **Untrusted place content** | `Implemented` | J | `search_places` strips nested tags and wraps external descriptions in `<untrusted_place_data>`; system instructions treat it as inert data, unregistered tools fail (`UNKNOWN_TOOL`), and live Places masks exclude UGC reviews/photos. | [server/src/ai/tools.ts](server/src/ai/tools.ts), [server/src/maps/fixtureProvider.ts](server/src/maps/fixtureProvider.ts), [server/tests/regression.test.ts](server/tests/regression.test.ts) (`TC-09` fixture), [SECURITY_PRIVACY.md](SECURITY_PRIVACY.md) | Automated proof (`TC-09`) runs against fixture injection payload (`Harbour View Cafe`); server-side fencing & tool allowlist run identically in live mode (live-LLM red-team test is next). |
| **Provider/model outage** | `Implemented` | A, I | AI timeout/outage aborts in-flight calls and returns `503 fallback_manual` with `preservedOriginRef` + discovered candidates, switching UI to Manual Multi-Stop; transient Maps errors retry once (`retries: 1`), while fatal Maps errors return distinct `502`/`503`. | [server/src/ai/orchestrator.ts](server/src/ai/orchestrator.ts), [server/src/maps/index.ts](server/src/maps/index.ts), [client/src/App.tsx](client/src/App.tsx), [client/src/components/MapView.tsx](client/src/components/MapView.tsx), [server/tests/regression.test.ts](server/tests/regression.test.ts) (`TC-08`, `TC-10` fixture), [Test_Log.md](Test_Log.md) (live `10.0s` -> `503`) | `TC-10` uses fixture `__SIMULATE_TIMEOUT__` alongside live `10,003 ms` verification; `AI_TIMEOUT_MS` defaults to `25000` (configurable to `10000`). |
| **Personalization control** | `Implemented` | D | `Prefs & Privacy` gates saves on `consentConfirmed: true` + 3-key allowlist; generic requests honor saved preferences while explicit requests override them; history is opt-in; `Delete All My Data` atomically wipes user PII (`confirmDelete: true`). | [server/src/routes/preferences.ts](server/src/routes/preferences.ts), [server/src/routes/privacy.ts](server/src/routes/privacy.ts), [client/src/components/PreferencesPrivacyTab.tsx](client/src/components/PreferencesPrivacyTab.tsx), [client/src/components/HistorySavedTab.tsx](client/src/components/HistorySavedTab.tsx), [server/tests/regression.test.ts](server/tests/regression.test.ts) (`TC-11`–`TC-15`) | Cross-user isolation verified (`TC-14`); anonymized `evaluation_events` are preserved across user data purge (`TC-15`). |
| **Disruption and uncertainty** | `Design Only (v2)` | E, F | Not implemented in v1; v2 adds live traffic/incident/weather monitoring with confirmed reroute proposals and calibrated ETA intervals explaining uncertainty drivers. | [ARCHITECTURE.md](ARCHITECTURE.md#9-v2-extensibility--capability-roadmap-aj), [client/src/components/ActiveTripCard.tsx](client/src/components/ActiveTripCard.tsx) (baseline simulated off-route demo) | Baseline `Simulate Off-Route GPS (Demo)` (`TC-16`) and single-point `TRAFFIC_UNAWARE` ETA do not cover live disruption alerts or ETA confidence bands. |

---

## 1. Problem, Purpose & Measured Result

Letting an LLM plan navigation directly creates predictable failure modes: hallucinated street addresses, fabricated travel times, silent guessing on ambiguous stops (*"stop at Tim Hortons"* when five branches exist), and prompt-injection risks when external place descriptions are fed into the model context.

This project reframes AI trip planning as a **verify-before-commit workflow**: the model proposes structured tool calls, the Express backend validates every argument and mints opaque place references, ambiguous requests pause for user clarification, and no trip is saved until the user explicitly confirms.

**MVP / Business Value & Why It's Unique:** Nav AI Planner eliminates repetitive multi-search friction for multi-stop, preference-heavy trips—turning a single natural-language request into a verified route at roughly **$0.00036 per plan** (measured live). Traditional navigation apps excel at deterministic routing but can be rigid for conversational multi-stop intent, while typical LLM wrappers risk hallucinations and prompt injection. By pairing LLM intent and tool selection (**Agentic Trip-Planning Orchestrator (Capability A)** and **Persistent, Privacy-Aware Trip Memory (Capability D)**) with deterministic backend verification, Nav AI Planner delivers conversational ease without sacrificing routing integrity.

### Measured Benchmark (Local PostgreSQL 16 + Live OpenAI & Google Maps)

| Metric | Measured Result |
|---|---|
| Automated Tests (Fixture Mode, Dec 23, 2026) | **16 / 16 PASS** in **786 ms** (`1.37s` runner total; `Vitest` + `Supertest`) |
| Live E2E Multi-Stop Clarification (`gpt-6-luna`, Dec 21, 2026) | **6,460 ms** elapsed (6,481 ms wall), HTTP `200`, `clarifying` |
| Live Token Usage & Estimated Cost (Dec 21, 2026) | 1,975 input / 329 output tokens (**$0.000362** per run) |
| Live Timeout Fallback Verification (Dec 21, 2026) | `10,003 ms` -> HTTP `503` `fallback_manual` (destination preserved) |

---

## 2. System Architecture

```text
User Request (React + Vite UI)
  |
  +--> [Express 5 API] Auth (HttpOnly cookies), CSRF Origin check, rate limits, Zod validation
  |      - Active trip tracking: POST /api/trips/:id/location (off-route >75m recalculation)
  |
  +--> [AI Orchestrator] OpenAI Responses API (gpt-6-luna) | strict: true tool schemas
  |      - Tools: geocode_place, search_places, compute_verified_route,
  |               request_clarification, finalize_trip_draft
  |      - Untrusted place text wrapped in <untrusted_place_data> tags
  |
  +--> [Maps Adapter] Dual-mode: zero-key Fixture Adapter OR Live Google Maps
  |      - Geocoding v4 (reverse GPS -> "Near ..." label), Places API (New), Routes API v2
  |      - Server mints opaque originRef / placeRef tokens (blocks LLM coordinate fabrication)
  |
  +--> [PostgreSQL 16] Least-privilege hariat_app role
         - sessions, trip_drafts (versioned), trips (opt-in history),
           saved_addresses, preferences (consent-gated), evaluation_events
```

---

## 3. Quick Start (Zero-Key Fixture Mode)

Runs end-to-end (full UI + all 16 tests) with **no OpenAI or Google Maps API keys required**.

### Prerequisites
* Node.js 20+
* PostgreSQL 16+ running locally

### 1. Clone & Configure Database
```bash
git clone https://github.com/EvenSupermanCODES/nav-ai-planner.git
cd nav-ai-planner
cp .env.example server/.env
```

Create the local PostgreSQL database, owner/runtime roles, and schema (`server/migrations/001_init.sql`):
```bash
psql -U postgres -c "CREATE ROLE hariat_owner LOGIN PASSWORD 'change_owner_pw';"
psql -U postgres -c "CREATE ROLE hariat_app LOGIN PASSWORD 'change_app_pw';"
psql -U postgres -c "CREATE DATABASE hariat_nav OWNER hariat_owner;"
psql -U hariat_owner -d hariat_nav -f server/migrations/001_init.sql
psql -U hariat_owner -d hariat_nav -c "GRANT CONNECT ON DATABASE hariat_nav TO hariat_app; GRANT USAGE ON SCHEMA public TO hariat_app; GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO hariat_app; GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO hariat_app;"
```
In `server/.env`, set `DATABASE_URL` (`hariat_app`), `MIGRATION_DATABASE_URL` (`hariat_owner`), `SESSION_SECRET` (32+ chars), `DEMO_ALICE_PASSWORD`, and `DEMO_BOB_PASSWORD` (12+ chars each for `npm run seed`). Leave `MAPS_MODE=fixture` and `LLM_MODE=fixture` for zero-key mode.

### 2. Install & Run
Open two terminals:

```bash
# Terminal 1 — Backend (http://localhost:4000)
cd server
npm install
npm run seed
npm run dev
```

```bash
# Terminal 2 — Frontend (http://localhost:5173)
cd client
npm install
npm run dev
```
Sign in with the seeded demo accounts: `alice` or `bob`.

### 3. Run the Automated Tests
```bash
cd server
npm test
```

### Optional: Switching to Live Mode (OpenAI + Google Maps)

1. **Google Cloud setup:** Create or select a Google Cloud project with billing enabled (or use a Maps Demo Key) and enable these exact APIs:
   * **Geocoding API**
   * **Places API (New)**
   * **Routes API**
   * **Maps JavaScript API** *(if rendering live browser map tiles)*
2. **OpenAI setup:** Provide an `OPENAI_API_KEY` with access to the configured model in `.env.example` (`OPENAI_MODEL=gpt-6-luna`, or update `OPENAI_MODEL` to a Responses API-compatible model on your account).
3. **Update `server/.env` (and `client/.env` if using a restricted browser map key):**
   * In `server/.env`, switch modes to `live` and set the exact variable names from `.env.example`:
     ```env
     MAPS_MODE=live
     LLM_MODE=live
     GOOGLE_MAPS_SERVER_KEY=your_google_maps_server_key
     OPENAI_API_KEY=your_openai_api_key
     OPENAI_MODEL=gpt-6-luna
     ```
     *(Keep `GOOGLE_MAPS_SERVER_KEY` out of `client/`; `MAPS_DAILY_CALL_CAP=75` caps daily server map calls.)*
   * *(Optional, for live browser map tiles)* In `client/.env`, set a separate HTTP-referrer-restricted browser key:
     ```env
     VITE_GOOGLE_MAPS_JS_KEY=your_google_maps_js_key
     ```
4. **Verify live credentials before booting the UI:** From the repository root (the script reads `server/.env`), run:
   ```bash
   node scripts/smoke-providers.mjs
   ```
   Confirm all four checks report `ok: true` (Geocoding v4, Places (New), Compute Routes v2, and OpenAI Responses API), then start or restart the backend (`cd server && npm run dev`).

*Note: If a local VPN or virtual network adapter stalls Node's TLS 1.3 handshake to `api.openai.com`, run the smoke check and backend with `NODE_OPTIONS=--tls-max-v1.2`.*

---

## 4. Core Engineering Techniques

* **Server-Minted Opaque Place References (`server/src/ai/tools.ts`):** Instead of passing raw lat/lng coordinates back and forth with the LLM, the backend issues short-lived `originRef` and `placeRef` tokens scoped to the current user session. The model cannot invent coordinates or reference another user's places.
* **Explicit Confirmation & Idempotent Saves (`server/src/routes/trips.ts`):** `POST /api/trips/plan` only returns a versioned draft. Committing a trip requires `POST /api/trips/confirm` with `confirmed: true`, a matching draft `version`, and an `Idempotency-Key` header (`409` on stale or duplicate mutations).
* **Prompt-Injection Isolation (`server/src/ai/orchestrator.ts`):** External place summaries are wrapped in `<untrusted_place_data>` blocks, destructive actions are never registered as LLM tools, and every tool argument is re-validated server-side with Zod.
* **Privacy-First Location & Data Controls:** GPS origins are reverse-geocoded to generalized `"Near ..."` labels (coarse GPS >150m is rejected with `422`), active-trip GPS updates via `POST /api/trips/:id/location` trigger off-route (>75m) recalculation without overwriting stored origins, preference saves require `consentConfirmed: true` against an explicit key allowlist, trip history is opt-in (`historyOptIn`), and `DELETE /api/privacy/data` wipes user PII while keeping anonymized `evaluation_events`.

---

## 5. Real Problems Hit & Solved

* **OpenAI `strict: true` Schema Rejection:** Initial live runs failed because `minimum`/`maximum` bounds on `search_places.maxResults` are rejected by OpenAI's strict JSON schema compiler. **Navigation:** Removed unsupported JSON Schema keywords from the tool definitions, made optional fields nullable (`['integer', 'null']`), and kept numeric bounds enforced server-side in Zod.
* **10-Second Connect Timeout on Virtual Network Adapter:** Live `fetch()` calls to `api.openai.com` stalled at ~10.6s (`UND_ERR_CONNECT_TIMEOUT`) while `curl -4` succeeded in 1.6s. **Navigation:** Isolated DNS (`172.30.0.1`), TCP (53 ms), and TLS layers—proving the local virtual adapter was dropping Node's larger TLS 1.3 ClientHello packets. Verified clean live execution with `NODE_OPTIONS=--tls-max-v1.2` without hardcoding a TLS downgrade in application code.
* **Live Multi-Turn Latency vs. 10s Target:** Multi-turn live tool calls (geocode + place search + clarification) occasionally crossed the 10s target. **Navigation:** Raised the default `AI_TIMEOUT_MS` to `25000` (configurable via `.env`) while keeping the `503 fallback_manual` degradation path intact.

---

## 6. Tools & Exact Tested Environment

| Component | Exact Tested Version | Role |
|---|---|---|
| OS & Hardware | Windows 11 / AMD Ryzen 5 5600H / 12 GB RAM | Local development & test host |
| Node.js / TypeScript | Node 20+ / Express 5 | Backend API & AI orchestration |
| PostgreSQL | PostgreSQL 16 (`hariat_app` least-privilege role) | Sessions, drafts, trips, preferences, telemetry |
| React / Vite | React + Vite | Web client & map/trip UI |
| OpenAI SDK | Responses API (`gpt-6-luna`) | Structured tool-calling planner |
| Google Maps APIs | Geocoding v4, Places (New), Routes v2 | Live geospatial verification (fixture-backed locally) |
| Vitest / Supertest | 16-case regression suite | Automated API, security & fallback verification |

---

## 7. Known Limitations & Tradeoffs

* **Manual PostgreSQL Role & Schema Bootstrap:** Although `docker-compose.yml` is included to start PostgreSQL 16, creating the least-privilege roles and applying `server/migrations/001_init.sql` is still a one-time manual step.
* **Read-Time TTL Filtering over Background Sweeper:** Expired rows in `sessions`, `trip_drafts`, `trips`, and `idempotency_keys` are filtered out on reads (`expires_at > NOW()`), but physical deletion from disk still needs a scheduled background SQL job.
* **25s Live Timeout Default:** Prioritizes completing real multi-turn tool calls over aggressively aborting at 10s; can be dialed back to `10000` in `.env` for strict latency budgets.
* **Fixture Mode vs. Live Traffic:** Default `fixture` mode uses deterministic local data so reviewers can test without billing keys; live traffic and real place discovery require `MAPS_MODE=live` and `LLM_MODE=live`.

---

## 8. Future Plans & Next Explorations (v2+)

* **Automated Docker DB Init:** Mount an auto-init script into `docker-compose.yml` so PostgreSQL roles and `001_init.sql` initialize automatically on first boot.
* **Scheduled TTL Cleanup Job:** Add a background worker to physically purge expired sessions, drafts, and idempotency keys.
* **Expanded AI Capabilities:** Multi-objective route optimization (hard/soft constraints), real-time voice input with barge-in, predictive ETA ranges, live disruption rerouting, vision-based sign/entrance extraction, and local RAG notes. See [`ARCHITECTURE.md`](./ARCHITECTURE.md) for how each plugs into the current backend.

---

## Deep-Dive Docs
* [`ARCHITECTURE.md`](./ARCHITECTURE.md) — Component contracts, database schema, live metrics, and v2 capability integration design.
* [`SECURITY_PRIVACY.md`](./SECURITY_PRIVACY.md) — Threat model, prompt-injection controls, data minimization, and deletion guarantees.
* [`Test_Log.md`](./Test_Log.md) — Full mapping of all 16 automated tests (`TC-01`–`TC-16`) plus live E2E smoke test results.