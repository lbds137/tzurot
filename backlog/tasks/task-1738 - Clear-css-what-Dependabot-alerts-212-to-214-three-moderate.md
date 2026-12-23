---
id: TASK-1738
title: Clear css-what Dependabot alerts 212 to 214, three moderate
status: Done
assignee: []
created_date: '2026-12-10T01:34:12Z'
updated_date: '2026-12-23T14:15:46Z'
labels:
  - area:deps
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1708000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: three moderate css-what advisories (GHSA-4x64-245j-54h4, GHSA-2xp8-p559-r942, GHSA-9j36-46c5-8qff) opened on main at the beta.257 merge, 2026-12-10 01:28Z.

What: classify with pnpm ops security:advisories (direct vs transitive) and bump or add a pnpm.overrides entry; ride the fix into beta.258.

Acceptance: alerts 212 to 214 close on main.
<!-- SECTION:DESCRIPTION:END -->
