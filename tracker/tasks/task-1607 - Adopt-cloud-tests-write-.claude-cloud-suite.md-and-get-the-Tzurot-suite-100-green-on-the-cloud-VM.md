---
id: TASK-1607
title: >-
  Adopt cloud tests: write .claude/cloud/suite.md and get the Tzurot suite 100%
  green on the cloud VM
status: In Progress
assignee:
  - tzurot
created_date: '2026-11-29T17:52:00Z'
updated_date: '2026-11-30T02:29:00Z'
labels:
  - area:tooling
  - size:L
  - state:ready
dependencies: []
priority: high
ordinal: 1597000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: heavy test runs are now the main load on the Deck, and Lila wants them moved to the cloud VM (relayed by Deck, 11-29). Leket, MC and DP already run their suites there via `.claude/cloud/suite.md` plus `cloud-test` (`~/.local/bin/cloud-test`; sibling shape in `~/Projects/leket/.claude/cloud/` with setup.sh, step0.md and suite.md). Tzurot has no `.claude/cloud/` directory, and a tracker search for cloud-test, suite.md, cloud suite and cloud VM found no task covering adoption.

What: write `.claude/cloud/suite.md` (plus setup/step0 if the shape needs them) for Tzurot, with the Node 24 and pgvector Postgres setup from doc-108 and the tzurot-orchestration Cloud dispatch step 0, and the suite composition (unit `pnpm test`, the component tier, and `pnpm quality`; the integration tier only where the VM supports it). Then iterate until the suite runs 100% green on the VM. The adoption shape is in DP TASK-383's notes (`~/Projects/deck-platform/tracker/tasks/task-383*`).

Acceptance: a cloud run on an exact pushed tree is 100% green and `cloud-test record RUN` ingests it, so `push-gate` accepts it as the push-gate stamp under the 11-26 rule (exact tree only, per repo, no .md fuzz). The spec files land through a PR, because `.claude/` is review-gated. Related tasks: TASK-1556 (cloud-launch adoption), TASK-1109 (cloud permission mode), TASK-1212 (seyag plugin on the VM).

Queue: right after the cloud-guard vendor PR.
<!-- SECTION:DESCRIPTION:END -->
