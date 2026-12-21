---
id: TASK-1792
title: Release or fail parent LLM flow job when an attachment child job fails
status: Done
assignee: []
created_date: '2026-12-20T16:26:14Z'
updated_date: '2026-12-21T03:01:11Z'
labels:
  - area:api-gateway
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1755000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: services/api-gateway/src/utils/jobChainOrchestrator.ts:116-121,188-195,496-502 creates BullMQ FlowProducer preprocessing children (audio transcription, image description) with no failure option (failParentOnFailure / ignoreDependencyOnFailure / removeDependencyOnFailure). In BullMQ (moveChildFromDependenciesIfNeeded.lua), a thrown or double-stalled child leaves the parent parked in waiting-children indefinitely, and later removal under removeOnFail count:50 releases the stale parent to run much later. JobFailureListener (services/bot-client/src/services/JobFailureListener.ts:116-153) ignores child job ids because bot-client tracks only the parent. DependencyStep (services/ai-worker/src/jobs/handlers/pipeline/steps/DependencyStep.ts:207-338) and mergeTriggerAttachments (triggerAttachmentMerge.ts:238-288) already tolerate missing child results via NO_RESULT failure stubs.

What: prove the parked-parent behavior against BullMQ in a test first, then configure the matching failure option on preprocessing children so the parent proceeds or fails immediately as expected by existing attachment-failure handling, update stale happy-path-only comments at jobChainOrchestrator.ts:411-413,492-495, and add test coverage.

Acceptance: a BullMQ test demonstrates the unfixed parking behavior and verifies immediate parent release or failure after the fix, plus unit tests pinning the child FlowJob options.
<!-- SECTION:DESCRIPTION:END -->
