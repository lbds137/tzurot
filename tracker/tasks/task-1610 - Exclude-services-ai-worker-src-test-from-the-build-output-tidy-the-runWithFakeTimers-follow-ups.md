---
id: TASK-1610
title: >-
  Exclude services/ai-worker/src/test from the build output; tidy the
  runWithFakeTimers follow-ups
status: To Do
assignee: []
created_date: '2026-11-30T00:01:00Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1599000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: services/ai-worker/tsconfig.json includes src/**/* and excludes only *.test.ts/*.spec.ts (tsconfig.json include/exclude), so test-only helpers compile into dist: dist/test/ holds fakeTimers.js and setup.js (and mocks/), each importing vitest. Nothing at runtime imports them, but the build ships test code.

What:
1. Exclude src/test/** from the ai-worker build tsconfig while keeping it covered by tsconfig.spec (typecheck:spec must still check the helpers). Check sibling services for the same shape.
2. PR 2843 round-4 nit: in services/ai-worker/src/services/ReferencedMessageFormatter.test.ts, move the ../test/fakeTimers.js import out of the middle of the ./ import run.
3. PR 2843 round-4 nit: runWithFakeTimers JSDoc (services/ai-worker/src/test/fakeTimers.ts) should say that a caller already on fake timers also has its own earlier-scheduled timers drained.

Acceptance: dist/test/ absent after pnpm --filter @tzurot/ai-worker build; typecheck and typecheck:spec green; ai-worker tests green.
<!-- SECTION:DESCRIPTION:END -->
