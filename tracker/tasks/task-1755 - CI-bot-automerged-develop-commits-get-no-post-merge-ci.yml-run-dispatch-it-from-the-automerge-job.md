---
id: TASK-1755
title: >-
  CI: bot-automerged develop commits get no post-merge ci.yml run; dispatch it
  from the automerge job
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-13T23:06:04Z'
updated_date: '2026-12-13T23:19:34Z'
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

Acceptance: the next bot-merged develop PR shows a ci.yml run (event workflow_dispatch) at its merge SHA via the SHA-pinned runs query.
<!-- SECTION:DESCRIPTION:END -->
