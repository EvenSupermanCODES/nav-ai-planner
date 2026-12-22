# Nav AI Planner (`nav-ai-planner`)

**Nav AI Planner** (`nav-ai-planner`) is a full-stack AI multi-stop trip planner built with **Node.js, Express 5, TypeScript, PostgreSQL 16, and React 19 / Vite**. It turns natural-language requests into verified multi-stop routes using OpenAI tool calling, Google Maps APIs, and PostgreSQL—without letting the LLM hallucinate coordinates, invent travel times, or bypass privacy controls. The server owns authentication, place resolution, route/ETA math, and all database writes, while keeping a deterministic manual route form available at every step.

### Key Engineering Highlights

- **Opaque server-minted place tokens**: Every geocode or place search returns a short-lived server-issued `originRef`/`placeRef` backed by PostgreSQL (`session_place_refs`), making it impossible for the LLM or client to fabricate coordinates or places.
- **Strict tool schemas & Zod validation**: The orchestrator exposes only 5 read/drafting tools (`geocode_place`, `search_places`, `compute_verified_route`, `request_clarification`, `finalize_trip_draft`) validated with Zod, bounded tool rounds, versioned drafts, and explicit confirmation + `Idempotency-Key` before any trip becomes active.
- **Prompt-injection defense**: External place descriptions are wrapped in `<untrusted_place_data>` delimiters, the model has zero access to SQL, shell, HTTP, or destructive tools, and least-privilege PostgreSQL roles separate DDL (`hariat_owner`) from runtime DML (`hariat_app`).
- **Privacy-first GPS minimization & opt-in history**: Raw browser coordinates are converted server-side to area-level `"Near ..."` labels, memory is consent-gated to 3 non-sensitive preference keys, trip history is off by default, and users can inspect or transactionally purge all personal data.
- **Zero-key fixture mode for instant local testing**: Deterministic local places, Haversine estimates, and a scripted fixture LLM let you run the full app and all 15 Vitest + Supertest regression and adversarial tests locally at `$0` API cost.
- **Graceful fallback on AI failure**: Timeouts or provider errors return a structured `503 fallback_manual` response with `preservedOriginRef`, handing off cleanly to the manual route form without losing the user's starting location.

---

## Quickstart (Zero-Key Fixture Mode)

Runs end-to-end with local places, Haversine estimates, and a scripted fixture LLM—no OpenAI or Google Maps keys required.

1. **Prerequisites**: Install **Node.js 20+**, **PostgreSQL 16** (local install or `POSTGRES_PASSWORD=postgres docker compose up -d`), and `psql`.
2. **Database & `.env` setup**:
   ```bash
   cp .env.example server/.env
   # Edit server/.env: set DATABASE_URL, MIGRATION_DATABASE_URL, SESSION_SECRET (32+ chars),
   # DEMO_ALICE_PASSWORD, and DEMO_BOB_PASSWORD (12+ chars). Keep MAPS_MODE=fixture and LLM_MODE=fixture.
   psql "$MIGRATION_DATABASE_URL" -f server/migrations/001_init.sql
   ```
3. **Install & Run**:
   ```bash
   # Terminal 1 — Express API (http://localhost:4000)
   cd server && npm install && npm run seed && npm run dev

   # Terminal 2 — React / Vite client (http://localhost:5173)
   cd client && npm install && npm run dev
   ```
   Open `http://localhost:5173` and sign in as `alice` or `bob` (`client/.env` is optional in fixture mode).
4. **Run Tests**:
   ```bash
   cd server && npm test
   ```
   Executes all 15 Vitest + Supertest integration and adversarial tests against PostgreSQL in fixture mode.

### Live Mode (Optional)

To switch from fixture mode to live Google Maps Platform (Geocoding v4, Places New, Routes v2) and OpenAI Responses API:

- In `server/.env`, set `MAPS_MODE=live`, `LLM_MODE=live`, `GOOGLE_MAPS_SERVER_KEY`, `OPENAI_API_KEY`, `OPENAI_MODEL=gpt-6-luna`, `AI_TIMEOUT_MS=25000`, and `MAPS_DAILY_CALL_CAP=75`.
- In `client/.env`, set `VITE_API_BASE_URL=http://localhost:4000` and a referrer-restricted `VITE_GOOGLE_MAPS_JS_KEY`.
- Restart `server` and `client`, or run `node scripts/smoke-providers.mjs` to test live provider connectivity directly (4 live API calls).
- If a local VPN or virtual network adapter drops Node.js TLS 1.3 handshakes, prefix Node commands with `NODE_OPTIONS=--tls-max-v1.2`.

---

## Architecture & Docs

- [`ARCHITECTURE.md`](./ARCHITECTURE.md) — System trust boundaries, REST/tool schemas, live provider benchmarks, and v2 extension points.
- [`SECURITY_PRIVACY.md`](./SECURITY_PRIVACY.md) — Threat model, prompt-injection mitigations, data inventory, and retention controls.
- [`Test_Log.md`](./Test_Log.md) — Automated test results (`TC-01`–`TC-15`) and live E2E provider verification log.

---

## Engineering Trade-offs & v2 Roadmap

### v1 Trade-offs

- **25s live multi-turn timeout vs. 10s target**: Live multi-round `gpt-6-luna` tool calling exceeded the initial 10s deadline (`10,003 ms` timeout). Setting the default `AI_TIMEOUT_MS=25000` gives multi-turn live orchestration reliable completion headroom while preserving strict caps (`MAX_TOOL_ROUNDS=6`, `MAX_OUTPUT_TOKENS=800`) and the deterministic `503 fallback_manual` handoff.
- **Fixture-first testing**: Running `npm test` against deterministic fixture adapters keeps the 15-case integration and adversarial suite fast (~760 ms), repeatable, and `$0`, while live OpenAI (`store: false`) and Google Maps (`TRAFFIC_UNAWARE`, bounded by `MAPS_DAILY_CALL_CAP=75`) paths are verified via opt-in smoke runs.
- **Read-time TTL filtering & single-node limits**: Every database query enforces `expires_at > NOW()` so expired sessions, place refs, drafts, saved addresses, and trip history are immediately inaccessible; a background SQL sweeper and Redis-backed rate limiting are scoped for multi-instance deployment.

### v2 Roadmap

Each v2 capability extends the same server-owned draft, verification, and explicit confirmation pipeline without granting the LLM direct write access:

- **Docker Compose for 1-command Postgres**: Automated role provisioning (`hariat_owner`/`hariat_app`), schema migration, and seed bootstrap on container startup.
- **Constraint optimization**: Deterministic stop-order scoring inside `compute_verified_route` for opening hours, hard accessibility needs, and arrival deadlines.
- **Voice mode**: Browser speech-to-text / text-to-speech posting to existing `/api/trips/plan` endpoints while preserving explicit trip confirmation.
- **Live disruptions & traffic-aware ETA**: Traffic-aware routing, anonymized ETA calibration, and road-closure/weather alerts that generate versioned reroute drafts.
- **Vision (sign & accessibility check)**: Schema-validated extraction of parking and accessibility signage from uploaded photos, treated as untrusted hints until verified.
- **Local RAG**: Read-only `search_local_notes` tool backed by PostgreSQL (`pgvector` or full-text search) returning `<untrusted_place_data>`-wrapped venue and campus facts.

---

<details>
<summary>Assessment & Evaluation Mapping</summary>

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

</details>
