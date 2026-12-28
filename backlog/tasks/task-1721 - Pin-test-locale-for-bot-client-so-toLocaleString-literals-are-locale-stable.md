---
id: TASK-1721
title: Pin test locale for bot-client so toLocaleString literals are locale-stable
status: Done
assignee: []
created_date: '2026-12-09T01:48:41Z'
updated_date: '2026-12-28T13:08:15Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1693000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR 2899 (TASK-1658) fixed one literal in extendedViews.test.ts that pinned an en_US minus. The same class remains: literal grouping separators, e.g. "1,063" in embed.test.ts (lines 184, 185, 231, 282) and "128,000" in views.test.ts (lines 581, 634, 635, 663). These pass under he_IL and en_US but go red under locales that group differently (de_DE, fr_FR).
What: pin the bot-client vitest process locale once (env LANG/LC_ALL in the vitest config or a setup file), so the whole class is closed, not one site.
Acceptance: the literals above pass under a non-en locale (e.g. LANG=de_DE.UTF-8) with no per-site change.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Fixed in PR #3166 (aef4c6b7c): prefixed bot-client test/test:watch/test:coverage scripts with LC_ALL=en_US.UTF-8 before Node spawns; verified embed.test.ts and views.test.ts pass under LANG=de_DE.UTF-8 LC_ALL=de_DE.UTF-8.
<!-- SECTION:NOTES:END -->
