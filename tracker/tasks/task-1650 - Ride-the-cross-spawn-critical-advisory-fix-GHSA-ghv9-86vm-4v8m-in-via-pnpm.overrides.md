---
id: TASK-1650
title: >-
  Ride the cross-spawn critical advisory fix (GHSA-ghv9-86vm-4v8m) in via
  pnpm.overrides
status: To Do
assignee: []
created_date: '2026-12-03T23:35:59Z'
labels:
  - area:deps
  - size:S
  - state:owner
dependencies: []
priority: high
ordinal: 1627000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: security:advisories classifies the one open Dependabot advisory (the critical one the GitHub banner has shown on every push): cross-spawn (transitive) GHSA-ghv9-86vm-4v8m, vulnerable >= 7.0.0 < 7.1.0. It is transitive-only, so Dependabot cannot PR the fix — the release security-preflight rule says such advisories ride in via a manual pnpm.overrides bump. Landed on the same day TASK-1503 shipped; GitHub flags it on the default branch.

What: add pnpm.overrides for cross-spawn >= 7.1.0 in package.json, pnpm install to refresh the lockfile, suite on cloud-test, open the PR. Small override-only diff.

Acceptance: pnpm ops security:advisories reports no open advisories after the fix PR merges; the lockfile resolves cross-spawn >= 7.1.0; no other dep moved in the same PR.

Owner question: should the cross-spawn override PR go out now as its own small fix, before the next release cut?

Recommendation: yes — file it immediately as an override-only PR (cross-spawn >= 7.1.0, lockfile refresh, cloud suite); it is the one open critical advisory, transitive-only so nothing else will PR it, and the release security-preflight rule says such advisories ride in at the first opportunity.
<!-- SECTION:DESCRIPTION:END -->
