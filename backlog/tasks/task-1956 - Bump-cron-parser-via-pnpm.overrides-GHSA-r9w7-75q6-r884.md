---
id: TASK-1956
title: Bump cron-parser via pnpm.overrides (GHSA-r9w7-75q6-r884)
status: To Do
assignee: []
created_date: '2026-12-25T09:33:55Z'
labels:
  - area:deps
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1914000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: 1 moderate transitive advisory open on the default branch, flagged by GitHub on the 2026-12-25 develop push. cron-parser vulnerable <= 5.10.0, fix >= 5.10.1. Dependabot cannot PR it (transitive-only; pnpm ops security:advisories classifies it Manual override needed), and no dependabot PR exists (checked 12-25 04:50).
What: add a pnpm.overrides entry for cron-parser at the fixed version in the root package.json (match the existing overrides block shape), pnpm install to regenerate the lockfile, verify BullMQ (its consumer) against the bumped transitive via the suite tier, and push. Rides the 3.3.0 release preflight per 05-tooling § Security Advisories.
Acceptance: pnpm ops security:advisories reports 0 open advisories; lockfile shows cron-parser >= 5.10.1.
<!-- SECTION:DESCRIPTION:END -->
