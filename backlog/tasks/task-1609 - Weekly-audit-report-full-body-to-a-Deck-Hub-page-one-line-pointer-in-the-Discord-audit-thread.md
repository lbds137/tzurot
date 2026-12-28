---
id: TASK-1609
title: >-
  Weekly audit report: full body to a Deck Hub page, one-line pointer in the
  Discord audit thread
status: Deferred
assignee: []
created_date: '2026-11-29T19:48:00Z'
updated_date: '2026-12-01T21:30:51Z'
labels:
  - area:tooling
  - size:M
dependencies: []
priority: medium
ordinal: 1598000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Deferred on 12-28 (Lila). Trigger: deck-platform TASK-463 closed and DISCORD_AUDIT_REPORT_URL set. Re-check: after:2027-02-01.

Why: owner ruling 11-29 (AUQ, "both, split"): the Discord audit-log thread keeps short event lines (nightly db sync, release blasts, errors), while long reports - first the weekly audit - render as a Deck Hub page with a one-line Discord pointer (e.g. "audit: FAIL, 2 findings -> <hub link>"). The full multi-section audit is unreadable as a Discord message, and the Hub keeps history.

What: the weekly-audit workflow publishes its report to the Hub (machine-local deck-outbox-page or Hub ingestion - pick the path that works from CI, likely a pull from the Deck side since CI cannot reach the tailnet) and posts only a summary line plus link to the thread (DISCORD_AUDIT_THREAD_ID, #2840).

Acceptance: a weekly audit run posts at most ~2 lines to the thread, the full report is viewable on the Hub, and short event posts (syncs, releases, errors) are unchanged. Depends on #2840 merging.
<!-- SECTION:DESCRIPTION:END -->

<!-- 2026-12-01: released stale tzurot-b claim (B parked 11-30); queued behind TASK-1596 -> beta.255 cut -> TASK-671 design -->
