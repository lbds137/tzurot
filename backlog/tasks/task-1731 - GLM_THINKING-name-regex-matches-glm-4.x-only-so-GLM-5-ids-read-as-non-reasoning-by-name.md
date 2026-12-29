---
id: TASK-1731
title: >-
  GLM_THINKING name regex matches glm-4.x only, so GLM 5 ids read as
  non-reasoning by name
status: Merged
merged_into: TASK-1898
assignee: []
created_date: '2026-12-09T17:39:41Z'
updated_date: '2026-12-23T06:40:50Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1702000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: reasoningModelUtils.ts GLM_THINKING is /glm-4\.[5-9]|glm-4\.[1-9][0-9]/i, while modelCapabilityPatterns.ts already treats glm-5 as reasoning. Today the gap is masked: resolvesAsReasoningModel (ModelFactory.ts) ORs in the capability answer, and the only other caller is the isReasoningModel field of the LLMInvoker.ts dynamic-timeout log line, which reports false for glm-5.3-flash and glm-5.4. Found while measuring TASK-1717.
What: extend GLM_THINKING to glm-5 (one shape shared with modelCapabilityPatterns if practical) and add a detectReasoningModelType test for glm-5.3-flash and z-ai/glm-5.4.
Acceptance: isReasoningModel returns true for GLM 5 ids; test red on the old regex.

Folded into TASK-1898 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1898 tracks it.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Review leftovers that belong to this task (read against the code 2026-12-17, still open then):
- L003.1 reasoning model detection: Confirm the two reasoning pattern sets agree, or add a note that the catalog answer is authoritative by design. [ModelCapabilityChecker.ts:127 resolves supportsReasoning from the catalog with buildFallbackCapabilities (:168) using hasReasoningSupportFallback (modelCapabilityPatterns.ts:143), while reasoningModelUtils.ts:130 ...]
<!-- SECTION:NOTES:END -->
