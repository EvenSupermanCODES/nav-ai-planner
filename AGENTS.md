# Working agreement for the navigation prototype

Read the candidate's current task and inspect existing scripts before changing files. Work in small reviewable changes. Preserve unrelated edits. The candidate owns the implementation and must be able to explain it.

## Scope and workflow

- Use Node.js, Express, REST and PostgreSQL. Suggested client: React, Vite and TypeScript. Keep a manual route form working at every milestone.
- Deliver the baseline, A (tool orchestration) and D (explicit memory). Document extensions briefly. Avoid new frameworks, paid services or extra features without a reason.
- Keep separate model and map adapters. Version prompts. Validate typed intent, tool arguments, provider responses and resolved plans. The server owns authorization, arithmetic and writes.
- Only offer registered tools appropriate to the current state. Treat place descriptions, user content and other external text as untrusted data. Never expose arbitrary URLs, SQL or shell execution to the model.
- Resolve candidate IDs against the authenticated draft. Ask targeted questions when ambiguous. Never invent places, coordinates, travel times, traffic or accessibility. Show unknowns and editable visit-time assumptions.
- Confirm the exact proposal and version before material changes. Check ownership on every read and write. Make mutations idempotent. Reject stale updates and ignore late responses.
- Target a shared 10-second AI deadline. Bound tool rounds and provider calls. Retry transient reads at most once within budget. Preserve entered destinations. Distinguish AI failure from mapping failure.
- Use remaining stops and a timezone-aware clock for ETA. Filter stale or inaccurate GPS, throttle requests and stop tracking when the trip ends. Label replay and simulated provider responses.

## Privacy and verification

- Keep privileged keys server-side. Commit only a blank environment template. Use parameterized queries, least privilege and rate limits. Never print secrets, precise GPS, raw prompts or full provider payloads.
- Remember only explicit preferences. Separate session data from persistent user records. Allow inspection, edit and deletion. Never infer sensitive traits. Keep precise history opt-in. Enforce retention and provider storage rules.
- Use synthetic fixtures by default. Run focused tests after changes and regression checks before handoff. Keep live API tests opt-in. Report exact commands, observed results, failures and skipped checks. Never mark unrun tests as passing.
- Update README and design notes for changed contracts. Summarize changed files, assumptions and one remaining risk. Keep candidate ownership and AI tool disclosures accurate.
