---
id: TASK-1954
title: 'Diagnose zero-dispatch PRs: check mergeable before suspecting GitHub'
status: To Do
assignee: []
created_date: '2026-12-25T05:41:11Z'
labels:
  - area:ci
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1912000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR 3090 lost its review dispatch for about 70 minutes while a GitHub-outage hypothesis was pursued; the real cause was the PR turning CONFLICTING (mergeStateStatus DIRTY) when develop moved mid-review - a conflicting PR dispatches NO pull_request workflows while push-triggered CI still runs. What: the first response to missing or zero PR dispatches is gh pr view --json mergeable,mergeStateStatus, before outage theories or retrigger commits; a retrigger commit pushed under a wrong premise must be dropped in the subsequent rebase. Pairs with the pr-ci-dispatch-traps memory (machine-local).
<!-- SECTION:DESCRIPTION:END -->
