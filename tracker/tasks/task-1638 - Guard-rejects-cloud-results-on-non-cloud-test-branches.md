---
id: TASK-1638
title: 'Guard: reject cloud-results/** on non-cloud-test/* branches'
status: To Do
assignee: []
created_date: '2026-12-03T17:37:42Z'
updated_date: '2026-12-03T17:37:42Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1619000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the suite flow keeps cloud-results/<run>/ on cloud-test/* branches (never PR'd); nothing mechanical rejects it elsewhere, so a regression that commits it to a feature branch would reach develop unnoticed (round-3 review finding on PR #2879). The sibling-ref report path (tzurot-orchestration § Cloud dispatch) makes the case unreachable by construction, so this is defense in depth, not the primary fix.
What: a cheap pre-push or CI check failing when a push's diff touches cloud-results/ on a branch not matching cloud-test/*.
<!-- SECTION:DESCRIPTION:END -->
