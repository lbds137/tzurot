---
id: TASK-1755
title: >-
  CI: bot-automerged develop commits get no post-merge ci.yml run; dispatch it
  from the automerge job
status: Done
assignee: []
created_date: '2026-12-13T23:06:04Z'
updated_date: '2026-12-14T02:08:53Z'
labels:
  - area:ci
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1721000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: confirms the WATCH from the #2909 Fable review (docs/local/next-pr-lows.md). Runtime evidence, 2026-12-13: all 8 develop PRs merged that day (#2911 #2912 #2913 #2914 #2915 #2917 #2919 #2920) were merged by app/github-actions, and none of their 8 merge SHAs has any workflow run (actions/runs?head_sha query, 0 each). All 15 develop push runs that day were triggered by lbds137 at later board-commit SHAs. Positive control: human pushes to develop do trigger ci.yml. So the GITHUB_TOKEN no-new-run rule is not limited to the default branch (main), contrary to the automerge comment in .github/workflows/claude-code-review.yml (lines ~415-422 on develop, "no push-triggered workflow on the default branch needs restarting"). A following human board push masks the gap today; with none, the merged code has no post-merge CI and release:develop-ci reads an older run.

What: after a successful Merge in the automerge job, dispatch ci.yml on the PR base ref (workflow_dispatch is exempt from the GITHUB_TOKEN rule; needs actions: write on that job). Correct the comment to say the rule applies to every branch. Protected .github file: visible subagent. claude-code-review.yml is under guard:workflow-sync, so it lands via a main-cut branch (PR to main, Lila approves), never develop-first (08-tooling-internals.md § Guards).

Plan (2026-12-13, two PRs; found while speccing):
- A, develop PR: a bare dispatch would skip board-only classification and force every path-filtered step (ci.yml force-ons on github.event_name == workflow_dispatch), and release:develop-ci would never see it (develop-ci.ts:54 queries event=push). So ci.yml gains an optional workflow_dispatch input `before` (the develop SHA before the merge) feeding the classifier and paths-filter base, force-ons apply only when before is empty, the develop concurrency key includes the event name, and develop-ci.ts counts workflow_dispatch runs.
- B, main-cut PR after A merges: port Seyag's post-merge job (its own job holding actions: write; gated on a merged output and base == develop). The automerge job records develop's SHA before merging; post-merge runs `gh workflow run ci.yml --ref develop -f before=<sha>`. Correct the comment. Fold the comment lows on this file from docs/local/next-pr-lows.md; decline the "restrict the automerge if to develop" low (a stacked PR merging into its reviewed base is intended). That PR gets no claude-review (the action skips itself on a change to its own file), so run a local fresh-context review before push; it merges by hand on Lila's word, then develop is resynced to main. Carried from #2922 review: dispatch only for GITHUB_TOKEN (automerge-job) merges; an owner-token merge already starts a push run, and push and dispatch runs at one SHA no longer share a concurrency group, so dispatching there too would run full CI twice.

Acceptance: the next bot-merged develop PR shows a ci.yml run (event workflow_dispatch) at develop's tip right after its merge (dispatch takes a ref, so a merge landing in between moves the SHA), classified like a push run, and release:develop-ci reads it. Not expected: one run per merge SHA (a dispatch tests develop's tip at dispatch time, which may be a later merge's SHA; its before..tip diff still covers the earlier merge). Unit A shipped as #2922 (2026-12-14). Unit B shipped as #2924 (merged to main dba611100, develop resynced df77c69a0, 2026-12-13); only the acceptance run is left. If the first dispatch gets 403/404, add `contents: read` to the post-merge job.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Acceptance verified 2026-12-13: dispatch run 49192160293 (before=782dd020a) classified like a push (9 changed files, board_only=false), all green; post-merge dispatch from #2926 started run 49196221348 with no 403, so contents: read is not needed; release:develop-ci reads dispatch runs.
<!-- SECTION:NOTES:END -->
