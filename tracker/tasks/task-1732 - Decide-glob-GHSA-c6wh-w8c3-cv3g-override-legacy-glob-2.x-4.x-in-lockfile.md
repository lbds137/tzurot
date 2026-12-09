---
id: TASK-1732
title: Decide glob GHSA-c6wh-w8c3-cv3g override (legacy glob 2.x-4.x in lockfile)
status: To Do
assignee: []
created_date: '2026-12-09T18:26:55Z'
labels:
  - area:deps
  - size:M
  - state:owner
dependencies: []
ordinal: 1703000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: GitHub advisory GHSA-c6wh-w8c3-cv3g (medium) lists glob <= 14.0.5 as vulnerable, patched in 14.0.6. The develop lockfile carries legacy glob 2.1.1, 3.3.3 and 4.0.3, which fall inside that range. Not overridden in beta.257: forcing 2.x-4.x to 14.x is a major-version jump across consumers that are not checked yet.
What: find which packages pull the legacy glob copies, decide whether a pnpm.overrides entry or a consumer upgrade is the fix, test the change, then close the advisory.
Acceptance: pnpm ops security:advisories no longer lists GHSA-c6wh-w8c3-cv3g, and the suite stays green.
<!-- SECTION:DESCRIPTION:END -->
