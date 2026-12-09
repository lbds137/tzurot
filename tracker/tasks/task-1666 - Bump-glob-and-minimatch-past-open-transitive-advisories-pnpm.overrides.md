---
id: TASK-1666
title: Bump glob and minimatch past open transitive advisories (pnpm.overrides)
status: Done
assignee: []
created_date: '2026-12-05T03:04:38Z'
updated_date: '2026-12-09T18:02:27Z'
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
Acceptance: Dependabot's open-alert count is 0 after the fix reaches main (alerts track the default branch, main; `security:advisories` cannot show it until TASK-1729, since it excludes tzurot-legacy).

Shipped in #2903 (minimatch override floor 11.0.10; tzurot-legacy glob ^14.0.6). Post-merge check on develop: alerts #210/#211 still open, as expected until beta.257 lands on main - verify 0 then.
<!-- SECTION:DESCRIPTION:END -->
