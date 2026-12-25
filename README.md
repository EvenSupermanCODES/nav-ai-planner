# Nav AI Planner

[![CI](https://github.com/EvenSupermanCODES/nav-ai-planner/actions/workflows/ci.yml/badge.svg)](https://github.com/EvenSupermanCODES/nav-ai-planner/actions/workflows/ci.yml)

Multi-stop trip planner that turns natural-language requests into verified Google Maps routes, with strict server-side tool execution and user-controlled memory.

**Quick Links:** [Deliverable 2 Summary](#deliverable-2-summary) · [Architecture & AI Design](ARCHITECTURE.md) · [Security & Privacy](SECURITY_PRIVACY.md) · [Test Log (41/41 + 4/4 E2E)](Test_Log.md)

## Overview

Letting an LLM plan navigation directly leads to hallucinated addresses, fabricated travel times, silent guessing on ambiguous stops (*"stop at Tim Hortons"* when five branches exist), and prompt-injection risks from untrusted place text. Nav AI Planner reframes conversational trip planning as a **verify-before-commit workflow**: the model proposes structured tool calls, the Express backend validates every argument against Google Maps (or a zero-key local fixture adapter) and mints opaque place references, ambiguous requests pause for targeted clarification, and no trip is committed until the user explicitly confirms.

* **Verified Multi-Stop Orchestration (`nav-orchestrator-v3`):** Combines **OpenAI Responses API (`gpt-6-luna`, `reasoning: { effort: 'low' }`)** strict 5-tool calling with parallel read-only tool execution (`Promise.allSettled`, bounded to 5), server-owned multi-turn `confirmedSelections` tracking (`MISSING_CONFIRMED_SELECTION` / `DUPLICATE_ROUTE_REF` guardrails), backend-derived stop rationales, and **Google Maps APIs** (Geocoding v4, Places New with active-origin ±35 km `locationRestriction.rectangle`, Routes v2) so the model never invents coordinates, places, or ETAs.
* **Explicit `FIXTURE` vs. `LIVE` Boundary + Manual Fallback:** Defaults to deterministic `FIXTURE` mode (`npm run dev`, zero API keys) with a St. John's clause parser that explicitly flags unrecognized places rather than silently dropping them, switches to open-ended live planning with zero `.env` edits via `npm run dev:live`, and falls back cleanly to a manual multi-stop route form on AI timeout or outage (`503 fallback_manual`).
* **Privacy-First Memory & Active Tracking:** Sends city-aware `"Near ..."` reverse-geocoded origin labels (never raw GPS) to the model, stores only consent-gated allowlisted preferences (`coffeeChain`, `avoidTolls`, `accessibilityNeed`), keeps trip history opt-in, isolates multi-user React state across account switches, rejects coarse GPS (`>150m` -> `422`), recalculates off-route active trips (`>75m`), and supports atomic one-click data deletion (`DELETE /api/privacy/data`).
* **Measured Reliability (`v1.2.0` CI-Verified):** **41 / 41 PASS** Vitest backend tests (`31` DB/API regression `TC-01`–`TC-31` + `10` eval grader unit tests), **4 / 4 PASS** headless Playwright Chromium E2E smoke tests (`E2E-01`–`E2E-04`), **5 / 5 PASS** `eval:live -- --fixture` dry-run checks (`EVAL-01`–`EVAL-05`), **green GitHub Actions CI** (`ubuntu-latest`, `1m 1s`, Node 24 LTS), plus live-verified `nav-orchestrator-v3` multi-stop runs (`3.76s–5.10s`, avg `4.20s`, `0` timeouts, `0` out-of-province leaks under an active out-of-province VPN).

### Measured Benchmark (CI + Local PostgreSQL 16 + Live OpenAI & Google Maps)

| Metric | Measured Result |
|---|---|
| Automated Backend Tests (Fixture Mode) | **41 / 41 PASS** (`31` DB/API regression `TC-01`–`TC-31` in `~2.03s` + `10` eval grader unit tests in `server/tests/evalGrader.test.ts`; `Vitest` + `Supertest`) |
| Headless Browser E2E Smoke Suite (Fixture Mode) | **4 / 4 PASS** (`E2E-01`–`E2E-04`; Playwright Chromium — parity, multi-user isolation, bounded timeout fallback, opt-in history & privacy purge) |
| Eval Harness Dry-Run (`eval:live -- --fixture`) | **5 / 5 PASS** (`EVAL-01`–`EVAL-05`; latency, geo-containment, zero dropped/duplicate stops, accessibility preservation, brand override) |
| GitHub Actions CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) | **PASS** in **1m 1s** (`ubuntu-latest`, Node 24 LTS; Docker Compose Postgres 16 least-privilege check, 41 Vitest tests, 5 eval dry-run checks, server/client builds, 4 Playwright E2E tests, `scripts/check-docs.mjs` hygiene gate) |
| Live Multi-Stop Flow (`nav-orchestrator-v3`, `gpt-6-luna`, Dec 24, 2026) | **5 sequential live calls** under an active out-of-province VPN: `turns=2`, **3.76s–5.10s** (avg **4.20s**), `0` timeouts, `0` out-of-province leaks; full 3-stop route (`Village Shopping Centre -> Estee Cafe Restaurant -> Kenny's Pond Park`, **14.4 km**) + opt-in history verified |
| Live Token Usage & Estimated Cost (`gpt-6-luna`, Dec 21, 2026) | 1,975 input / 329 output tokens (**$0.000362** per run) |
| Live Timeout Fallback Verification (Dec 21, 2026) | `10,003 ms` -> HTTP `503` `fallback_manual` (destination preserved) |

---

## Quick Start (Zero-Key Fixture Mode)

Runs end-to-end (full UI, all 41 backend tests, 4 headless Playwright E2E tests, and 5 eval dry-run checks) with **no OpenAI or Google Maps API keys required**.

### Prerequisites
* Node.js 20+ *(CI validates on Node 24 LTS)*
* Docker Compose **or** PostgreSQL 16+ running locally

### 1. Clone & Configure Database
```bash
git clone https://github.com/EvenSupermanCODES/nav-ai-planner.git
cd nav-ai-planner
cp .env.example server/.env
```

#### Option A (Recommended): 1-Command Docker Compose PostgreSQL 16
[`docker-compose.yml`](docker-compose.yml) boots `postgres:16-alpine` on loopback port `127.0.0.1:5433` (avoiding collisions with any native Postgres on `5432`) and automatically initializes the least-privilege `hariat_owner` / `hariat_app` roles and default privileges via [`docker/postgres/init.sql`](docker/postgres/init.sql):
```bash
docker compose up -d --wait
docker compose exec -T -e PGPASSWORD=hariat_owner_dev_only postgres psql -h 127.0.0.1 -U hariat_owner -d hariat_nav -v ON_ERROR_STOP=1 < server/migrations/001_init.sql
```
In `server/.env`, point to the local Docker database (non-production defaults):
```env
DATABASE_URL=postgres://hariat_app:hariat_app_dev_only@127.0.0.1:5433/hariat_nav
MIGRATION_DATABASE_URL=postgres://hariat_owner:hariat_owner_dev_only@127.0.0.1:5433/hariat_nav
```

#### Option B: Native Local PostgreSQL 16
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
# Terminal 1 — Backend in default zero-key FIXTURE mode (http://localhost:4000)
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

### 3. Run Tests, E2E, Eval Harness & Doc Hygiene
```bash
# Backend Vitest suite: 41 tests (31 DB/API regression + 10 eval grader unit tests)
cd server && npm test

# Headless Playwright Chromium E2E smoke suite (E2E-01 to E2E-04, zero-key fixture mode)
# First time only: cd e2e && npm install && npx playwright install chromium
cd e2e && npm test

# Opt-in eval harness: zero-cost fixture dry-run (EVAL-01 to EVAL-05)
cd server && npm run eval:live -- --fixture

# Opt-in eval harness: live OpenAI + Google Maps scorecard (requires API keys in server/.env)
cd server && npm run eval:live

# Documentation link, GFM table, local-path & secret hygiene check (from repo root)
node scripts/check-docs.mjs
```

### Optional: Switching to Live Mode (OpenAI + Google Maps)

#### Explicit `FIXTURE` vs. `LIVE` Boundary
* **`FIXTURE` mode (`npm run dev`, default):** `MAPS_MODE=fixture` + `LLM_MODE=fixture`. Uses a local St. John's catalog and a deterministic clause parser that **explicitly flags unrecognized places** (asking you to clarify, skip the unrecognized stop, or switch to `LIVE` mode) rather than silently dropping them.
* **`LIVE` mode (`npm run dev:live`):** `MAPS_MODE=live` + `LLM_MODE=live`. Handles open-ended natural language via OpenAI Responses API (`gpt-6-luna`, `/v1/responses`, `reasoning: { effort: 'low' }`, `store: false`) backed by real Google Maps Geocoding v4, Places API (New), and Routes API v2.

#### Setup & Zero-`.env`-Edit Live Launcher (`npm run dev:live`)

1. **Google Cloud setup:** Create or select a Google Cloud project with billing enabled (or use a Maps Demo Key) and enable these exact APIs:
   * **Geocoding API**
   * **Places API (New)**
   * **Routes API**
   * **Maps JavaScript API** *(if rendering live browser map tiles)*
2. **OpenAI setup:** Provide an `OPENAI_API_KEY` with access to the configured model in `.env.example` (`OPENAI_MODEL=gpt-6-luna`, or update `OPENAI_MODEL` to a Responses API-compatible model on your account).
3. **Add keys to `server/.env` (or export them in your shell)** — keep `MAPS_MODE=fixture` and `LLM_MODE=fixture` untouched in `server/.env` if you want `npm run dev` to remain zero-key:
   ```env
   GOOGLE_MAPS_SERVER_KEY=your_google_maps_server_key
   OPENAI_API_KEY=your_openai_api_key
   OPENAI_MODEL=gpt-6-luna
   ```
   *(Keep `GOOGLE_MAPS_SERVER_KEY` out of `client/`; `MAPS_DAILY_CALL_CAP=75` caps daily server map calls.)*
   * *(Optional, for live browser map tiles)* In `client/.env`, set a separate HTTP-referrer-restricted browser key:
     ```env
     VITE_GOOGLE_MAPS_JS_KEY=your_google_maps_js_key
     ```
4. **Launch directly in `LIVE` mode without editing mode flags in `.env`:**
   ```bash
   cd server
   npm run dev:live
   ```
   [`server/scripts/dev-live.mjs`](server/scripts/dev-live.mjs) is a cross-platform launcher that fails fast if `OPENAI_API_KEY` or `GOOGLE_MAPS_SERVER_KEY` is missing, sets `MAPS_MODE=live` and `LLM_MODE=live` for the child process only, and automatically appends `--tls-max-v1.2` to `NODE_OPTIONS` on Windows to avoid TLS 1.3 handshake stalls behind local VPNs or virtual network adapters.
5. **Optional standalone credential check:** From the repository root (reads `server/.env`), run:
   ```bash
   node scripts/smoke-providers.mjs
   ```
   Confirm all four checks report `ok: true` (Geocoding v4, Places (New), Compute Routes v2, and OpenAI Responses API). On Windows behind a VPN, prefix with `NODE_OPTIONS=--tls-max-v1.2` when running `smoke-providers.mjs` directly.

---

## Deliverable 2 Summary

* **Baseline Navigation & Active Tracking:** Manual multi-stop route form (bypasses LLM, uses Places Text Search for Manual Origin POI and stop lookup), timezone-aware ETA with editable stop visit durations and reconciled per-leg distances, stop completion, GPS accuracy rejection (`>150m` -> `422`), and active-trip off-route (`>75m`) recalculation (`POST /api/trips/:id/location`).
* **Capability A — Trip-Planning Orchestrator (`Implemented`):** Strict 5-tool OpenAI Responses API loop (`gpt-6-luna`, `reasoning: { effort: 'low' }`, `nav-orchestrator-v3`), parallel read-only tool execution (`Promise.allSettled`, bounded to 5), server-minted opaque `originRef`/`placeRef` tokens, ±35 km active-origin `locationRestriction.rectangle` with 0-result `locationBias` fallback, server-owned multi-turn `confirmedSelections` accumulation with `MISSING_CONFIRMED_SELECTION` / `DUPLICATE_ROUTE_REF` route guardrails, backend-derived stop rationales, versioned drafts, idempotent commits, single transient Maps retry, and `503` manual fallback.
* **Capability D — Persistent, Privacy-Aware Trip Memory (`Implemented`):** Consent-gated 3-key preference allowlist (`coffeeChain`, `avoidTolls`, `accessibilityNeed`), opt-in trip history (`historyOptIn`), verified saved addresses, privacy summary, keyed/abort-guarded multi-user React state isolation, and atomic `Delete All My Data` (`DELETE /api/privacy/data`).
* **Evaluation (I — `Partial`) & Security (J — `Core Implemented`):** **41 / 41 PASS** Vitest backend tests (`31` DB/API regression `TC-01`–`TC-31` including a 12-prompt adversarial stress suite and recursive OpenAI `strict: true` schema compliance check + `10` eval grader unit tests), **4 / 4 PASS** headless Playwright Chromium E2E smoke tests (`E2E-01`–`E2E-04`), **5 / 5 PASS** opt-in `eval:live -- --fixture` dry-run checks (`EVAL-01`–`EVAL-05`), green GitHub Actions CI (`.github/workflows/ci.yml`, `1m 1s` on `ubuntu-latest`) with Docker Compose Postgres 16 least-privilege enforcement (`docker/postgres/init.sql`) and `scripts/check-docs.mjs` secret/path hygiene gate, anonymized `evaluation_events` telemetry, `<untrusted_place_data>` fencing, strict tool allowlist, CSRF/HttpOnly session auth, and rate limiting (`60/min`).
* **Acceptance Scenarios (4 `Implemented`, 1 `Partial`, 2 `Design Only (v2)`):** Satisfies **Ambiguous request** (`TC-07`, `TC-17`, `TC-23`, `TC-29`, `TC-31`; live `nav-orchestrator-v3` `3.76s–5.10s`, avg `4.20s`), **Provider/model outage** (`TC-08`, `TC-10`, `TC-26`, `E2E-03`; live `10.0s` -> `503 fallback_manual`), **Untrusted place content** (`TC-09`, `TC-22` fixture-verified; server controls active in live mode), and **Personalization control** (`TC-11`–`TC-15`, `TC-19`, `E2E-02`, `E2E-04`). **Constraint conflict** is `Partial` (deadline overrun & past-deadline detection in `TC-25`, no solver); **Mid-trip change** and **Disruption and uncertainty** are `Design Only (v2)`.
* **Accessibility Metadata Note:** UI badges (`Access: Accessible` / `Access: Unknown` / `Access: Not accessible`) map directly to Google Places API (New) `accessibilityOptions` (`wheelchairAccessibleParking` / `wheelchairAccessibleEntrance` wheelchair accessibility metadata); Geocoding v4 defaults to `unknown` and never downgrades an already-verified `accessible` place.
* **Personal Ownership (Md Jawad Khan):** I (**Md Jawad Khan**) personally designed the system architecture, server trust boundaries, PostgreSQL schema and least-privilege role model, privacy/security controls, and multi-layer verification strategy; drove implementation and API/UI/CI integration; and personally verified the **41 / 41 PASS** Vitest suite, **4 / 4 PASS** Playwright E2E suite, **5 / 5 PASS** `eval:live -- --fixture` checks, green GitHub Actions CI (`1m 1s`), live `nav-orchestrator-v3` multi-stop E2E runs under an active out-of-province VPN, OpenAI `strict: true` schema compliance, and Windows TLS 1.3 troubleshooting.
* **AI Coding Tools Used:** **Gemini** and **Antigravity** (used as AI coding assistants to accelerate implementation and documentation polish under my design, review, and verification).
* **Review Mode Disclosure:** **FIXTURE mode (`MAPS_MODE=fixture`, `LLM_MODE=fixture`, `npm run dev`) is the default** so reviewers can run the full app, all 41 backend tests, 4 Playwright E2E tests, and 5 eval dry-run checks with **zero API keys**. **LIVE mode (`npm run dev:live` / `npm run eval:live`, `gpt-6-luna` + Google Maps Geocoding v4, Places New, Routes v2)** has also been verified end-to-end (`3.76s–5.10s` / avg `4.20s` across 5 sequential live calls on `nav-orchestrator-v3`, `~$0.00036/plan`, `10.0s` timeout fallback).

<details>
<summary><strong>Expand 1-to-1 Coverage Tables: Advanced Capabilities (A–J) & Acceptance Scenarios (All 7)</strong></summary>

> **Status tags:** `Implemented` = working code + runnable proof in this repo; `Core Implemented` = core controls built & verified with documented ops/testing gaps; `Partial` = narrow subset built, full capability deferred; `Design Only (v2)` = architecture roadmap only. Fixture/simulated verification paths are explicitly labeled.

### Table 1: Advanced AI Capabilities (A–J)

| ID | Capability | Status | What's Built / v2 Approach | Code & Test Proof | Honest Limit / Next Step |
|---|---|---|---|---|---|
| **A** | Trip-planning orchestrator | `Implemented` | Strict 5-tool loop (`geocode_place`, `search_places`, `compute_verified_route`, `request_clarification`, `finalize_trip_draft`, `nav-orchestrator-v3`), parallel read-only tool execution (`Promise.allSettled`, max 5), Zod validation, opaque refs, ±35 km `locationRestriction.rectangle`, server-owned multi-turn `confirmedSelections` + `MISSING_CONFIRMED_SELECTION`/`DUPLICATE_ROUTE_REF` guardrails, backend-derived stop rationales, bounded rounds (`6`) & 1x transient Maps retry, versioned drafts, and idempotent `POST /api/trips/confirm`. | [server/src/ai/orchestrator.ts](server/src/ai/orchestrator.ts), [server/src/ai/tools.ts](server/src/ai/tools.ts), [server/src/maps/liveGoogleProvider.ts](server/src/maps/liveGoogleProvider.ts), [server/src/routes/trips.ts](server/src/routes/trips.ts), [server/tests/regression.test.ts](server/tests/regression.test.ts) (`TC-05`–`TC-08`, `TC-10`, `TC-17`–`TC-19`, `TC-23`, `TC-26`–`TC-31`), [Test_Log.md](Test_Log.md) (live `3.76s–5.10s`, `10.0s` fallback) | Default `AI_TIMEOUT_MS` is `25000` (set `10000` for strict 10s SLA); v2 adds non-empty `candidateRefs` enforcement when verified candidates exist and dedicated `INVALID_JSON`/`INVALID_ARGS` unit tests. |
| **B** | Constraint solving & multi-objective optimization | `Design Only (v2)` | Basic `deadlineFeasible`/`slackMinutes` check (including past/sub-minute deadline detection in `TC-25`) and stored `avoidTolls`/`accessibilityNeed` preferences exist; v2 adds a deterministic constraint solver (`constraints.ts`) for hard/soft rules, opening hours, stop order, and trade-offs. | [server/src/services/eta.ts](server/src/services/eta.ts), [server/tests/regression.test.ts](server/tests/regression.test.ts) (`TC-25`), [ARCHITECTURE.md](ARCHITECTURE.md#9-v2-extensibility--capability-roadmap-aj) | `avoidTolls` is not wired into Routes API `routeModifiers`, and no conflict-resolution solver or stop reordering exists yet. |
| **C** | Real-time conversational voice agent | `Design Only (v2)` | No audio capture or TTS in v1; v2 adds browser STT/TTS with barge-in posting transcripts to `POST /api/trips/plan` while keeping confirmation explicit via `POST /api/trips/confirm`. | [ARCHITECTURE.md](ARCHITECTURE.md#9-v2-extensibility--capability-roadmap-aj) | Text-only UI in v1; needs streaming audio, barge-in cancellation, and hands-free confirmation UX. |
| **D** | Persistent, privacy-aware trip memory & personalization | `Implemented` | Consent-gated 3-key preference allowlist (`coffeeChain`, `avoidTolls`, `accessibilityNeed`), generic honoring with explicit override and honest stop rationales, opt-in trip history (`historyOptIn`), verified saved addresses (1–90d TTL), keyed/abort-guarded multi-user React state isolation, and atomic `DELETE /api/privacy/data`. | [server/src/routes/preferences.ts](server/src/routes/preferences.ts), [server/src/routes/savedAddresses.ts](server/src/routes/savedAddresses.ts), [server/src/routes/privacy.ts](server/src/routes/privacy.ts), [client/src/App.tsx](client/src/App.tsx), [client/src/components/PreferencesPrivacyTab.tsx](client/src/components/PreferencesPrivacyTab.tsx), [server/tests/regression.test.ts](server/tests/regression.test.ts) (`TC-11`–`TC-15`, `TC-19`) | Expired rows are filtered at read time (`expires_at > NOW()`); physical cleanup needs a scheduled SQL TTL sweeper. |
| **E** | Predictive ETA with uncertainty & confidence | `Design Only (v2)` | v1 computes deterministic single-point local ETA with editable stop visit times and reconciled leg km (fixture Haversine / live `TRAFFIC_UNAWARE`); v2 adds traffic-aware routing, historical calibration, and ETA confidence ranges. | [server/src/services/eta.ts](server/src/services/eta.ts), [server/src/maps/liveGoogleProvider.ts](server/src/maps/liveGoogleProvider.ts), [ARCHITECTURE.md](ARCHITECTURE.md#9-v2-extensibility--capability-roadmap-aj) | Single-point ETA only — no arrival range, confidence score, or traffic/weather uncertainty drivers. |
| **F** | Proactive event & disruption intelligence | `Design Only (v2)` | Baseline off-route GPS rerouting (`>75m`) and 1x transient Maps retry exist, not disruption feeds; v2 adds incident/weather polling that proposes versioned reroute drafts for explicit user confirmation. | [server/src/routes/trips.ts](server/src/routes/trips.ts) (baseline `/:id/location`), [ARCHITECTURE.md](ARCHITECTURE.md#9-v2-extensibility--capability-roadmap-aj) | No live traffic incident, closure, or weather feeds and no proactive mid-trip reroute alerts. |
| **G** | Multimodal scene understanding | `Design Only (v2)` | Not built in v1; v2 adds an authenticated image-upload route (`POST /api/places/sign-check`) with strict MIME/size caps and a server-side vision adapter returning `<untrusted_place_data>`-fenced extractions. | [ARCHITECTURE.md](ARCHITECTURE.md#9-v2-extensibility--capability-roadmap-aj) | No camera/image upload, sign/entrance OCR, or visual accessibility extraction in v1. |
| **H** | Retrieval-augmented local knowledge | `Design Only (v2)` | Not built in v1; v2 adds a read-only `search_local_notes` tool querying a PostgreSQL FTS/`pgvector` store under `hariat_app` with `<untrusted_place_data>` fencing and source freshness metadata. | [ARCHITECTURE.md](ARCHITECTURE.md#9-v2-extensibility--capability-roadmap-aj) | No local notes table, vector/FTS retrieval index, or retrieved-content citation flow in v1. |
| **I** | Self-checking AI, evaluation & observability | `Partial` | Prompt versioning (`nav-orchestrator-v3`), server-side route/ref/tool self-checks (`UNOWNED_PLACE_REF`, `UNVERIFIED_ROUTE`, `MISSING_CONFIRMED_SELECTION`, `DUPLICATE_ROUTE_REF`), recursive OpenAI `strict: true` schema test (`TC-24`), 12-prompt adversarial stress suite (`TC-22`), phase timing logs, anonymized `evaluation_events`, **41 / 41 PASS** Vitest suite (`31` regression + `10` grader unit tests), **4 / 4 PASS** headless Playwright Chromium E2E (`E2E-01`–`E2E-04`), opt-in `eval:live` harness (`EVAL-01`–`EVAL-05`, **5 / 5 PASS** `--fixture` dry-run), `scripts/check-docs.mjs`, and green GitHub Actions CI (`1m 1s`). | [server/src/ai/orchestrator.ts](server/src/ai/orchestrator.ts), [server/tests/regression.test.ts](server/tests/regression.test.ts) (`TC-01`–`TC-31`), [server/tests/evalGrader.test.ts](server/tests/evalGrader.test.ts), [server/scripts/eval-live.ts](server/scripts/eval-live.ts), [e2e/tests/smoke.spec.ts](e2e/tests/smoke.spec.ts) (`E2E-01`–`E2E-04`), [.github/workflows/ci.yml](.github/workflows/ci.yml), [scripts/check-docs.mjs](scripts/check-docs.mjs), [Test_Log.md](Test_Log.md) | Live `eval:live` runs remain manual/opt-in (no scheduled live LLM evals with budget caps yet), no React Testing Library component tests, and no malformed tool-output unit tests. |
| **J** | AI security & prompt-injection resistance | `Core Implemented` | Strict 5-tool allowlist (no destructive/URL/SQL/shell tools), `<untrusted_place_data>` stripping & fencing, user-scoped opaque refs, `scrypt` + `HttpOnly` sessions, CSRF `Origin` guard, keyed/abort-guarded multi-user React state isolation (verified in browser by `E2E-02`/`E2E-04`), 60/min rate limit, least-privilege `hariat_app` DB role (`docker/postgres/init.sql`, `CREATE TABLE` denial verified in CI), `scripts/check-docs.mjs` secret/path hygiene gate, OpenAI `store: false`, and UGC-free Places field masks. | [server/src/ai/tools.ts](server/src/ai/tools.ts), [server/src/app.ts](server/src/app.ts), [server/src/auth/session.ts](server/src/auth/session.ts), [client/src/App.tsx](client/src/App.tsx), [docker/postgres/init.sql](docker/postgres/init.sql), [.github/workflows/ci.yml](.github/workflows/ci.yml), [scripts/check-docs.mjs](scripts/check-docs.mjs), [SECURITY_PRIVACY.md](SECURITY_PRIVACY.md), [server/tests/regression.test.ts](server/tests/regression.test.ts) (`TC-01`, `TC-02`, `TC-05`, `TC-09`, `TC-14`, `TC-22`, `TC-24`, `TC-31`), [e2e/tests/smoke.spec.ts](e2e/tests/smoke.spec.ts) (`E2E-02`, `E2E-04`) | Rate limiter is in-memory without a `429` test; `TC-09` tests injection in fixture mode (needs scheduled live-LLM red-team eval, malformed-tool tests, Redis rate limit, and TTL sweeper). |

### Table 2: Acceptance Scenarios (All 7)

| Scenario | Status | Related Capability | Behavior / Demo Path | Verification Proof | Notes |
|---|---|---|---|---|---|
| **Ambiguous request** | `Implemented` | A | Underspecified requests pause in `clarifying` (`v1`) with one question and verified candidate chips; multi-turn selections accumulate in server-owned `confirmedSelections` (`MISSING_CONFIRMED_SELECTION` / `DUPLICATE_ROUTE_REF` guardrails), unrecognized fixture clauses are flagged explicitly without silent drops, and explicit confirmation (`POST /api/trips/confirm`, `Idempotency-Key`) is required before committing. | [server/tests/regression.test.ts](server/tests/regression.test.ts) (`TC-06`, `TC-07`, `TC-17`, `TC-18`, `TC-23`, `TC-29`, `TC-31`), [Test_Log.md](Test_Log.md) (Dec 24 live `nav-orchestrator-v3` `3.76s–5.10s`, avg `4.20s`), [client/src/App.tsx](client/src/App.tsx) | Verified in both fixture and live 3-stop E2E; v2 will also enforce non-empty `candidateRefs` when verified candidates exist. |
| **Constraint conflict** | `Partial` | B | Optional arrival deadline computes `deadlineFeasible` / `slackMinutes` (including past and sub-minute overruns without `0 min` contradiction) and displays `On Time`, `Deadline in Past`, or `Misses Deadline` badges in preview/active cards; wheelchair accessibility status (`Access: Accessible` / `Unknown`) is preserved end-to-end. | [server/src/services/eta.ts](server/src/services/eta.ts), [client/src/components/RoutePreviewCard.tsx](client/src/components/RoutePreviewCard.tsx), [client/src/components/ActiveTripCard.tsx](client/src/components/ActiveTripCard.tsx), [server/tests/regression.test.ts](server/tests/regression.test.ts) (`TC-20`, `TC-25`, `TC-30`) | Overrun detection only — no `avoidTolls` routing enforcement and no trade-off or alternative-stop solver (v2). |
| **Mid-trip change** | `Design Only (v2)` | A, C, F | Active trips currently support manual stop completion (`/:id/stops/:stopId/complete`) and baseline off-route GPS rerouting (`/:id/location`), not conversational mid-trip edits; v2 adds versioned active-trip change drafts. | [server/src/routes/trips.ts](server/src/routes/trips.ts) (baseline `TC-13`, `TC-16`), [ARCHITECTURE.md](ARCHITECTURE.md#9-v2-extensibility--capability-roadmap-aj) | Baseline off-route GPS recalculation (`TC-16`) and stop completion (`TC-13`) do not satisfy natural-language mid-trip stop/destination changes. |
| **Untrusted place content** | `Implemented` | J | `search_places` strips nested tags and wraps external descriptions in `<untrusted_place_data>`; system instructions treat it as inert data, unregistered tools fail (`UNKNOWN_TOOL`), and live Places masks exclude UGC reviews/photos. | [server/src/ai/tools.ts](server/src/ai/tools.ts), [server/src/maps/fixtureProvider.ts](server/src/maps/fixtureProvider.ts), [server/tests/regression.test.ts](server/tests/regression.test.ts) (`TC-09` fixture), [SECURITY_PRIVACY.md](SECURITY_PRIVACY.md) | Automated proof (`TC-09`) runs against fixture injection payload (`Harbour View Cafe`); server-side fencing & tool allowlist run identically in live mode (live-LLM red-team test is next). |
| **Provider/model outage** | `Implemented` | A, I | AI timeout/outage aborts in-flight calls and returns `503 fallback_manual` with `preservedOriginRef` + discovered candidates, switching UI to Manual Multi-Stop; transient Maps errors retry once (`retries: 1`), parallel read-only tool errors isolate cleanly via `Promise.allSettled`, and fatal Maps errors return distinct `502`/`503`. | [server/src/ai/orchestrator.ts](server/src/ai/orchestrator.ts), [server/src/maps/index.ts](server/src/maps/index.ts), [client/src/App.tsx](client/src/App.tsx), [client/src/components/MapView.tsx](client/src/components/MapView.tsx), [server/tests/regression.test.ts](server/tests/regression.test.ts) (`TC-08`, `TC-10`, `TC-26` fixture), [e2e/tests/smoke.spec.ts](e2e/tests/smoke.spec.ts) (`E2E-03`), [Test_Log.md](Test_Log.md) (live `10.0s` -> `503`) | `TC-10` and `E2E-03` use fixture `__SIMULATE_TIMEOUT__` alongside live `10,003 ms` verification; `AI_TIMEOUT_MS` defaults to `25000` (configurable to `10000`). |
| **Personalization control** | `Implemented` | D | `Prefs & Privacy` gates saves on `consentConfirmed: true` + 3-key allowlist; generic requests honor saved preferences while explicit requests override them with accurate stop rationales; history is opt-in; multi-user UI state resets on account switch; `Delete All My Data` atomically wipes user PII (`confirmDelete: true`). | [server/src/routes/preferences.ts](server/src/routes/preferences.ts), [server/src/routes/privacy.ts](server/src/routes/privacy.ts), [client/src/App.tsx](client/src/App.tsx), [client/src/components/PreferencesPrivacyTab.tsx](client/src/components/PreferencesPrivacyTab.tsx), [client/src/components/HistorySavedTab.tsx](client/src/components/HistorySavedTab.tsx), [server/tests/regression.test.ts](server/tests/regression.test.ts) (`TC-11`–`TC-15`, `TC-19`), [e2e/tests/smoke.spec.ts](e2e/tests/smoke.spec.ts) (`E2E-02`, `E2E-04`) | Cross-user DB and browser isolation verified (`TC-14`, `E2E-02`); anonymized `evaluation_events` are preserved across user data purge (`TC-15`, `E2E-04`). |
| **Disruption and uncertainty** | `Design Only (v2)` | E, F | Not implemented in v1; v2 adds live traffic/incident/weather monitoring with confirmed reroute proposals and calibrated ETA intervals explaining uncertainty drivers. | [ARCHITECTURE.md](ARCHITECTURE.md#9-v2-extensibility--capability-roadmap-aj), [client/src/components/ActiveTripCard.tsx](client/src/components/ActiveTripCard.tsx) (baseline simulated off-route demo) | Baseline `Simulate Off-Route GPS (Demo)` (`TC-16`) and single-point `TRAFFIC_UNAWARE` ETA do not cover live disruption alerts or ETA confidence bands. |

</details>

---

## System Architecture

```text
User Request (React + Vite UI — keyed/abort-guarded multi-user state isolation)
  |
  +--> [Express 5 API] Auth (HttpOnly cookies), CSRF Origin check, rate limits, Zod validation
  |      - Manual origin/stop/destination lookup via Places Text Search (/api/places/resolve)
  |      - Active trip tracking: POST /api/trips/:id/location (off-route >75m recalculation)
  |
  +--> [AI Orchestrator] nav-orchestrator-v3 | OpenAI Responses API (gpt-6-luna, reasoning: low)
  |      - Parallel read-only tools (Promise.allSettled, max 5): geocode_place, search_places
  |      - Sequential stateful tools: compute_verified_route, request_clarification, finalize_trip_draft
  |      - Server-owned confirmedSelections + MISSING_CONFIRMED_SELECTION / DUPLICATE_ROUTE_REF guardrails
  |      - Backend-derived stop rationales & <untrusted_place_data> fencing
  |
  +--> [Maps Adapter] Dual-mode: zero-key Fixture Adapter OR Live Google Maps
  |      - Geocoding v4 (reverse GPS -> city-aware "Near ..." label)
  |      - Places API (New) (active-origin +/-35 km locationRestriction.rectangle + 0-result locationBias fallback)
  |      - Routes API v2 & server-minted opaque originRef / placeRef tokens
  |
  +--> [PostgreSQL 16] Least-privilege hariat_app role
         - sessions, session_place_refs, trip_drafts (versioned), trips (opt-in history),
           saved_addresses, preferences (consent-gated), evaluation_events
```

---

## Core Engineering Techniques

* **Server-Minted Opaque Place References (`server/src/ai/tools.ts`):** Instead of passing raw lat/lng coordinates back and forth with the LLM, the backend issues short-lived `originRef` and `placeRef` tokens scoped to the current user session. The model cannot invent coordinates or reference another user's places.
* **Parallel Read-Only Tool Execution & Multi-Turn State Accumulation (`server/src/ai/orchestrator.ts`, `server/src/ai/tools.ts`):** Consecutive read-only lookups (`search_places`, `geocode_place`) execute concurrently via `Promise.allSettled` (capped at 5 per batch) while preserving exact `call_id` ordering and keeping stateful tools sequential. Across multi-turn clarifications on the same draft, the server maintains an append-only, ownership-verified `confirmedSelections` list and rejects any `compute_verified_route` call that omits a confirmed selection (`MISSING_CONFIRMED_SELECTION`) or duplicates a waypoint (`DUPLICATE_ROUTE_REF`).
* **VPN-Resilient Local Grounding & City-Aware Origin Labels (`server/src/maps/liveGoogleProvider.ts`, `server/src/routes/places.ts`):** GPS origins are reverse-geocoded into privacy-preserving, city-aware `"Near ..."` area labels (e.g., `"Near Earth Sciences, Arctic Ave, St. John's"`) so raw coordinates stay out of prompts. Live Google Places `places:searchText` calls enforce an active-origin ±35 km `locationRestriction.rectangle` hard viewport bound (preventing VPN IP bias) with an automatic single 0-result `locationBias` fallback for intentional out-of-town searches. Manual Origin search (`/api/places/resolve`) also uses Places Text Search so landmarks/POIs and street addresses resolve cleanly.
* **Backend-Derived Stop Rationales & Honest Accessibility (`server/src/ai/tools.ts`):** Stop badges are computed deterministically by the server (`Matched saved preference (...)`, `Matched explicit request`, `Selected by user`, `Accessible match`, `Nearest verified match`, `Default verified match`) so the model never invents preference claims. `Access: Accessible` / `Access: Unknown` reflects Google Places API (New) `accessibilityOptions` (wheelchair parking/entrance metadata) and is never downgraded by address-only re-geocoding.
* **Explicit Confirmation, Idempotent Saves & Prompt-Injection Isolation (`server/src/routes/trips.ts`, `server/src/ai/tools.ts`):** `POST /api/trips/plan` only returns a versioned draft; committing requires `POST /api/trips/confirm` with `confirmed: true`, matching `version`, and `Idempotency-Key` (`409` on stale/duplicate mutations). External place text is stripped and wrapped in `<untrusted_place_data>`, destructive actions are never registered as tools, and every tool argument is re-validated in Zod.

---

## Real Problems Hit & Solved

* **OpenAI `strict: true` Schema Rejection:** Initial live runs failed because `minimum`/`maximum` bounds on `search_places.maxResults` are rejected by OpenAI's strict JSON schema compiler. **Resolution:** Removed unsupported JSON Schema keywords from tool definitions, made optional fields nullable (`['integer', 'null']`), enforced numeric bounds in Zod, and locked in a recursive schema compliance regression test (`TC-24`).
* **10-Second Connect Timeout on Virtual Network Adapter / VPN:** Live `fetch()` calls to `api.openai.com` stalled at ~10.6s (`UND_ERR_CONNECT_TIMEOUT`) while `curl -4` succeeded in 1.6s. **Resolution:** Isolated DNS, TCP, and TLS layers to confirm the local virtual adapter was dropping Node's larger TLS 1.3 ClientHello packets, then built `npm run dev:live` (`server/scripts/dev-live.mjs`) to automatically apply `NODE_OPTIONS=--tls-max-v1.2` on Windows without downgrading TLS in application code.
* **VPN IP Bias & Multi-Turn Selection Drops in Live Multi-Stop Runs:** Under a VPN, unbounded Places searches drifted out of province, and multi-turn clarifications could overwrite earlier candidate lists or lose previously chosen stops. **Resolution:** Added the active-origin ±35 km `locationRestriction.rectangle` (with 0-result `locationBias` fallback), city-aware `"Near ..."` reverse-geocode labels, server-owned `confirmedSelections` accumulation, and `MISSING_CONFIRMED_SELECTION` / `DUPLICATE_ROUTE_REF` route guardrails (`TC-27`, `TC-31`).
* **Live Multi-Turn Latency Optimization:** Multi-turn live planning initially hovered around 6–10s. **Resolution:** Parallelized read-only tool batches (`Promise.allSettled`, max 5) and set `reasoning: { effort: 'low' }` on `gpt-6-luna` (`/v1/responses`), bringing live `nav-orchestrator-v3` runs down to **3.76s–5.10s** (avg **4.20s**) across 5 sequential calls under an active out-of-province VPN while keeping `AI_TIMEOUT_MS=25000` (configurable to `10000`) and `503 fallback_manual` intact.

---

## Tools & Exact Tested Environment

| Component | Exact Tested Version | Role |
|---|---|---|
| OS & CI Host | Windows 11 (local) / `ubuntu-latest` (GitHub Actions CI) | Local dev/live test host & automated CI runner |
| Node.js / TypeScript | Node 20+ supported (CI validated on Node 24 LTS) / Express 5 | Backend API & AI orchestration |
| PostgreSQL | PostgreSQL 16 (`postgres:16-alpine` via `docker-compose.yml` on `127.0.0.1:5433` + `docker/postgres/init.sql`, `hariat_app` role) | Sessions, drafts, trips, preferences, telemetry |
| React / Vite | React 19 + Vite 6 + TypeScript | Web client & map/trip UI |
| OpenAI SDK | Responses API (`gpt-6-luna`, `reasoning: { effort: 'low' }`) | Structured tool-calling planner (`nav-orchestrator-v3`) |
| Google Maps APIs | Geocoding v4, Places (New), Routes v2 | Live geospatial verification (fixture-backed locally & in CI) |
| Vitest / Supertest | **41** backend tests (`31` DB/API regression `TC-01`–`TC-31` + `10` eval grader unit tests) | Automated API, security, guardrail, fallback & grader verification |
| Playwright (Chromium) | `@playwright/test ^1.52.0` (`4 / 4` headless smoke tests `E2E-01`–`E2E-04`) | End-to-end UI parity, multi-user isolation, timeout fallback & privacy purge |
| Eval & Hygiene Tooling | `server/scripts/eval-live.ts` (`5 / 5` `--fixture` dry-run; opt-in live) + `scripts/check-docs.mjs` + `.github/workflows/ci.yml` | Scorecard grading, doc/secret hygiene gate & CI automation (`1m 1s`) |

---

## Known Limitations & Tradeoffs

* **One-Time Schema Migration & Seeding:** `docker-compose.yml` + `docker/postgres/init.sql` automatically provisions the least-privilege `hariat_owner` and `hariat_app` roles on loopback port `5433`, while applying `server/migrations/001_init.sql` and running `npm run seed` remain explicit setup commands (verified in CI).
* **Read-Time TTL Filtering over Background Sweeper:** Expired rows in `sessions`, `trip_drafts`, `trips`, and `idempotency_keys` are filtered out on reads (`expires_at > NOW()`), but physical deletion from disk still needs a scheduled background SQL job.
* **25s Live Timeout Default:** Prioritizes completing real multi-turn tool calls over aggressively aborting at 10s; can be dialed back to `10000` in `.env` for strict latency budgets.
* **Fixture Mode vs. Live Traffic:** Default `fixture` mode uses deterministic local St. John's data so reviewers and CI can run without billing keys; live open-ended natural language and real place discovery require `npm run dev:live` or `npm run eval:live` (`MAPS_MODE=live`, `LLM_MODE=live`).
* **Accessibility Badge Scope:** `Access: Accessible` / `Access: Unknown` reflects Google Places API (New) `accessibilityOptions` (wheelchair parking/entrance metadata only), not full venue accessibility audits.

---

## Future Plans & Next Explorations (v2+)

* **v2 UX & Client Architecture:** Add live Places Autocomplete dropdowns on manual origin/stop/destination search, SSE streaming for planning status updates, TanStack Query for client server-state caching, React Testing Library component tests, clearer wheelchair badge copy, and server-side non-empty `candidateRefs` enforcement whenever verified candidates exist.
* **Scheduled Live Evals & Ops Hardening:** Add scheduled/automated live LLM evals with hard spend/budget caps, a scheduled SQL TTL sweeper to physically purge expired rows, and Redis-backed distributed rate limiting.
* **Expanded AI Capabilities:** Multi-objective route optimization (hard/soft constraints), real-time voice input with barge-in, predictive ETA ranges, live disruption rerouting, vision-based sign/entrance extraction, and local RAG notes. See [`ARCHITECTURE.md`](./ARCHITECTURE.md) for how each plugs into the current backend.

---

## Deep-Dive Docs
* [`ARCHITECTURE.md`](./ARCHITECTURE.md) — Component contracts, `FIXTURE` vs. `LIVE` boundaries, viewport grounding, Docker Postgres 16 setup, database schema, live metrics, and v2 capability integration design.
* [`SECURITY_PRIVACY.md`](./SECURITY_PRIVACY.md) — Threat model, prompt-injection controls, browser-verified multi-user isolation, CI least-privilege & secret hygiene gates, data minimization, and deletion guarantees.
* [`Test_Log.md`](./Test_Log.md) — Full mapping of all 41 Vitest tests (`TC-01`–`TC-31` + 10 eval grader unit tests), 4 Playwright E2E smoke tests (`E2E-01`–`E2E-04`), 5 `eval:live` cases (`EVAL-01`–`EVAL-05`), CI verification (`1m 1s`), and live `nav-orchestrator-v3` E2E runs.
