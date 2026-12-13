---
id: TASK-1631
title: >-
  gh:ci-gate review-existence check false-alarms when the runs-list head_sha
  filter omits a completed review run
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-12-02T19:33:32Z'
updated_date: '2026-12-13T23:16:10Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1615000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: on PR 2866 (2026-12-02, SHA c0101fded9) the gate printed CI_GATE_REVIEW_MISSING — "no Claude Code Review run exists for this SHA after 5m" — while the review had completed green at 1m30s and posted its body. Evidence, all probed 2026-12-02 ~19:45-20:05 UTC: (1) gh api repos/.../actions/runs?head_sha=<full sha> returned total_count 3 (CI x2, Assign PR author) and omitted the Claude Code Review run; (2) the same run queried by id carries head_sha equal to that exact full SHA, event pull_request, completed success — the filter value matches the field it filtered on; (3) gh pr checks listed claude-review pass. parseGateState derives reviewComplete solely from that filtered list (fetchRuns, packages/tooling/src/gh/ci-gate.ts), so an omitted run reads as never-dispatched. The internal reason GitHub indexes this run out of the filter is not observable from here — the shape is. Fix shape: on the review-missing branch, cross-check the check-runs view (gh pr checks --json or the checks API for the SHA) for the review workflow before declaring it missing, and report which source saw what; add a test fixture reproducing the omit-shape. Also update docs/reference/tooling/pr-monitoring.md CI_GATE_REVIEW_MISSING row: re-query by gh pr checks / run-by-id before concluding non-dispatch.
<!-- SECTION:DESCRIPTION:END -->
