# Security & Privacy — Nav AI Planner (`nav-ai-planner`)

Security and privacy controls in **Nav AI Planner (`nav-ai-planner`)** are enforced on the Express + PostgreSQL server boundary (with defense-in-depth multi-user state isolation on the React client) rather than in prompt instructions alone.

---

## 1. Threat Model & Verification Matrix

| Threat | Implemented Control | Verification |
|---|---|---|
| **Session hijacking or logout replay** | `crypto.scryptSync` (16-byte random salt, `timingSafeEqual`); 256-bit random token in `hariat_sid` (`HttpOnly`, `SameSite=Lax`, `Secure` in prod); PostgreSQL `sessions` stores only HMAC-SHA256 `token_hash` (24h TTL); logout deletes the DB row; `/demo-login` returns `403` in production. | `TC-01` |
| **Cross-Site Request Forgery (CSRF)** | `csrfOriginCheck` (`server/src/auth/session.ts`) inspects `POST`, `PUT`, `DELETE`, and `PATCH` on `/api/*` and rejects mismatched `Origin` (or fallback `Referer`) headers against `CLIENT_ORIGIN` with `403`. | `TC-02` |
| **Inaccurate GPS, raw coordinate leakage, or VPN IP bias** | `POST /api/places/origin-gps` and `POST /api/trips/:id/location` reject `accuracyM > 150` with `422`, reverse-geocode into street-number-stripped, city-aware `"Near ..."` area labels (keeping raw lat/lng out of LLM prompts), and bound live `places:searchText` queries to an active-origin ±35 km `locationRestriction.rectangle` (preventing VPN IP skew, with a 0-result `locationBias` fallback). `POST /api/saved-addresses` accepts only owned `placeRef` tokens, never raw client coordinates. | `TC-03`, `TC-14`, `TC-16`, `TC-27` |
| **LLM coordinate fabrication or cross-user ref tampering** | Server mints user-scoped opaque refs (`o_*`, `p_*`, 2h TTL) in `session_place_refs`. `getOwnedPlaceRefs` rejects invented, expired, or foreign refs with `400` (`UNOWNED_PLACE_REF`). | `TC-05` |
| **Duplicate commits or stale-draft overwrites** | `POST /api/trips/confirm` requires `confirmed: true`, matching draft `version`, and an `Idempotency-Key` header inside a PostgreSQL transaction with `pg_advisory_xact_lock` and `FOR UPDATE`. Payload changes or stale versions return `409`; expired drafts return `410`. | `TC-06` |
| **Prompt injection, schema drift, or silent stop drops** | `search_places` strips nested delimiter tags and wraps external text in `<untrusted_place_data>...</untrusted_place_data>` (`server/src/ai/tools.ts`). Only 5 read/drafting tools exist with OpenAI `strict: true` JSON Schemas + `.strict()` Zod checks (no delete, preference write, confirm, URL, SQL, or shell tools); unknown tools fail with `UNKNOWN_TOOL`; `compute_verified_route` enforces `MISSING_CONFIRMED_SELECTION` and `DUPLICATE_ROUTE_REF`; `finalize_trip_draft` requires a matching verified route from the same run. | `TC-09`, `TC-17`, `TC-18`, `TC-22`, `TC-24`, `TC-31` |
| **Silent preference inference or sensitive trait storage** | `PUT /api/preferences/:key` requires `consentConfirmed: true` (`422` if missing/`false`) and enforces a 3-key non-sensitive allowlist (`coffeeChain`, `avoidTolls`, `accessibilityNeed`) in both Zod and PostgreSQL `CHECK` constraints (`400` otherwise). Stop selection rationales are derived strictly server-side (`deriveStopSelectionRationale`). | `TC-11`, `TC-12`, `TC-19`, `TC-29` |
| **Unwanted trip-history retention** | `historyOptIn` defaults to `false`. Completing, cancelling, or replacing an opted-out trip immediately deletes the `trips` row (cascading to `trip_stops`). Opt-in persistence and full purge are verified end-to-end in API and browser suites. | `TC-13`, `E2E-04` |
| **Cross-user data access, mutation, or client state bleed** | Server queries on `session_place_refs`, `trip_drafts`, `trips`, `trip_stops`, `preferences`, `saved_addresses`, and `idempotency_keys` filter strictly by `user_id = req.authUser.id` (cross-user reads return empty lists; mutations return `404`). On the React client (`client/src/App.tsx`), switching accounts or logging out aborts in-flight requests (`accountAbortRef`), increments `accountSeqRef`/`accountEpoch`, clears workspace state, and remounts `HistorySavedTab` and `PreferencesPrivacyTab` via user-scoped React keys (`${user?.id ?? 'anon'}-${accountEpoch}`). | `TC-05`, `TC-14`, `TC-16`, `E2E-02` |
| **Incomplete personal-data erasure** | `DELETE /api/privacy/data` requires `{ confirmDelete: true }` (`422` otherwise) and atomically wipes all user-owned records while preserving anonymized telemetry. | `TC-15`, `E2E-04` |
| **SQL injection, privilege escalation, DoS payloads, or quota runaway** | Parameterized `pg` queries (`$1, $2, ...`) everywhere; least-privilege DB role (`hariat_app`) provisioned by `docker/postgres/init.sql` (DDL `CREATE TABLE` denied in CI); `64kb` JSON limit; `x-powered-by` disabled; `express-rate-limit` (60 req/min on `/api`); parallel read-only tool batch cap (`5`); daily Maps cap in `api_usage_counters` (`MAPS_DAILY_CALL_CAP=75`/service/day). | `TC-01`–`TC-31` (`41 / 41` Vitest), `.github/workflows/ci.yml` |
| **Secret, `.env`, or local-path leakage in docs/repo** | `.gitignore` excludes `.env*` and `*.log`; `scripts/check-docs.mjs` scans all Markdown and tracked config files for secret key prefixes and local machine paths; `.github/workflows/ci.yml` fails the build if `.env`, `server/.env`, or `client/.env` are tracked in git or if `scripts/check-docs.mjs` exits non-zero. | `scripts/check-docs.mjs`, `.github/workflows/ci.yml` |

---

## 2. Data Collected

* **Account & Session:** Username, salted `scrypt` password hash (`users`), and HMAC-SHA256 session token hash (`sessions`).
* **Location & Trip State:** Short-lived opaque place/origin refs (`session_place_refs`), versioned route drafts (`trip_drafts`), active trip + stops (`trips`, `trip_stops`), and user-chosen saved addresses (`saved_addresses`). City-aware `"Near ..."` labels (e.g., `"Near Earth Sciences, Arctic Ave, St. John's"`) are shown in UI badges, history, and LLM context instead of raw street numbers or GPS coordinates. **Zero raw GPS history is persisted:** live active-trip coordinates sent to `POST /api/trips/:id/location` are checked transiently in memory for accuracy (`<=150m`) and off-route (`>75m`) rerouting, never saved to a GPS breadcrumb table, and never overwrite stored trip origins (`TC-16`).
* **Explicit Preferences:** Only user-confirmed entries from the 3-key allowlist (`coffeeChain`, `avoidTolls`, `accessibilityNeed`) plus `consent_given_at` (`preferences`).
* **Operational & Evaluation Records:** Idempotency replay keys (`idempotency_keys`), daily provider call counts (`api_usage_counters`), and strictly anonymized diagnostics (`evaluation_events`: prompt version `nav-orchestrator-v3`, latency, outcome, token counts, cost—no `user_id`, coordinates, or raw prompts).
* **Sent to External Providers (Live Mode Only):**
  * **OpenAI Responses API:** Minimized JSON context (user request, active preferences, opaque refs, city-aware `"Near ..."` origin label, `confirmedSelections` summaries, timezone/deadline) with `store: false` so OpenAI does not retain responses.
  * **Google Maps Platform:** Geocode/search query text, active-origin ±35 km viewport bounds for local Places searches, and coordinates/place IDs needed for routing, using strict `X-Goog-FieldMask` headers that omit UGC (`photos`, `reviews`).

---

## 3. Client-Side Multi-User State Isolation (`client/src/App.tsx`)

Even when two accounts share a browser session sequentially (e.g., switching between `alice` and `bob` in demo mode or signing out and signing back in), React client state is isolated using three coordinated guards:

1. **Abort-guarded hydration (`accountAbortRef`):** `resetAllAccountState()` immediately aborts the previous account's `AbortController` and instantiates a fresh one so late network responses from the previous user's `GET /api/trips/active`, `/api/preferences`, `/api/saved-addresses`, `/api/trips/history`, or `/api/privacy/summary` are cancelled and ignored.
2. **Monotonic sequence & epoch counters (`accountSeqRef`, `accountEpoch`):** Every account switch or logout increments `accountSeqRef.current` (preventing stale async handlers—including geolocation callbacks, place searches, and plan requests—from writing to state) and bumps `accountEpoch`, clearing all draft origin/stop/destination, clarification, preview, and active-trip state (`clearDraftWorkspace()`).
3. **Keyed user-scoped tab remounting:** `<HistorySavedTab key={`${user?.id ?? 'anon'}-${accountEpoch}`} ... />` and `<PreferencesPrivacyTab key={`${user?.id ?? 'anon'}-${accountEpoch}`} ... />` force full unmount/remount on every account transition so internal form inputs, confirmation checkboxes, and local error banners can never leak across users.

**Browser-Level Verification (`e2e/tests/smoke.spec.ts`):** `E2E-02` verifies this isolation end-to-end in headless Chromium (`alice -> bob` logout/login transition clears dirty prompts, route previews, active trips, `History & Saved`, and `Prefs & Privacy`), and `E2E-04` verifies the full UI opt-in history and `Delete All My Data` purge flow in CI.

---

## 4. Retention & TTL

* **Raw GPS location stream:** **Zero retention** — active-trip GPS updates (`POST /api/trips/:id/location`) are never persisted (`TC-16`).
* **`sessions` & `idempotency_keys`:** 24-hour TTL (`expires_at`); sessions are also deleted immediately on `POST /api/auth/logout`.
* **`session_place_refs`:** 2-hour TTL (`expires_at`).
* **`trip_drafts`:** 30-minute TTL (`expires_at`); expired drafts return `410`.
* **`trips` + `trip_stops` (opt-out, default):** Ephemeral—deleted immediately on complete, cancel, or replacement when `historyOptIn: false` (`TC-13`).
* **`trips` + `trip_stops` (opt-in):** 30-day TTL (`expires_at`), with individual deletion via `DELETE /api/trips/history/:id`.
* **`saved_addresses`:** Configurable 1–90 days (default 30 days), deletable individually via `DELETE /api/saved-addresses/:id`.
* **`preferences`:** Kept until edited or deleted by the user (`DELETE /api/preferences/:key` or full purge).
* **`evaluation_events`:** Retained as aggregate, non-personal telemetry across user purges.

---

## 5. Secrets Hygiene & Least-Privilege Database Access

* **Server-side isolation:** Privileged secrets (`OPENAI_API_KEY`, `GOOGLE_MAPS_SERVER_KEY`, `SESSION_SECRET`, `DATABASE_URL`) live exclusively in `server/.env` and are never bundled into `client/`. `npm run dev:live` (`server/scripts/dev-live.mjs`) and `npm run eval:live` (`server/scripts/run-eval-live.mjs`) validate required live keys before booting and never write to `.env`.
* **Least-privilege DB role (`hariat_app`):** Schema DDL is owned by `hariat_owner` (`MIGRATION_DATABASE_URL`), while the Express runtime connects exclusively as `hariat_app` (`DATABASE_URL`) with `SELECT, INSERT, UPDATE, DELETE` table grants only (no `CREATE`, `ALTER`, `DROP`, or superuser privileges). [`docker-compose.yml`](docker-compose.yml) binds PostgreSQL 16 strictly to loopback `127.0.0.1:5433` and mounts [`docker/postgres/init.sql`](docker/postgres/init.sql) to idempotently provision both roles and default DML privileges; [`.github/workflows/ci.yml`](.github/workflows/ci.yml) actively verifies that `hariat_app` is denied `CREATE TABLE` on every CI run.
* **Git & CI secret/path hygiene:** `.gitignore` blocks `.env`, `.env.*`, and `*.log`; only the blank `.env.example` template is committed. [`.github/workflows/ci.yml`](.github/workflows/ci.yml) enforces both [`scripts/check-docs.mjs`](scripts/check-docs.mjs) (scanning all Markdown and tracked config files for API key prefixes, local machine paths, broken links/anchors, and GFM table mismatches) and an explicit `git ls-files .env server/.env client/.env` gate.
* **Sanitized logging:** `logSanitizedError` (`server/src/ai/llmProvider.ts`) prints single-line error summaries (`status`, `code`, `name`, truncated message) with `sk-*` keys and `Bearer` tokens redacted. Raw prompts, full provider payloads, and GPS traces are never logged.
* **Browser Maps key scoping:** When live map tiles are enabled, `VITE_GOOGLE_MAPS_JS_KEY` is exposed to the browser by necessity and must be locked in Google Cloud Console to the exact HTTP referrer origin and Maps JavaScript API only.

---

## 6. User Inspection & Deletion (`Delete my data` / `DELETE /api/privacy/data`)

* **Inspect stored data:** `GET /api/privacy/summary` returns live counts of stored preferences, saved addresses, opted-in history trips, active trip status, and retention windows for the authenticated user.
* **Explicit confirmation gate:** The UI **`Delete my data`** action calls `DELETE /api/privacy/data` and requires `{ "confirmDelete": true }`; missing or `false` returns `422`.
* **Atomic wipe:** Inside one PostgreSQL transaction, the server deletes all rows owned by `req.authUser.id` in `preferences`, `saved_addresses`, `trips` (cascading to `trip_stops`), `trip_drafts`, `session_place_refs`, and `idempotency_keys`.
* **Post-purge state & redacted eval traces:** The user's login remains active, all summary counts drop to `0`, and strictly anonymized/redacted `evaluation_events` traces (containing no `user_id`, coordinates, or raw prompts) remain untouched for aggregate regression diagnostics (`TC-15`, `E2E-04`).

---

## 7. Known Limitations

* **No background TTL sweeper yet:** Expired rows are excluded from every query via `expires_at > NOW()`, but physical removal from PostgreSQL still needs a scheduled `DELETE ... WHERE expires_at <= NOW()` job.
* **Single-instance rate limiting:** `express-rate-limit` uses its default in-memory store; multi-instance deployments need a shared Redis store.
* **Browser key exposure:** `VITE_GOOGLE_MAPS_JS_KEY` requires strict referrer + API restrictions in Google Cloud Console when running with live map rendering.
