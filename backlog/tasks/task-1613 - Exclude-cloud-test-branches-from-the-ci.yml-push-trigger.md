---
id: TASK-1613
title: Exclude cloud-test/** branches from the ci.yml push trigger
status: Done
assignee: []
created_date: '2026-11-30T05:19:00Z'
updated_date: '2026-12-28T10:25:27Z'
labels:
  - area:ci
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1601000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: every cloud-test run pushes two branches (cloud-test/base-<sha> dispatch, cloud-test/<run> results), and ci.yml triggers on push to every branch, so each cloud run starts two full CI runs (~7-9 min each) repeating the VM suite. Measured on PR #2846: 10 CI runs for 5 cloud runs (claude-review round 4, finding 1).

What: add branches-ignore: ['cloud-test/**'] (or a negated entry) to the push trigger in .github/workflows/ci.yml. Lands via the normal develop path (guard:workflow-sync covers only claude-code-review.yml and claude.yml, per 08-tooling-internals.md), but confirm that before choosing the branch base.

Acceptance: a cloud-test run on develop starts zero CI runs for its two cloud-test/* pushes; feature-branch pushes still run CI.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3160.
<!-- SECTION:NOTES:END -->
