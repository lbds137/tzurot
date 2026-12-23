---
id: TASK-1773
title: Copy the owner's prompt logs from prod to dev after each db-sync
status: Done
assignee: []
created_date: '2026-12-17T12:41:42Z'
updated_date: '2026-12-17T19:39:11Z'
labels:
  - area:db
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1737000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: owner request (Lila, 2026-12-17): conversation history already mirrors to dev, so the logs behind it should too, or dev should get what it needs some other way. The prompt replay tool (TASK-1772) needs the exact prompts production sent.

Grounding (read 2026-12-17 at develop 1a7a48dfe):
- llm_diagnostic_logs is in EXCLUDED_TABLES (services/api-gateway/src/services/sync/config/syncTables.ts), reason: ephemeral debug logs, deleted after 7 days.
- Moving it into SYNC_CONFIG is the wrong shape. scanTable in DatabaseSyncService.ts fetches every row of a table from BOTH databases into memory, and these rows are large: a 2026-11-26 export was 34.5 MB for 132 rows, about 260 KB each. The sync is also bidirectional, so dev logs would go to prod, and the hourly cleanup deletes rows without tombstones, so each side would restore what the other had pruned.

What: a separate one-way copy, prod to dev, run after a successful non-dry db-sync in the same handler. It therefore works from the nightly run and from /admin db-sync on either bot.
- Owner rows only (user_id = the configured owner Discord ID). Replay may only use the owner's conversations, and other users' full prompts have no reason to be duplicated in dev.
- Only rows dev lacks, compared by id, created within the retention window. Read and insert in small batches so one batch bounds the memory used.
- Upsert by id so a response_message_ids value patched after the first copy still arrives. Never write to prod, never delete in either database.
- Keep created_at, so dev's own hourly cleanup expires the copies after 7 days.
- A failure here logs and reports a warning; it must not fail or roll back the main sync.
- Report rows copied in the sync summary. Keep the EXCLUDED_TABLES entry, with its reason updated to name this copy. Update the schema comment that says the data does not sync.

Acceptance: tests show that only owner rows inside the window are copied, a second run copies nothing, a dev-only row never reaches prod, a dry run writes nothing, and a copy failure leaves the main sync successful. After it is on dev, /admin db-sync from the dev bot brings the owner's recent prod rows into dev.
<!-- SECTION:DESCRIPTION:END -->

Progress: SHIPPED — PR #2949 merged (rebase onto develop as 2ce918815, 2026-12-17) after 3 review rounds, VERDICT PASS on fda94ceb6, automerge fired with every check green. Round-3 PASS-review lows carried in docs/local/next-pr-lows.md (#2949 entry). TASK-1772 slice 1 unblocked: dev receives the owner's rows on the next non-dry sync.

Data-scope note (review round 1, finding 5 — considered and accepted): the owner's copied rows embed the full assembled prompt, which includes other channel participants' messages, so dev now holds a second copy of that context; a prod-side erasure for a different user (AccountEraserService / retention purge) does not reach these dev-side copies — they expire only on dev's 7-day diagnostic cleanup clock, the same window prod's originals live in, so dev never holds more than prod does. Accepted when the copy shipped; the module header records it for future data-rights audits.
