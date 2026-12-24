---
id: TASK-824
title: Nothing surfaces a job_results row stuck in PENDING_DELIVERY
status: To Do
assignee: []
created_date: '2026-08-29 18:41'
labels:
  - 'area:api-gateway'
  - 'size:M'
  - 'state:ready'
dependencies: []
priority: medium
ordinal: 824000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: raised by claude-review on PR 2253 (TASK-821) and accepted as a backlog candidate. That PR stopped the delivery path from confirming a DROPPED result, so a lost reply now honestly leaves its job_results row at PENDING_DELIVERY instead of falsely flipping it to DELIVERED. Strictly better — a silent data loss recorded as success was the bug — but it trades a WRONG invisible state for a CORRECT invisible state. Nothing sweeps, alerts on, or reports a row that has sat PENDING_DELIVERY for hours, so "the honest state" is currently honest to nobody.

Three mechanisms already known to leave such rows, all deliberate: (a) the unknown-job drop in the results-listener path, (b) SingleJobRecovery.discard when a context cannot be rebuilt (channel gone, personality inaccessible, source message deleted, aged out), and (c) since TASK-823 (PR 2723), the late-result recovery `'dropped'` paths in `services/bot-client/src/handlers/lateResultRecovery.ts` (personality unloadable, channel missing, send threw with nothing delivered), each logged at error level with a `reason`. All are correct not to confirm; none leaves a signal anyone reads.

Second cost worth stating: the ai-worker cleanup job deletes only DELIVERED rows, so an unconfirmed row is never reclaimed at all. The leak is slow and bounded by how often delivery genuinely fails, but it is unbounded in time.

Fix shape: NEEDS GROUNDING — check first whether any existing surface already reports this (ops health, the error-channel reporter, an admin command) before building a new one; the schema has an index on (status, completedAt), which suggests a query was once intended. Candidate shapes, none chosen: a periodic count of rows PENDING_DELIVERY older than N minutes posted to the owner error channel; a field in an existing health/ops output; or a cleanup pass that reclaims them after a long grace with a logged count. Whatever is chosen should distinguish "genuinely lost" from "in flight right now" — a row is legitimately PENDING_DELIVERY for the duration of a normal generation.

Acceptance: a job whose reply was never delivered becomes visible to the operator within a bounded window, rather than resting in a state nothing reads; and the row-retention consequence is handled explicitly.

Provenance: reviewer-raised on PR 2253, filed as the accepted backlog disposition — counts against the drain net.

Update 2026-12-23 (PR 3060): the ai-worker cleanup is now hourly and also deletes any row 7 days after it was created, delivered or not. So an undelivered row is no longer kept for good, and whatever this task builds has to act inside those 7 days. Measured in prod before that release: 10 undelivered rows, created between 02-11 and 07-24; the first hourly run after 3.2.0 deploys removes them.

Update 2026-12-24 (TASK-1793): three pieces were deferred to this card on the measured rate (10 undelivered rows in over five months): a reconciler that resends undelivered replies, a bounded retry of failed stream entries, and acknowledging a buffered result only after its delivery. Revisit them if the cleanup warning for undelivered rows appears in prod for rows created after 3.2.0.

Update 2026-12-24 (review of PR 3072): when a worker dies after publishing but before the job completes, the re-run now refreshes the still-pending row and publishes again. The bot has already handled that job, so it drops the second result and logs a genuine loss that did not happen; do not count those log lines as lost replies. For a reroll job the stored rerollMemory is then the second run's, and the first run's memory ids are only in the request. Read from the code, not seen in logs.
<!-- SECTION:DESCRIPTION:END -->
