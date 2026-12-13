---
id: TASK-1743
title: Clear three medium css-what Dependabot alerts 212 213 214 in services/website
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-13T14:18:43Z'
updated_date: '2026-12-13T14:49:24Z'
labels:
  - area:website
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1711000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Dependabot alerts #212, #213, #214 (medium, runtime scope, open since 12-10) report css-what below 8.1.0 (vulnerable ranges >=3.0.0 <8.1.0 and >=2.0.0 <8.1.0). Dependabot has opened no PR because css-what is transitive: pnpm-lock.yaml resolves css-what@7.0.0 through svgo@4.1.0 -> css-select@6.0.0 (which pins css-what ^7.0.0), and svgo is pulled by astro@7.4.13 in services/website. Probed on npm 12-13: svgo@4.1.0 is still the latest and depends on css-select ^6; css-select@7.0.0 depends on css-what ^8.0.0; css-what@8.1.0 is the fixed line.

What: Options, pick one after reading the code: (a) a pnpm.overrides entry css-what to >=8.1.0 (major jump under css-select 6, needs a website build and a css selector smoke test); (b) an override of css-select to 7.x if svgo 4.1 accepts it; (c) wait for an svgo release that moves to css-select 7. Verify the choice with pnpm why css-what and a website build, then run the release security preflight (pnpm ops security:advisories).

Acceptance: alerts 212-214 closed by a merged change or a documented accept-with-reason; the lockfile has no css-what below 8.1.0 unless accepted.
<!-- SECTION:DESCRIPTION:END -->
