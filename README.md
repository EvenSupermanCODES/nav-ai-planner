# Hariat Nav AI

A multi-stop navigation prototype built with **Node.js, Express 5, TypeScript, PostgreSQL 16, and React 19 / Vite**.

The server owns authentication, place lookups, route and ETA math, and database writes. The AI planner can only call 5 strict read/drafting tools and must ask the user to confirm a draft before any trip becomes active. If AI planning fails or times out, the manual route form remains usable with the user's starting location preserved.

---

## Quickstart (Zero-Key Fixture Mode)

By default, the app runs in fixture mode using local St. John's, NL places, Haversine distance estimates, and a scripted fixture LLM—no Google Maps or OpenAI keys needed.

1. **Install dependencies and start PostgreSQL 16** (requires Node.js 20+):
   ```bash
   docker compose up -d
   cd server && npm install
   cd ../client && npm install
   ```
2. **Create `server/.env` from the blank template**:
   ```bash
   cp .env.example server/.env
   ```
   Set your local PostgreSQL URLs, a 32+ character `SESSION_SECRET`, and demo passwords (`DEMO_ALICE_PASSWORD`, `DEMO_BOB_PASSWORD`, 12+ characters each). Leave `MAPS_MODE=fixture` and `LLM_MODE=fixture`. (`client/.env` is optional in fixture mode—the UI shows a route summary fallback when no browser Maps key is set.)
3. **Run the database migration and seed demo users (`alice`, `bob`)**:
   ```bash
   psql "$MIGRATION_DATABASE_URL" -f server/migrations/001_init.sql
   cd server && npm run seed
   ```
4. **Start the app and run the automated test suite**:
   ```bash
   # Terminal 1 — Express API (http://localhost:4000)
   cd server && npm run dev

   # Terminal 2 — React / Vite client (http://localhost:5173)
   cd client && npm run dev

   # Automated regression suite (15/15 passing in fixture mode against PostgreSQL)
   cd server && npm test
   ```
   Open `http://localhost:5173` and sign in as **`alice`** or **`bob`**. If browser GPS is denied or inaccurate, choose **Manual Origin** to search and pick a starting point.

---

## Submission Summary (Deliverable 2)

### Features Implemented
- **Baseline + Manual Route Form**: Always-available manual multi-stop planner (`POST /api/trips/plan` with `mode: "manual"`), Google Maps JS rendering (with graceful text/route fallback without a browser key), explicit trip confirmation with `Idempotency-Key`, active stop completion, and timezone-aware ETA updates.
- **Capability A — AI Tool Orchestration**: Natural-language multi-stop planning (`mode: "ai"`) using 5 strict tools (`geocode_place`, `search_places`, `compute_verified_route`, `request_clarification`, `finalize_trip_draft`). Enforces server-minted opaque `originRef`/`placeRef` tokens, versioned clarification turns, verified-route checks before finalizing drafts, and clean `503 fallback_manual` degradation on AI timeout/outage.
- **Capability D — Explicit Memory & Privacy Controls**: Consent-gated preferences limited to 3 non-sensitive keys (`coffeeChain`, `avoidTolls`, `accessibilityNeed`), verified saved addresses with 1–90 day TTL (default 30 days), opt-in trip history (off by default—opted-out trips are deleted on completion/cancellation), live privacy summary (`GET /api/privacy/summary`), and transactional personal-data purge (`DELETE /api/privacy/data` with `confirmDelete: true`).

### Acceptance Scenarios Satisfied
- **Ambiguous request**: Prompts like *"Take me to the mall"* return `status: "clarifying"` with verified candidates; the follow-up choice bumps the draft version from `1` to `2`, computes a verified route, and requires explicit confirmation (**TC-07**, plus live E2E smoke test).
- **Untrusted place content**: External place descriptions are wrapped in `<untrusted_place_data>` tags and the model has no access to destructive, HTTP, SQL, or shell tools. The adversarial `Harbour View Cafe` prompt-injection fixture executes only allowed tools, leaks no coordinates or URLs, and leaves user data untouched (**TC-09**).
- **Provider/model outage**: AI timeouts return `503` with `status: "fallback_manual"` and `preservedOriginRef` so the user can continue in the manual form without losing their starting point (**TC-10** and live 10s timeout verification). Transient mapping errors retry at most once within budget (**TC-08**), and mapping failures surface separately from AI failures.
- **Personalization control**: Saving preferences requires `consentConfirmed: true` and rejects disallowed keys (**TC-11**). Saved preferences guide generic requests (e.g., *"coffee stop"* -> Tim Hortons) while explicit requests override them (e.g., *"Starbucks stop"*, **TC-12**). Trip history is opt-in (**TC-13**), users cannot read or mutate each other's records (**TC-14**), and confirmed privacy purge wipes all personal records while preserving anonymized `evaluation_events` (**TC-15**).

### What Jawad Personally Designed, Implemented, and Verified
- **System architecture**: Server-owned trust boundary separating client/LLM proposals from deterministic Express/PostgreSQL execution, dual fixture/live adapters, and explicit draft confirmation flow.
- **Database least-privilege schema**: PostgreSQL 16 schema (`server/migrations/001_init.sql`) separating `hariat_owner` (DDL) from `hariat_app` (runtime DML), opaque `session_place_refs`, versioned `trip_drafts`, transactional `idempotency_keys` with advisory locks, and anonymized `evaluation_events`.
- **Security and privacy controls**: `scrypt` password hashing, `HttpOnly` HMAC-SHA256 sessions, CSRF origin checks, per-user ownership enforcement, `<untrusted_place_data>` isolation, area-level GPS reverse geocoding, consent gates, opt-in history, and full data purge.
- **Live E2E debugging & verification**: End-to-end testing against Google Maps Platform (Geocoding v4, Places New, Routes v2) and OpenAI Responses API (`gpt-6-luna`, `store: false`), including diagnosing local TLS 1.3 packet drops (`NODE_OPTIONS=--tls-max-v1.2`) and verifying live timeout fallback behavior.
- **Regression suite**: 15 automated Vitest + Supertest integration and adversarial tests (`server/tests/regression.test.ts`) verified against PostgreSQL (`15/15` passing in ~755–773 ms).

### AI Coding Tools Used
- **Antigravity / Gemini** was used for implementation assistance (code scaffolding, refactoring, test writing, and documentation drafts).
- All code, schema changes, security rules, and documentation were reviewed, edited, and manually verified by Jawad against PostgreSQL, the automated regression suite, and live provider smoke runs.

---

## Trade-offs & Known Limitations

- **25-second live AI timeout vs. 10-second target**: The original 10-second target (`AI_TIMEOUT_MS=10000`) timed out at `10,003 ms` during live multi-turn `gpt-6-luna` tool orchestration. Raising the default to `AI_TIMEOUT_MS=25000` allows multi-round live calls (which averaged ~6.5s for a clarifying turn in live testing) to finish reliably while keeping hard caps (`MAX_TOOL_ROUNDS=6`, `MAX_OUTPUT_TOKENS=800`) and the same `503 fallback_manual` degradation path.
- **Fixture vs. live mode boundaries**:
  - **Fixture mode** (default for local dev and `npm test`) uses deterministic St. John's, NL places, Haversine distance math, simulated transient retries, and a scripted fixture LLM so tests cost `$0` and never hit external APIs.
  - **Live mode** uses real Google Maps APIs (`TRAFFIC_UNAWARE` Routes v2, bounded by `MAPS_DAILY_CALL_CAP=75`/service/day) and OpenAI Responses API (`store: false`). On networks where a local VPN or virtual adapter drops TLS 1.3 handshakes, Node.js requires `NODE_OPTIONS=--tls-max-v1.2`.
  - Browser-specific interactions (GPS permission prompts and Google Maps JS polyline rendering) were verified interactively rather than with headless browser automation.
- **Expired-row SQL garbage collection**: Every query filters out expired records with `expires_at > NOW()`, so expired sessions, place refs, drafts, saved addresses, and trip history rows are never returned. However, a scheduled background SQL sweeper (`DELETE ... WHERE expires_at <= NOW()`) is not yet wired to reclaim disk rows automatically.
- **Single-instance defaults**: Rate limiting (`60 req/min` on `/api`) uses `express-rate-limit`'s in-memory store, which fits a single-node prototype but would move to a shared store (e.g., Redis) for multi-instance deployment.

---

## Future Work & Version Plan (v2+)

All future capabilities plug into the same server-owned draft, verification, and confirmation pipeline rather than granting the LLM direct write access.

| Capability | Current Status | v2+ Plan & How It Connects |
|---|---|---|
| **B · Hard Constraint Scoring & Stop Ordering** | **Design-only** *(basic deadline slack & `avoidTolls` preference exist in v1)* | Add a deterministic constraint scorer (`services/constraints.ts`) called inside `compute_verified_route` to rank stop orders against opening hours, hard accessibility requirements, and arrival deadlines before creating a draft. |
| **C · Voice Input & Hands-Free Mode** | **Design-only** | Add browser speech-to-text / text-to-speech in `client/` that posts transcripts to existing `POST /api/trips/plan` and reads back concise route/clarification prompts without bypassing explicit confirmation. |
| **E · Live Traffic & Learned ETA** | **Design-only** *(fixture mode uses simulated Haversine times; live v1 uses `TRAFFIC_UNAWARE`)* | Switch `LiveGoogleMapsProvider` to traffic-aware routing and add an optional residual calibration layer inside `services/eta.ts` fed by anonymized leg durations. |
| **F · Live Disruptions & Rerouting** | **Design-only** *(transient route retry is simulated in fixture mode via `TC-08`)* | Poll road-closure/weather feeds in a server adapter, attach disruption warnings to active trips, and generate a new versioned `trip_drafts` proposal requiring user confirmation to reroute. |
| **G · Sign & Accessibility Image Understanding** | **Design-only** | Add an image-upload endpoint (`POST /api/places/sign-check`) that extracts structured parking/ramp constraints with strict schema validation and treats visual output as untrusted hints until verified. |
| **H · Local Knowledge & Transit RAG** | **Design-only** | Add a read-only `search_local_notes` tool backed by PostgreSQL (`pgvector` or full-text search) returning `<untrusted_place_data>`-wrapped local venue/campus facts into the existing orchestrator. |
| **I · Evaluation Harness & Telemetry** | **Implemented (core) / Design-only (v2+ runner)** | Anonymized `evaluation_events` logging (latency, outcome, tokens, cost) and the 15-case fixture regression suite are **implemented**; v2+ adds an offline multi-prompt benchmark runner and quality dashboard. |
| **J · Security & Hardening** | **Implemented (core) / Design-only (v2+ ops)** | Auth, CSRF guard, per-user isolation, least-privilege DB role, strict tool allowlist, and prompt-injection defense are **implemented**; v2+ adds Redis-backed rate limiting, a scheduled expired-row SQL sweeper, and automated adversarial fuzzing. |

---

## Live Mode Setup (Optional)

To run against live Google Maps Platform and OpenAI Responses API:

1. In `server/.env`, switch modes and add server-side keys:
   ```dotenv
   MAPS_MODE=live
   LLM_MODE=live
   GOOGLE_MAPS_SERVER_KEY=<your-server-key>   # Geocoding API v4, Places API (New), Routes API v2
   MAPS_DAILY_CALL_CAP=75                     # Persistent daily cap per service in PostgreSQL
   OPENAI_API_KEY=<your-openai-key>
   OPENAI_MODEL=gpt-6-luna
   AI_TIMEOUT_MS=25000
   ```
2. In `client/.env`, add a referrer-restricted browser Maps JS key:
   ```dotenv
   VITE_API_BASE_URL=http://localhost:4000
   VITE_GOOGLE_MAPS_JS_KEY=<your-browser-restricted-js-key>
   ```
3. Restart `server` and `client`. To verify provider connectivity directly (incurs 4 live API calls), run `node scripts/smoke-providers.mjs`.
   > If a local VPN or virtual network adapter drops Node.js TLS 1.3 handshakes, prefix commands with `NODE_OPTIONS=--tls-max-v1.2`.

---

## Repository Layout & Documentation

```text
hariat-nav-ai/
├── .env.example                 # Blank environment template (secrets never committed)
├── docker-compose.yml           # Local PostgreSQL 16 container
├── ARCHITECTURE.md              # Architecture, trade-offs, live benchmark, and B–J integration map
├── SECURITY_PRIVACY.md          # Threat model, prompt-injection defense, and data retention
├── Test_Log.md                  # 15 automated test cases (TC-01–TC-15) + live E2E smoke test log
├── scripts/smoke-providers.mjs  # Opt-in live provider connectivity check
├── server/
│   ├── migrations/001_init.sql  # PostgreSQL 16 schema
│   ├── tests/regression.test.ts # 15 Vitest + Supertest regression/adversarial tests
│   └── src/                     # Express routes, AI orchestrator, Maps adapters, auth, ETA engine
└── client/src/                  # React 19 / Vite planner, map view, active trip, and privacy UI
```

- [ARCHITECTURE.md](./ARCHITECTURE.md) — System design, data contracts, live benchmark, and deferred capabilities B–J integration table.
- [SECURITY_PRIVACY.md](./SECURITY_PRIVACY.md) — Threat model, mitigations, data inventory, and retention rules.
- [Test_Log.md](./Test_Log.md) — Full results for `TC-01`–`TC-15` and Dec 21, 2026 live E2E verification.
