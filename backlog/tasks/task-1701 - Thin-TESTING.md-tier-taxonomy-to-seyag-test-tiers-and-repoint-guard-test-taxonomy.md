---
id: TASK-1701
title: >-
  Thin TESTING.md tier taxonomy to seyag test-tiers and repoint
  guard:test-taxonomy
status: To Do
assignee: []
created_date: '2026-12-06T15:20:26Z'
labels:
  - area:testing
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1674000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila ruled 11-28 that the test-tier taxonomy moves to Seyag (TASK-1604 description). Seyag shipped references/test-tiers.md (0.3.248) and bin/test-tiers (TASK-283, 0.3.250). Tzurot still holds the canonical block in docs/reference/guides/TESTING.md (canonical-test-tiers markers), and guard:test-taxonomy (packages/tooling/src/dev/check-test-taxonomy.ts, CANONICAL_TEST_TIERS in packages/tooling/src/test/test-tiers.ts:30) checks that block plus the pointer token in 02-code-standards and tzurot-testing. bin/test-tiers is a plugin bin that CI cannot run, so a straight repoint would leave CI with nothing to check. Split out of TASK-1604 on 12-06.
What: design how CI verifies the thinned docs (vendor a copy of the tier list, or check only the pointer), thin TESTING.md to the project wiring (suffix map, PGLite, runner commands, Machloket harness), and repoint the guard.
Acceptance: TESTING.md carries only Tzurot wiring plus a pointer; guard:test-taxonomy passes in CI against the new shape and fails when the pointer is removed.
<!-- SECTION:DESCRIPTION:END -->
