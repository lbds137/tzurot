---
id: TASK-1646
title: 'cloud-test: skip the base push when the ref is already at HEAD'
status: To Do
assignee: []
created_date: '2026-12-03T22:42:12Z'
labels:
  - area:ci
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1619000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: relaunching on a tree whose cloud-test/base-<sha10> ref already exists makes the base push a no-op, and the pre-push hook then receives empty stdin — observed once as a confusing first-attempt failure on the r2-era rerun (the hook took a different arm mid-rerun); fresh base pushes in later rounds did not hit it. The trap recurs on every same-tree relaunch.

What: cloud-test skips the base push when ls-remote shows the ref already at HEAD, or the pre-push hook empty-stdin path is made to take the same scratch arm as a normal cloud-test push (pick one, record why).

Acceptance: relaunching cloud-test on an already-pushed base ref proceeds through the same checks as a fresh launch, with no empty-stdin arm divergence; a fresh push is unchanged.
<!-- SECTION:DESCRIPTION:END -->
