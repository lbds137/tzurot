---
id: TASK-1903
title: Clear the six domutils advisories in the website build
status: Done
assignee: []
created_date: '2026-12-23T13:17:54Z'
updated_date: '2026-12-24T15:31:41Z'
labels:
  - area:website
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1862000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Dependabot alerts 218 to 223 (2026-12-23; two high, four medium) all name domutils up to 4.0.2, fixed in 4.1.0. The high ones are GHSA-67qx-9g9r-35qr (nested feed items) and GHSA-42h4-gpjh-8xhf (CPU use in removeSubsets).

Reach: the lockfile holds one copy, domutils 3.2.2, through astro 7.5.0 > svgo 4.1.0 > css-select 6.0.0 in services/website only (pnpm -r why domutils --prod). The website image serves static files from nginx (services/website/Dockerfile, runner stage), so domutils runs at build time only, on our own SVG files.

No upstream fix to wait for yet: svgo 4.1.0 is the latest and asks for css-select ^6.0.0; css-select 7.0.0 asks for domutils ^4.0.2, which admits 4.1.0. So the fix is a pnpm override, a major jump for css-select 6.

Reported by a parallel session on 2026-12-23, not re-run here: svgo 4.1.0 with domutils forced to 4.1.2 optimised one small SVG correctly. That is one file, not a site build.

What: add the override, build the site before and after, and compare the output, SVGs included.

Acceptance: alerts 218 to 223 are closed by a fixed lockfile version, or the task records why they stay open.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Fix merged to develop in PR #3048 (2026-12-23). Mark Done once the next release reaches main and alerts 218 to 223 show as closed.

When to remove the override: once svgo or css-select asks for domutils 4.1.0 or later itself. It is keyed on the whole workspace, so any later dependency that needs domutils 2 or 3 is also forced to 4.

Done 2026-12-24: v3.2.0 reached main and GitHub reports alerts 218 to 223 as fixed.
<!-- SECTION:NOTES:END -->
