# Security & Privacy — Nav AI Planner (`nav-ai-planner`)

Security and privacy controls in **Nav AI Planner (`nav-ai-planner`)** are enforced on the Express + PostgreSQL server boundary rather than in prompt instructions or client code.

---

## 1. Threat Model & Verification Matrix

| Threat | Implemented Control | Verification |
|---|---|---|
| **Session hijacking or logout replay** | `crypto.scryptSync` (16-byte random salt, `timingSafeEqual`); 256-bit random token in `hariat_sid` (`HttpOnly`, `SameSite=Lax`, `Secure` in prod); PostgreSQL `sessions` stores only HMAC-SHA256 `token_hash` (24h TTL); logout deletes the DB row; `/demo-login` returns `403` in production. | `TC-01` |
| **Cross-Site Request Forgery (CSRF)** | `csrfOriginCheck` (`server/src/auth/session.ts`) inspects `POST`, `PUT`, `DELETE`, and `PATCH` on `/api/*` and rejects mismatched `Origin` (or fallback `Referer`) headers against `CLIENT_ORIGIN` with `403`. | `TC-02` |
| **Inaccurate GPS or spoofed coordinates** | `POST /api/places/origin-gps` and `POST /api/trips/:id/location` reject `accuracyM > 150` with `422`, strip street/house numbers into `"Near ..."` area labels, and keep raw lat/lng out of LLM prompts. `POST /api/saved-addresses` accepts only owned `placeRef` tokens, never raw client coordinates. | `TC-03`, `TC-14`, `TC-16` |
| **LLM coordinate fabrication or cross-user ref tampering** | Server mints user-scoped opaque refs (`o_*`, `p_*`, 2h TTL) in `session_place_refs`. `getOwnedPlaceRefs` rejects invented, expired, or foreign refs with `400` (`UNOWNED_PLACE_REF`). | `TC-05` |
| **Duplicate commits or stale-draft overwrites** | `POST /api/trips/confirm` requires `confirmed: true`, matching draft `version`, and an `Idempotency-Key` header inside a PostgreSQL transaction with `pg_advisory_xact_lock` and `FOR UPDATE`. Payload changes or stale versions return `409`; expired drafts return `410`. | `TC-06` |
| **Prompt injection via untrusted place text** | `search_places` strips nested delimiter tags and wraps external text in `<untrusted_place_data>...</untrusted_place_data>` (`server/src/ai/tools.ts`). Only 5 read/drafting tools exist (no delete, preference write, confirm, URL, SQL, or shell tools); unknown tools fail with `UNKNOWN_TOOL`; `finalize_trip_draft` requires a matching verified route from the same run. | `TC-09` |
| **Silent preference inference or sensitive trait storage** | `PUT /api/preferences/:key` requires `consentConfirmed: true` (`422` if missing/`false`) and enforces a 3-key non-sensitive allowlist (`coffeeChain`, `avoidTolls`, `accessibilityNeed`) in both Zod and PostgreSQL `CHECK` constraints (`400` otherwise). | `TC-11`, `TC-12` |
| **Unwanted trip-history retention** | `historyOptIn` defaults to `false`. Completing, cancelling, or replacing an opted-out trip immediately deletes the `trips` row (cascading to `trip_stops`). | `TC-13` |
| **Cross-user data access or mutation** | Every query on `session_place_refs`, `trip_drafts`, `trips`, `trip_stops`, `preferences`, `saved_addresses`, and `idempotency_keys` filters by `user_id = req.authUser.id`. Cross-user reads return empty lists; mutations return `404`. | `TC-05`, `TC-14`, `TC-16` |
| **Incomplete personal-data erasure** | `DELETE /api/privacy/data` requires `{ confirmDelete: true }` (`422` otherwise) and atomically wipes all user-owned records while preserving anonymized telemetry. | `TC-15` |
| **SQL injection, DoS payloads, or quota runaway** | Parameterized `pg` queries (`$1, $2, ...`) everywhere; least-privilege DB role (`hariat_app`); `64kb` JSON limit; `x-powered-by` disabled; `express-rate-limit` (60 req/min on `/api`); daily Maps cap in `api_usage_counters` (`MAPS_DAILY_CALL_CAP=75`/service/day). | `TC-01`–`TC-16` |

---

## 2. Data Collected

* **Account & Session:** Username, salted `scrypt` password hash (`users`), and HMAC-SHA256 session token hash (`sessions`).
* **Location & Trip State:** Short-lived opaque place/origin refs (`session_place_refs`), versioned route drafts (`trip_drafts`), active trip + stops (`trips`, `trip_stops`), and user-chosen saved addresses (`saved_addresses`). Area-level `"Near ..."` labels are shown in UI badges, history, and LLM context instead of raw street numbers. **Zero raw GPS history is persisted:** live active-trip coordinates sent to `POST /api/trips/:id/location` are checked transiently in memory for accuracy (`<=150m`) and off-route (`>75m`) rerouting, never saved to a GPS breadcrumb table, and never overwrite stored trip origins (`TC-16`).
* **Explicit Preferences:** Only user-confirmed entries from the 3-key allowlist (`coffeeChain`, `avoidTolls`, `accessibilityNeed`) plus `consent_given_at` (`preferences`).
* **Operational & Evaluation Records:** Idempotency replay keys (`idempotency_keys`), daily provider call counts (`api_usage_counters`), and strictly anonymized diagnostics (`evaluation_events`: prompt version, latency, outcome, token counts, cost—no `user_id`, coordinates, or raw prompts).
* **Sent to External Providers (Live Mode Only):**
  * **OpenAI Responses API:** Minimized JSON context (user request, active preferences, opaque refs, `"Near ..."` origin label, timezone/deadline) with `store: false` so OpenAI does not retain responses.
  * **Google Maps Platform:** Geocode/search query text and coordinates/place IDs needed for routing, using strict `X-Goog-FieldMask` headers that omit UGC (`photos`, `reviews`).

---

## 3. Retention & TTL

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

## 4. Secrets Hygiene & Least-Privilege Database Access

* **Server-side isolation:** Privileged secrets (`OPENAI_API_KEY`, `GOOGLE_MAPS_SERVER_KEY`, `SESSION_SECRET`, `DATABASE_URL`) live exclusively in `server/.env` and are never bundled into `client/`.
* **Least-privilege DB role (`hariat_app`):** Schema DDL is owned by `hariat_owner` (`MIGRATION_DATABASE_URL`), while the Express runtime connects exclusively as `hariat_app` (`DATABASE_URL`) with `SELECT, INSERT, UPDATE, DELETE` table grants only (no `CREATE`, `ALTER`, `DROP`, or superuser privileges).
* **Git hygiene:** `.gitignore` blocks `.env`, `.env.*`, and `*.log`; only the blank `.env.example` template is committed.
* **Sanitized logging:** `logSanitizedError` (`server/src/ai/llmProvider.ts`) prints single-line error summaries (`status`, `code`, `name`, truncated message) with `sk-*` keys and `Bearer` tokens redacted. Raw prompts, full provider payloads, and GPS traces are never logged.
* **Browser Maps key scoping:** When live map tiles are enabled, `VITE_GOOGLE_MAPS_JS_KEY` is exposed to the browser by necessity and must be locked in Google Cloud Console to the exact HTTP referrer origin and Maps JavaScript API only.

---

## 5. User Inspection & Deletion (`Delete my data` / `DELETE /api/privacy/data`)

* **Inspect stored data:** `GET /api/privacy/summary` returns live counts of stored preferences, saved addresses, opted-in history trips, active trip status, and retention windows for the authenticated user.
* **Explicit confirmation gate:** The UI **`Delete my data`** action calls `DELETE /api/privacy/data` and requires `{ "confirmDelete": true }`; missing or `false` returns `422`.
* **Atomic wipe:** Inside one PostgreSQL transaction, the server deletes all rows owned by `req.authUser.id` in `preferences`, `saved_addresses`, `trips` (cascading to `trip_stops`), `trip_drafts`, `session_place_refs`, and `idempotency_keys`.
* **Post-purge state & redacted eval traces:** The user's login remains active, all summary counts drop to `0`, and strictly anonymized/redacted `evaluation_events` traces (containing no `user_id`, coordinates, or raw prompts) remain untouched for aggregate regression diagnostics (`TC-15`).

---

## 6. Known Limitations

* **No background TTL sweeper yet:** Expired rows are excluded from every query via `expires_at > NOW()`, but physical removal from PostgreSQL still needs a scheduled `DELETE ... WHERE expires_at <= NOW()` job.
* **Single-instance rate limiting:** `express-rate-limit` uses its default in-memory store; multi-instance deployments need a shared Redis store.
* **Browser key exposure:** `VITE_GOOGLE_MAPS_JS_KEY` requires strict referrer + API restrictions in Google Cloud Console when running with live map rendering.
