---
id: TASK-901
title: >-
  claude-review posts nothing on test-heavy PRs: the reviewer spends its turns
  on denied pnpm test calls
status: Done
assignee: []
created_date: '2026-09-06T04:31:00Z'
updated_date: '2026-12-23T06:15:41Z'
labels:
  - area:ci
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 899000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: on #2349 (a 30-file tooling PR with ~3,300 tests) the claude-review job completed four times in a row without posting a comment (permission_denials_count 8, 10, 12, then a debug attempt), so the check stayed red on a valid PR. A mention-triggered review of the same commits reported that its pnpm test calls were rejected as requiring approval; the review workflow allowlist is gh-only, so a reviewer that decides to run tests burns its turns on denials and never reaches gh pr comment. The failure shape is invisible from the streamed log (the action hides the SDK stream even in debug mode).
Fix shape: in .github/workflows/claude-code-review.yml either add a prompt line telling the reviewer that tests are CI-verified and it must not run them, or allow Bash(pnpm --filter * test:*) so the calls succeed. Both are workflow-sync changes and must land via a main-cut branch (guard:workflow-sync). Verify by rerunning the review on a PR that previously went silent.
Acceptance: a PR of that shape gets a posted review on the first run; the Verify a review was posted step passes.
<!-- SECTION:DESCRIPTION:END -->

Second data point: #2350 (a 62-file runtime PR, five review rounds) — the review job completed without posting on three of its six runs; each rerun posted. The posted-review guard step now fails the job explicitly, so the silent case is at least visible.

Third data point: #2351 (a 55-file runtime PR, six review rounds) — silent on three of its nine runs (the round-1, round-3, and round-5 pushes), every rerun posted, each silent run failed at the Verify a review was posted step at 2m40s to 4m54s. Three PRs in a row now; the shape is stable and the fix is the workflow-sync change above.

Fourth data point: the beta.219 release PR #2359 (189 files, the holistic second look the release process exists for) — silent on its first run, failed at Verify a review was posted at 4m17s; rerun issued. Every feature PR of the day (#2352, #2356, #2357, #2358) posted on every run, so the silent shape now correlates with diff size rather than with test-heaviness alone. The fix still rides a main-cut branch; #2353 (the pending claude-code-action bump) is the natural vehicle since it already edits both workflow files.

Scheduled by the 2026-09-09 mining run (proposal R9): ride the NEXT main-cut PR. Nine silent completions across two windows since filing; detection works every time, only the fix is missing, and it keeps slipping because it cannot land develop-first.

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
The review prompt on main tells the reviewer that CI runs the tests and that it must not run them (.github/workflows/claude-code-review.yml, grep 'Do NOT run').
<!-- SECTION:NOTES:END -->
