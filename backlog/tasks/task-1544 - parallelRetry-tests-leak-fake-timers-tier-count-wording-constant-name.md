---
id: TASK-1544
title: parallelRetry tests leak fake timers; tier-count wording; constant name
status: Merged
merged_into: TASK-1887
assignee: []
created_date: '2026-11-25T15:25:00Z'
updated_date: '2026-12-23T06:37:20Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1542000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR 2809 review round 6, findings 3-5 (nits).

What: (1) services/ai-worker/src/utils/parallelRetry.test.ts calls vi.useFakeTimers in beforeEach but never vi.useRealTimers in afterEach, so fake timers leak into later describes; add it. (2) State the max vision tier count in one sentence (non-guest at most cap + 2: floor + concrete terminal; guest at most cap + 2: floor + hoist) in the MAX_VISION_FALLBACK_TIERS / composeVisionTiers JSDoc and model-selection-pipeline.md. (3) Consider renaming VISION_ATTACHMENT_CONCURRENCY (services/ai-worker/src/services/multimodal/constants.ts) since on processAttachments it bounds audio and documents too.

Acceptance: afterEach restores real timers; one sentence states the bound; rename done or declined with a reason.

Folded into TASK-1887 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1887 tracks it.
<!-- SECTION:DESCRIPTION:END -->
