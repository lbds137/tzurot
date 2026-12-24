---
id: TASK-1806
title: >-
  Split final-attempt validation fallback: send repeat/echo without memory,
  block leaked thinking
status: In Progress
assignee:
  - Tzurot
created_date: '2026-12-20T16:54:23Z'
updated_date: '2026-12-24T03:39:10Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: high
ordinal: 1769000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: generateWithDuplicateRetry (services/ai-worker/src/jobs/handlers/pipeline/steps/duplicateRetry.ts:89-111,154-170,211-236,275-278) falls through on attempt 3 (or deadline/throw fallback) for echo, duplicate, and onlyThinkingProduced leaked-thinking responses, and GenerationStep (services/ai-worker/src/jobs/handlers/pipeline/steps/GenerationStep.ts:368-467) delivers any non-empty reply and stores memory. Owner ruling (2026-12-20, 06l M3): split them - after three bad tries, a repeat or echo still sends to the user but is NOT remembered; leaked thinking is NEVER shown (user gets a clear notice to try again).

What: (1) tag final-attempt repeat/echo responses so GenerationStep delivers them but skips storeMainDeferredMemory/storeSkippedDeferredMemories; (2) never return leaked-thinking (onlyThinkingProduced) as a deliverable fallback on attempt 3, deadline expiry, or catch fallback - surface a retryable user notice instead.

Acceptance: unit tests in duplicateRetry and GenerationStep pin both splits (repeat/echo delivered with memory skipped; leaked thinking never delivered on attempt 3 or fallback, user receives notice).
<!-- SECTION:DESCRIPTION:END -->
