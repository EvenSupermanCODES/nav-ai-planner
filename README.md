# Nav AI Planner

A full-stack AI trip planner that turns natural-language travel requests into verified, multi-stop driving routes — combining **OpenAI Responses API tool calling (`gpt-6-luna`)**, **Google Maps APIs (with a zero-key local fixture mode)**, **PostgreSQL 16 persistence**, and **privacy-first location controls** so the model never invents coordinates, places, or ETAs.

---

## 1. Problem, Purpose & Measured Result

Letting an LLM plan navigation directly creates predictable failure modes: hallucinated street addresses, fabricated travel times, silent guessing on ambiguous stops (*"stop at Tim Hortons"* when five branches exist), and prompt-injection risks when external place descriptions are fed into the model context.

This project reframes AI trip planning as a **verify-before-commit workflow**: the model proposes structured tool calls, the Express backend validates every argument and mints opaque place references, ambiguous requests pause for user clarification, and no trip is saved until the user explicitly confirms.

**MVP / Business Value & Why It's Unique:** Nav AI Planner eliminates repetitive multi-search friction for multi-stop, preference-heavy trips—turning a single natural-language request into a verified route at roughly **$0.00036 per plan** (measured live). Traditional navigation apps excel at deterministic routing but can be rigid for conversational multi-stop intent, while typical LLM wrappers risk hallucinations and prompt injection. By pairing LLM intent and tool selection (**Agentic Trip-Planning Orchestrator (Capability A)** and **Persistent, Privacy-Aware Trip Memory (Capability D)**) with deterministic backend verification, Nav AI Planner delivers conversational ease without sacrificing routing integrity.

### Measured Benchmark (Local PostgreSQL 16 + Live OpenAI & Google Maps)

| Metric | Measured Result |
|---|---|
| Automated Tests (Fixture Mode, Dec 22, 2026) | **16 / 16 PASS** in **852 ms** (`1.51s` runner total; `Vitest` + `Supertest`) |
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

---

<details>
<summary><strong>Assessment Summary (Deliverable 2 — Features, Scenarios & AI Tool Disclosure)</strong></summary>

* **Feature-to-Scenario Mapping:**
  * **Baseline Navigation & Active Tracking:** Manual route form fallback, timezone-aware ETA, stop completion, and live GPS noise rejection + off-route (`>75m`) recalculation (`POST /api/trips/:id/location`) -> *Core navigation & active-trip tracking*.
  * **Agentic Trip-Planning Orchestrator (Capability A):** Strict 5-tool calling, candidate clarification, versioned drafts, and `503` manual fallback -> *Ambiguous request clarification & AI timeout/outage fallback*.
  * **Persistent, Privacy-Aware Trip Memory (Capability D):** Consent-gated allowlisted preferences, opt-in history, saved addresses, privacy summary, and atomic purge (`DELETE /api/privacy/data`) -> *Personalization control (inspect, edit, delete)*.
  * **Evaluation & Regression Harness — Core (Capability I):** 16 automated API/DB tests (`TC-01`–`TC-16`) + anonymized `evaluation_events` telemetry -> *Repeatable regression verification*.
  * **Security & Prompt-Injection Defense — Core (Capability J):** `<untrusted_place_data>` isolation, tool allowlist, server-minted opaque refs, CSRF/session auth, and least-privilege `hariat_app` role -> *Untrusted place content (prompt injection) & user isolation*.
* **My role & AI tools used:** I scoped the architecture, database/security requirements, and test plan, used **Gemini** and **Antigravity** as AI coding assistants to accelerate implementation, and personally drove the integration checks, 16-test regression verification, and live API/TLS/timeout debugging against PostgreSQL, Google Maps, and OpenAI.

*Note: Letter labels (Capability A, D, I, J) map directly to the project assessment's capability list.*

</details>