# Security and privacy · proposed controls

Before submission replace each proposal with actual behavior, evidence and gaps. State which providers receive which fields, their retention settings and any limits on deletion. Never paste keys or real trip records here.

| Data | Proposed purpose and lifetime | Verification |
|---|---|---|
| Session and draft | Use an expiring server session. Clear drafts on cancel or expiry. Document actual TTL and cleanup job. | Sign out and try the old session. |
| GPS and destination | Send only required fields to mapping services. Keep live GPS transient. Stop tracking on trip end. Exclude precise traces from logs. | T07, T20, T27 |
| Address and trip history | Default off. Explain opt-in, expiry and any provider storage restrictions. Allow viewing and deletion including dependent stops. | T19, T20 |
| Preferences | Save only explicit choices until edited or deleted. Restrict access by owner and invalidate cached copies. | T13, T15, T17 |
| Model and diagnostics | Minimize trip text, omit identifiers, redact tool traces and keep aggregate metrics. Record actual log expiry and backup policy. | Inspect logs after T11 and T29. |

## Checks before sharing

- Document authentication assumptions. Use secure, HTTP-only session cookies with appropriate SameSite and CSRF protection. Check resource ownership on every operation, including deletion. Test with two users.
- Keep secret keys server-side. Restrict any browser map key by origin and API. Ignore local environment files, scan Git history and rotate exposed secrets. Use parameterized SQL and a least-privilege database role.
- Treat user and provider text as data. Validate model output and tool results. Restrict outbound calls to fixed adapters. Reject invented IDs, arbitrary SQL, URLs and unapproved writes. Test an injected place description.
- Bound requests, model rounds and provider spending. Document actual limits. Verify confirmation, duplicate requests and stale versions. Check that screenshots, logs and video reveal no credentials or home addresses.
