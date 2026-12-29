---
id: TASK-1635
title: Extract shared coalescing-hold test fixtures module
status: Merged
merged_into: TASK-1883
assignee: []
created_date: '2026-12-03T05:47:00Z'
updated_date: '2026-12-23T06:36:08Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1617000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: claude-review nit on PR 2872 (TASK-1500 structure round) - the colocation move copied ~100 lines of fixtures verbatim into coalescingSaveDrain.test.ts (buildPersonality, buildSlot, buildMessage, buildChannel, buildFanOutInput, buildContext, buildEntry, logger mock), all still present in coalescingHoldability.test.ts. Likely CPD-ratchet hit later.
What: a small test-only module (coalescingTestFixtures.ts or similar) carrying the shared fixture builders + logger mock; both test files import it.
Acceptance: both test files consume the shared module, all three suites green, cpd:filtered shows no new pair.
Promote when: next touch of either test file, or a CPD hit on the fixtures.

Folded into TASK-1883 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1883 tracks it.
<!-- SECTION:DESCRIPTION:END -->
