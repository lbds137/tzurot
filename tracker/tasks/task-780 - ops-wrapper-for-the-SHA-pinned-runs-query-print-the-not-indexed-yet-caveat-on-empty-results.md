---
id: TASK-780
title: >-
  ops wrapper for the SHA-pinned runs query - print the not-indexed-yet caveat
  on empty results
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-08-27T01:20:00Z'
updated_date: '2026-12-14T01:40:45Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 780000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the empty-runs-query-read-as-absence miss recurred 2026-08-26 (an empty actions/runs?head_sha result minutes after a push was read as proof the review workflow never dispatched - cost two CI cycles and an owner escalation) even though 05-tooling.md documents the not-indexed-yet caveat. The warning lives in the doc, not at the point of use.

Fix shape: add pnpm ops gh:runs-for-sha (default HEAD, --sha override) wrapping the actions/runs?head_sha=... query. When the result is EMPTY and the commit is younger than ~10 minutes (git show -s --format=%ct), print a NOT-INDEXED-YET warning naming the re-query rule instead of bare empty output; otherwise print the run list as the raw query does. Update docs/reference/tooling/pr-monitoring.md § Outcomes — plus the one-sentence mention in the 05-tooling.md PR Monitoring stub — to name the wrapper as the decision-point tool for the run-list check.

Acceptance: empty result within the freshness window prints the caveat; empty result on an old commit does not; populated results pass through unchanged; unit test covers all three.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
author: digest-pass
created: 2026-09-04 19:38
---
Pass 2026-09-04 (TASK-888 half 1, priority-low digest): KEEP. Confirmed no such wrapper exists yet — the exact failure mode it would prevent (an empty `actions/runs?head_sha=...` result misread as "review workflow never dispatched") is documented as having recurred once already after the doc-only fix, costing two CI cycles and an owner escalation. Evidence: `git grep -n "runs-for-sha" packages/tooling/src` → 0 matches.
---
author: tzurot-b
created: 2026-12-02 17:50
---
Observation falsifies the freshness-window half of the rule. 2026-12-02, PR #2865: the CI run on head SHA e7aa9e7e was created 17:26:04 and completed success, yet at ~17:36-17:40 (10-14 min after run creation — past the ~10-min window this task's rule treats as "old commit = empty is real absence") `gh api "…/actions/runs?head_sha=e7aa9e7e…"` returned `total_count: 0`, while `?head_branch=fix/knip-redundant-tooling-entry` and `gh run view <id>` both returned the same byte-identical full SHA with the run present. So `head_sha` can hold a PERMANENT false absence, not just not-indexed-yet; an empty result after the freshness window is no longer evidence of absence either. Same probe, wider blast radius: `gh:ci-gate 2865 --sha <sha>` polled the same query shape, printed "10m — no runs registered yet" while all 22 checks were green, and the monitor had to be stopped by hand. Also measured today: appending `event=pull_request` to the query makes GitHub IGNORE the whole param set (returned the repo-wide 2500-run total against a one-branch filter) — the wrapper must not accept that param.

Amended fix shape: keep the freshness caveat, and add the cross-check fallback — when the head_sha query returns empty, re-query by head_branch (or `gh pr checks`) filtered to the same SHA; if runs appear, print the contradiction and treat head_sha as unreliable instead of printing bare absence. Priority low → medium: the cost is measured (one false alarm, one hand-stopped monitor, ~20 min misdirected watch on PR #2865), not hypothesized.
---
author: tzurot-b
created: 2026-12-02 18:35
---
Follow-up probe narrows WHICH fallbacks are trustworthy. In the same degradation window, `gh run list --workflow <wf> --branch <branch>` (gh CLI) also returned false absence — empty output for a claude-code-review run and a CI run that the API `?head_branch=<branch>` filter returned verbatim (same window, PR #2865); a watcher built on the CLI form blind-waited its full 12-minute bound while both runs sat completed on origin. `gh run list` WITHOUT `--branch` kept working throughout, and `gh pr checks` stayed truthful (it saw all 22 checks green while the branch-filtered run queries saw nothing). So the reliable cross-check set is: API `actions/runs?head_branch=`, `gh run view <id>`, and `gh pr checks`; the unreliable set currently includes API `?head_sha=` and gh CLI `--branch`. The wrapper's fallback should prefer `gh pr checks` / the head_branch API form, and its docs must not suggest `gh run list --branch` as the re-query.
---
<!-- COMMENTS:END -->
