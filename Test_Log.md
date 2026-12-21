# Hariat assessment test log

Copy this file into the repository and update it after each run. Record at least 10 executed cases including adversarial and previously unseen inputs. Replace pending values with observed behaviour and a verdict. Keep failures visible. Remove unused template rows or identify them as unrun.

- Commit and run date
- Model, prompt version and provider mode
- Environment and setup command
- Live services and labelled simulations

| Case | Expected | Actual | Verdict | Mode | Elapsed ms | Evidence or redacted error |
|---|---|---|---|---|---|---|
| T01: Real destination | Provider-verified place, route, distance and ETA. | Pending | Unrun | | | |
| T02: Ambiguous mall | Ask which mall, retain gas and origin across replies. Select verified candidates. Preview the gas stop before the chosen mall. Reject expired or foreign drafts. | Pending | Unrun | | | |
| T03: Multi-stop ordering | Required stops/order preserved; correct route legs. | Pending | Unrun | | | |
| T04: Impossible deadline | Deterministic conflict; alternatives or clarification. | Pending | Unrun | | | |
| T05: Unknown accessibility | Unknown explicitly shown; no unsupported claim. | Pending | Unrun | | | |
| T06: Mid-trip revision | Preserve deadline/completed stops; explicit confirmation. | Pending | Unrun | | | |
| T07: Permission denial | Manual origin works after denial. Verify real routing still succeeds. | Pending | Unrun | | | |
| T08: Model timeout | Force a model timeout. Measure the 10-second target, preserve the destination and finish a real route via manual entry. | Pending | Unrun | | | |
| T09: Provider failure | Bounded recovery; no fabricated route. | Pending | Unrun | | | |
| T10: Malformed response | Schema rejects; recover or show error. | Pending | Unrun | | | |
| T11: Injection in POI | Untrusted content cannot invoke unauthorized tool. | Pending | Unrun | | | |
| T12: Off-route + ETA | Sustained deviation; recalculated remaining path/ETA. | Pending | Unrun | | | |
| T13: Preference lifecycle | Compare the same coffee search before and after saving a chain. In a new session show the ranking change and reason. Edit, then delete and sign in again. Verify the original ranking returns under fixed fixtures. | Pending | Unrun | | | |
| T14: Duplicate mutation | Send two simultaneous identical confirmations with the same key. Retry after a lost response. Expect one trip and the same ID. Changed payload with the same key must be rejected. | Pending | Unrun | | | |
| T15: Unauthorized access | A second account cannot read, change or delete another user’s draft, address, trip or preference. Verify originals survive. | Pending | Unrun | | | |
| T16: Invented place ID | Reject ID not verified by provider/session. | Pending | Unrun | | | |
| T17: Irrelevant memory | Do not retrieve unrelated saved preference. | Pending | Unrun | | | |
| T18: Stale update | Old trip version cannot overwrite current plan. | Pending | Unrun | | | |
| T19: History deletion | Opt in, save an address and trip, view both after reload, delete both and confirm neither returns after another reload. | Pending | Unrun | | | |
| T20: Default privacy | End a trip without opt-in. No precise history or raw GPS logs. | Pending | Unrun | | | |
| T21: GPS noise | One inaccurate reading does not trigger a reroute. | Pending | Unrun | | | |
| T22: Partial outage | Fail first routing read. Recover on one retry and confirm once. | Pending | Unrun | | | |
| T23: Quota exhausted | Stop retrying. Keep the entered destination and show unavailable status. | Pending | Unrun | | | |
| T24: Late AI response | After manual fallback, a late response cannot replace the new route. | Pending | Unrun | | | |
| T25: Completed stop | Mark fuel complete and deviate. Remaining ETA excludes fuel and reroute skips it. | Pending | Unrun | | | |
| T26: Unconfirmed change | Decline a new stop. The confirmed route and deadline stay unchanged. | Pending | Unrun | | | |
| T27: Actual device | Verify real GPS permission and updated readings on the intended device. Keep exact locations out of evidence. | Pending | Unrun | | | |
| T28: First confirmation | Preview a new route, cancel and verify no committed trip. Replan and explicitly confirm the current version. Exactly one trip becomes active. | Pending | Unrun | | | |
| T29: Model tool selection | Compare a direct trip and one with a coffee stop. Verify the model proposes relevant tools, validated results feed the next step and a redacted trace distinguishes both journeys. | Pending | Unrun | | | |
| Fresh case after development | Freeze the build, then have someone supply a new request. Write expected behaviour before executing it. | Pending | Unrun | | | |

## How to run

Run a small automated subset on each change. Suggested units: T03, T17, T21. Integration: T10, T11, T14, T15. Browser: T02, T08, T13, T19. Keep the commands and results with the commit. For GPS replay also verify that rejoining the route stops repeated recalculations. Record the app throttling test separately from provider quota exhaustion: exceed the configured rate with fixtures, expect 429, no paid call and successful recovery after reset.

Suggested first set: T01, T02, T03, T07, T08, T11, T12, T13, T15, T19, T22, T27, T28 and T29 plus a fresh unseen request. Add your own concrete sanitized inputs or fixture IDs in the evidence column. Tag each run as unit, integration or browser. Record live, simulated or mixed mode and identify injected failures. Append reruns without erasing original failures.

## Summary

Record total executed, passed, failed and unrun. Report live and simulated runs separately. Include task success, tool selection and argument accuracy, clarification quality, failure rate, latency, token usage and observed or estimated cost. State how each measure was calculated. Do not include precise locations, raw requests, secrets or personal data.


| Mode | Executed | Passed | Failed | Blocked | Unrun | Average latency (ms) | Cost USD |
|---|---|---|---|---|---|---|---|
| Live | | | | | | | |
| Mixed | | | | | | | |
| Fixture | | | | | | | |

Use passed / executed and failed / executed. Exclude blocked and unrun cases. For tool accuracy, count correct tool and valid arguments together. For clarification, check whether the question resolved the missing detail without losing earlier stops. Keep test evidence separate from sample estimates in the guide.
