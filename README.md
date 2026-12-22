# Hariat Nav AI

AI-assisted multi-stop navigation prototype built with **Node.js, Express 5, TypeScript, PostgreSQL 16, and React 19 / Vite**. Designed around server-owned authorization, deterministic route/ETA math, strict tool boundaries, and zero-key fixture defaults so the entire stack and regression suite run cleanly out of the box.

## Capabilities Implemented

- **Baseline + Manual Fallback**: Multi-stop route planning (`POST /api/trips/plan` with `mode: "manual"`), Google Maps JS rendering (with graceful status fallback when no browser key is configured), explicit draft confirmation, active trip stop completion, and timezone-aware ETA recalculation. Manual planning remains available at all times if AI planning times out or is unavailable.
- **Capability A — AI Multi-Stop Tool Orchestration**: Natural-language trip planning (`mode: "ai"`) powered by a strict 5-tool orchestrator (`geocode_place`, `search_places`, `compute_verified_route`, `request_clarification`, `finalize_trip_draft`). Resolves ambiguous prompts (e.g., *"Take me to the mall"*) via versioned clarification turns, enforces opaque server-minted `placeRef`/`originRef` tokens, verifies routes before finalizing drafts, requires explicit confirmation with `Idempotency-Key`, and degrades cleanly to `503 fallback_manual` on timeout/outage while preserving user inputs.
- **Capability D — Explicit Memory & Privacy Controls**:
  - **Preferences** (`coffeeChain`, `avoidTolls`, `accessibilityNeed`): allowlisted keys, explicit `consentConfirmed: true` gate, applied to generic AI requests while honoring explicit user overrides, inspectable/editable/deletable per user.
  - **Saved Addresses**: created only from server-verified `placeRef` tokens (never raw client lat/lng), configurable 1–90 day TTL (default 30 days), one-click minting into session refs.
  - **Opt-In Trip History & Privacy Purge**: history is **off by default** (`historyOptIn: false` deletes the trip on completion/cancellation); privacy summary (`GET /api/privacy/summary`) and transactional purge (`DELETE /api/privacy/data` with `confirmDelete: true`) erase all user-owned personal records while preserving anonymized `evaluation_events` telemetry.

## Quickstart (Zero-Key Default — Fixture Mode)

Fixture mode uses deterministic St. John's, NL places, Haversine road-factor routing, and a deterministic fixture LLM orchestrator—no external API keys or paid calls required.

### 1. Prerequisites

- **Node.js 20+** and `npm`
- **PostgreSQL 16+** (local install or `docker compose up -d` using `docker-compose.yml`)

### 2. Install Dependencies

```bash
cd server && npm install
cd ../client && npm install
```

### 3. Configure Local Environment

Copy the blank template `.env.example` to `server/.env` and set local PostgreSQL credentials, a 32+ character `SESSION_SECRET`, and demo passwords (`DEMO_ALICE_PASSWORD`, `DEMO_BOB_PASSWORD`, 12+ chars each). Keep `MAPS_MODE=fixture` and `LLM_MODE=fixture` for zero-key development:

```bash
cp .env.example server/.env
```

> `client/.env` is optional in fixture mode. Without `VITE_GOOGLE_MAPS_JS_KEY`, the map panel displays a structured route fallback while all planning, confirmation, and privacy flows work normally.

### 4. Migrate Database & Seed Demo Users

Create the database and roles (`hariat_owner` for schema migrations, least-privilege `hariat_app` for runtime `SELECT/INSERT/UPDATE/DELETE`), then apply the migration and seed `alice` and `bob`:

```bash
psql "$MIGRATION_DATABASE_URL" -f server/migrations/001_init.sql
cd server && npm run seed
```

### 5. Run Server & Client

In two terminals:

```bash
# Terminal 1 — Express API (http://localhost:4000)
cd server && npm run dev

# Terminal 2 — React / Vite Client (http://localhost:5173)
cd client && npm run dev
```

Open `http://localhost:5173` and sign in with the non-production demo login buttons for **`alice`** or **`bob`** (or use standard username/password login). If browser GPS permission is denied or unavailable, click **Manual Origin** to search and select a starting location.

### 6. Run Automated Regression Suite

`server/vitest.config.ts` forces `MAPS_MODE=fixture`, `LLM_MODE=fixture`, and `NODE_ENV=test` so tests never incur paid API calls:

```bash
cd server && npm test
```

Expected result: **15/15 passing** (`tests/regression.test.ts`, ~755 ms–773 ms in fixture mode against PostgreSQL).

## Live Mode Instructions

To run against live Google Maps Platform and OpenAI Responses API:

1. In `server/.env`, switch modes and provide server-side keys:
   ```dotenv
   MAPS_MODE=live
   LLM_MODE=live
   GOOGLE_MAPS_SERVER_KEY=<your-server-key>   # Geocoding API v4, Places API (New), Routes API v2
   MAPS_DAILY_CALL_CAP=75                     # Persistent daily cap per service in PostgreSQL
   OPENAI_API_KEY=<your-openai-key>
   OPENAI_MODEL=gpt-6-luna
   AI_TIMEOUT_MS=25000
   ```
2. In `client/.env`, provide a referrer-restricted browser Maps JS key:
   ```dotenv
   VITE_API_BASE_URL=http://localhost:4000
   VITE_GOOGLE_MAPS_JS_KEY=<your-browser-restricted-js-key>
   ```
3. Restart `server` and `client`. Live calls incur external API usage (bounded by `MAPS_DAILY_CALL_CAP`, `MAX_TOOL_ROUNDS=6`, and `MAX_OUTPUT_TOKENS=800`).
4. Optional provider connectivity check (incurs 4 live API calls): `node scripts/smoke-providers.mjs`.

> **Networking note**: If a local VPN or virtual network adapter drops Node.js TLS 1.3 ClientHello packets, start the server or smoke script with `NODE_OPTIONS=--tls-max-v1.2`.

## Repository Layout

```text
hariat-nav-ai/
├── .env.example                 # Blank environment template (secrets never committed)
├── docker-compose.yml           # Local PostgreSQL 16 container
├── ARCHITECTURE.md              # System architecture, trade-offs, and live benchmark
├── SECURITY_PRIVACY.md          # Threat model, mitigations, and privacy controls
├── Test_Log.md                  # 15 automated test cases + live E2E smoke test log
├── scripts/
│   └── smoke-providers.mjs      # Opt-in live provider smoke check
├── server/
│   ├── migrations/001_init.sql  # PostgreSQL 16 schema
│   ├── vitest.config.ts         # Fixture-forced Vitest configuration
│   ├── tests/regression.test.ts # 15 Vitest + Supertest regression/adversarial tests
│   └── src/
│       ├── app.ts, config.ts, db.ts, index.ts, seed.ts
│       ├── ai/                  # Orchestrator, strict tool registry, OpenAI + fixture adapters
│       ├── auth/                # scrypt passwords, HMAC session cookies, CSRF guard
│       ├── maps/                # Live Google Maps v4/New/v2 + fixture adapters
│       ├── routes/              # auth, places, trips, preferences, savedAddresses, privacy
│       └── services/            # Opaque placeRefs store, timezone-aware ETA math
└── client/
    └── src/
        ├── App.tsx, api.ts      # AI + manual planner UI, session management, tabs
        └── components/          # MapView, RoutePreviewCard, ActiveTripCard, HistorySavedTab, PreferencesPrivacyTab
```

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md) — System design, data contracts, core engineering trade-offs, and live E2E benchmark.
- [SECURITY_PRIVACY.md](./SECURITY_PRIVACY.md) — Threat model, prompt-injection defense, location minimization, consent/purge controls, and secret hygiene.
- [Test_Log.md](./Test_Log.md) — All 15 automated Vitest/Supertest results (`TC-01`–`TC-15`) and Dec 21, 2026 live E2E smoke test evidence.

## Ownership & AI Disclosure

- **Runtime AI model**: The application orchestrates OpenAI's Responses API (`gpt-6-luna`, `store: false`, prompt `nav-orchestrator-v1`) in live mode and a deterministic local fixture provider in fixture mode.
- **Development ownership**: The candidate owns the architecture, server security boundaries, schema design, test coverage, and live verification; AI coding assistance was used during implementation and all generated code and documentation were reviewed, edited, and verified against PostgreSQL and live/fixture test runs.
