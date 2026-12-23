---
id: TASK-1903
title: Clear the domutils advisory (GHSA-qx47-vpjg-465w) in the website build
status: To Do
assignee: []
created_date: '2026-12-23T13:17:54Z'
labels:
  - area:website
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1862000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Dependabot alert 218 (2026-12-23, medium): domutils 3.1.0 to 4.0.2 searches deeply nested documents in quadratic time. The lockfile holds domutils 3.2.2 through astro 7.5.0 > svgo 4.1.0 > css-select 6.0.0 (pnpm why -r domutils), in services/website only. svgo runs on our own SVG files at build time, so no outside input reaches it.

Not carried in 3.1.0: the fix is 4.1.0, a major jump that css-select 6.0.0 does not ask for, so an override needs a website build and a look at the optimised SVGs first.

Reported by a parallel session on 2026-12-23, not re-run here: svgo 4.1.0 with domutils forced to 4.1.2 optimised one small SVG correctly. That is one file, not a site build.

What: check whether a newer astro, svgo or css-select release takes domutils 4.1.0 or later; if not, try a pnpm override and compare the built site.

Acceptance: alert 218 is closed by a fixed lockfile version, or the task records why it stays open.
<!-- SECTION:DESCRIPTION:END -->
