---
id: TASK-1666
title: Bump glob and minimatch past open transitive advisories (pnpm.overrides)
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-05T03:04:38Z'
updated_date: '2026-12-09T17:35:13Z'
labels:
  - area:deps
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1639000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: security:advisories at the beta.256 wrap shows 2 open transitive advisories - glob GHSA-c6wh-w8c3-cv3g (MEDIUM, vulnerable <=14.0.5, fix >=14.0.6) and minimatch GHSA-3924-r96c-gp9w (LOW, vulnerable 11.0.6-11.0.9, fix >=11.0.10). Dependabot cannot PR transitive-only advisories; the release-preflight rule rides them into a release via overrides, and beta.256 was already cut when the probe ran, so they ride into beta.257.
What: add pnpm.overrides entries glob >=14.0.6 and minimatch >=11.0.10, pnpm install, verify the resolved tree, one PR.
Acceptance: pnpm ops security:advisories reports 0 open advisories.
<!-- SECTION:DESCRIPTION:END -->
