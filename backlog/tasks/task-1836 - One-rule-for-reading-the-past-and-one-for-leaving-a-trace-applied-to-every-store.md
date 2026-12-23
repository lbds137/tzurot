---
id: TASK-1836
title: >-
  One rule for reading the past and one for leaving a trace, applied to every
  store
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-12-21T23:23:04Z'
updated_date: '2026-12-23T12:13:45Z'
labels:
  - area:ai-worker
  - size:M
  - state:dependent
dependencies: []
priority: high
ordinal: 1798000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: each store (memories, facts, recent-days digest, other channels, summaries, diagnostics) decides on its own whether a mode applies.

What: two shared predicates driven by turnMode, called by every reader and writer, with a per-store table test that fails when a store is added without stating how each mode treats it; fresh turns also skip the digest and other-channel history; diagnostics record the mode and /inspect shows it.

Acceptance: the table test covers every store; removing one store from the rule reddens it. Depends on TASK-1835.
<!-- SECTION:DESCRIPTION:END -->
