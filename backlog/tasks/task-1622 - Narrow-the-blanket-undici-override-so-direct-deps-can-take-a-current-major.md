---
id: TASK-1622
title: Narrow the blanket undici override so direct deps can take a current major
status: To Do
assignee: []
created_date: '2026-11-30T22:19:00Z'
labels:
  - area:deps
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1608000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: root package.json pnpm.overrides pins "undici": "^6.29.1" for every consumer (added in 278737e27 to patch an advisory). TASK-1585 added undici as a direct bot-client dependency and had to declare ^6.29.1, two majors behind latest (8.x), because the override wins regardless. What: rewrite the override as a range-scoped one (e.g. "undici@<6.29.1": ">=6.29.1"), the shape the other overrides use, then bump bot-client to the current major and re-run its gateway TTS-regen tests. Acceptance: pnpm install --frozen-lockfile clean, bot-client resolves the declared major, security:advisories shows no undici finding.
<!-- SECTION:DESCRIPTION:END -->
