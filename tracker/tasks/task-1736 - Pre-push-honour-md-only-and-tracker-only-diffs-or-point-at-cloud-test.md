---
id: TASK-1736
title: 'Pre-push: honour md-only and tracker-only diffs or point at cloud-test'
status: To Do
assignee: []
created_date: '2026-12-10T01:32:45Z'
labels:
  - area:husky
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1706000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: in the 12-09 release run pre-push ran a ~10 min local suite on a push the docs-only branch should have covered (Deck finding c).

What: find which diff shapes fall through the docs-only branch in .husky/pre-push (md-only, tracker-only) and route them there, or print a run-cloud-test hint instead of starting the local suite.

Acceptance: an md-only or tracker-only push runs no local suite; a probe pins both shapes.
<!-- SECTION:DESCRIPTION:END -->
