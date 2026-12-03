---
id: TASK-1645
title: cloud-test setup must fail the run when required installs fail
status: To Do
assignee: []
created_date: '2026-12-03T22:41:51Z'
labels:
  - area:ci
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1618000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the first r3-era cloud run (results branch cloud-test/task-1503r3-953bc80ba-20261203T164721Z-953bc80baf-20261203T164721Z, under cloud-results/<run>/) shows .claude/cloud/setup.sh exiting 0 while required installs failed: apt-get update timed out twice, pgvector was absent, migrations failed, and the integration tier hit missing tables — the run read as completed rather than environment-broken, and the red verdict had to be diffed by hand against cloud-setup.out before it could be discarded. A setup failure that looks like a suite verdict wastes a full run and can mislead the discard-or-rerun call.

What: make setup record required-install failures in its exit code or a marker file the runner reads; on a marked failure the runner refuses to start the suite (or downgrades loudly to a tier the environment can actually run) instead of letting partial integrations produce a false verdict.

Acceptance: a seeded setup failure produces a run that is unmistakably environment-failed (rc or marker naming the failed installs), not a suite green/red; the happy path is unchanged.
<!-- SECTION:DESCRIPTION:END -->
