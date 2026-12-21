# Navigation and AI design

**Proposed on Day 1.** Update to match the final commit. Replace examples with real contracts and observations. Keep the diagram accurate.

```mermaid
flowchart TD
  subgraph Client["Browser · untrusted input"]
    UI["React map, GPS and forms"]
  end
  subgraph Server["Express · trusted application boundary"]
    API["REST · session, owner and rate checks"]
    Plan["Planner · validated intent and tool proposals"]
    Gate["Tool registry · schema and policy checks"]
    Maps["Mapping adapter"]
    Store["Trip and preference service"]
    API --> Plan
    Plan -->|Clarification or preview| API
    Store -->|Authorized records| API
    Plan --> Gate
    Gate --> Maps
    Maps -->|Validated results| Plan
    API -->|Manual route| Gate
    API -->|Confirm version or manage data| Store
    Store -->|Relevant preferences| Plan
    Maps -->|Manual route| API
  end
  UI -->|Request or confirmation| API
  API -->|Clarification or route| UI
  Plan <-->|Minimal context and proposals| AI["External model"]
  Maps <-->|Place and route data| Provider["External map provider"]
  Store --> DB[("Private PostgreSQL")]
```

## One journey

1. Use browser GPS with permission or ask for a manual origin. Keep precise coordinates out of model input. Load only relevant, explicit preferences and display them.
2. Prompt v1 asks the model to extract destination, ordered stops and constraints, ask about ambiguity and propose registered tools only. Validate a strict object such as `{destination:string,stops:string[],deadline:ISO8601|null,clarify:string|null}`. Reject unknown fields and bound lengths and stop count.
3. Allow geocode(text) → candidates, search(category, areaRef) → candidates and route(originRef, orderedRefs) → distance, duration and geometry. Resolve IDs against this user's verified choices. Feed validated results back to the planner. Express computes ETA and checks constraints. Ask which mall before selecting a route.
4. Preview the plan. Only the user's confirmation of the current version can activate it. Apply the same check to material revisions. Filter noisy GPS, refresh ETA and reroute through remaining stops. Stop tracking on completion.
5. Cap rounds and share a 10-second AI deadline. Retry a transient read once if time permits. Ignore late responses. Preserve input on failure. Manual entry bypasses AI. If mapping fails too, show retry without inventing a route.

## Proposed database and REST contracts

Keep short-lived drafts keyed by (user, draft ID) with version, expiry, origin reference, pending ordered stops, candidates, deadline and preview. Clear them on cancellation or expiry. Preserve the last confirmed trip during revisions. Use one transaction for version check, save and idempotency record. Scope keys by user and operation, bind to payload hash, replay identical successes before checking stale versions and reject conflicting reuse. Expire records and avoid duplicating location data.

Users(id) own sessions(token_hash, user_id, expires_at), preferences(user_id, key, value), trips(id, user_id, version, status, destination_ref, deadline_utc, timezone, history_opt_in, expires_at) and optional saved_addresses(id, user_id, label, expires_at). Stops(trip_id, position, place_ref, visit_minutes, completed_at) belong to trips. Evaluation_events(run_id, case_id, tool, outcome, ms, cost) exclude location and identity. Add migration paths, types, foreign keys, uniqueness and deletion rules.

Illustrative exchanges with synthetic IDs. Precondition: o1 is a verified session origin. Candidate labels and map geometry omitted for space. An unresolved destination is allowed while clarifying. Only route with verified references for every stop. A clarification starts a new turn, excluding user think time from the AI timeout. Use authenticated sessions and derive the owner server-side.

| Request | Response |
|---|---|
| POST /api/trips/plan {"originRef":"o1","text":"the mall via gas"} | 200 {"draft":"d1","version":1,"question":"Which mall?","choices":["m1","m2"],"pending":["gas"]} |
| POST /api/trips/plan {"draft":"d1","version":1,"choice":"m1"} | 200 {"draft":"d1","version":2,"question":"Which gas station?","choices":["g1","g2"]} |
| POST /api/trips/plan {"draft":"d1","version":2,"choice":"g1"} | 200 {"draft":"d1","version":3,"via":["g1"],"destination":"m1","distanceM":5200,"durationS":600} |
| POST /api/trips/confirm with Idempotency-Key and {"draft":"d1","version":3,"confirmed":true} | 201 {"id":"t1","status":"active"} or 409 for stale version |
| PUT /api/preferences/coffeeChain {"value":42} | 422 {"error":"Expected a nonempty string"} |
| PUT /api/preferences/coffeeChain {"value":"Bean"} | 200 {"coffeeChain":"Bean"} |
| GET /api/preferences | 200 {"coffeeChain":"Bean"} |
| DELETE /api/preferences/coffeeChain | 204 with no body |
| GET /api/history | 200 {"addresses":["a1"],"trips":["t0"]} for earlier opted-in records |
| DELETE /api/history/trips/t0 or /api/history/addresses/a1 | 204 with no body |

Manual mode uses POST /api/trips/plan with `{"mode":"manual","originRef":"o1","stops":["g1"],"destinationRef":"m1"}` and returns a versioned preview. Skip the model entirely. Route location updates through the mapping adapter using only remaining stops. Document final GPS, manual and error exchanges including 403/404 for unauthorized resources and 429 for throttling.

## Finish after testing

Record [model/provider and version, map services, prompt and schema paths, supported generation parameters, tool limits, fallback settings]. From the logs report [sample size, latency, failures, token and mapping costs, limitations]. Separate live and simulated results.

## Extensions to document

Mark each as built, simulated or design only. Explain differences from these proposals.

| Area | Integration and safe fallback |
|---|---|
| B · Constraints | Score provider routes against hard limits then preferences. Explain infeasibility and ask before relaxing limits. |
| C · Voice | Send confirmed transcripts through the same planner. Support interruption, clarification and touch fallback when safe. |
| E · ETA | Compare provider times with progress. Label simulated ranges and revert to provider ETA if uncertain. |
| F · Disruptions | Compare sourced alerts with route segments. Show source and impact, label simulations and request confirmation. |
| G · Images | Extract tentative sign details for review. Discard images and defer to official rules. |
| H · Local knowledge | Retrieve dated notes by place ID. Cite passages and abstain on stale or absent evidence. |
| I · Evaluation | Run redacted fixtures on each change. Track task, tool and clarification quality, failures, time and spend. Block regressions. |
| J · Security | Enforce authorization and tool policy outside the model. Reject injected actions and test malicious provider text. |
