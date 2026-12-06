---
id: TASK-1699
title: Reroll re-runs trigger-row writers and re-answers the live anchor text
status: To Do
assignee: []
created_date: '2026-12-06T15:19:28Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1672000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: DependencyStep.ts:164,201-206 and ConversationalRAGService.ts:205 (triggerReferenceWriter.ts:57-80) write the trigger row from the live anchor with no reroll branch, contradicting rerollTurn.ts:7-8 (trigger is never re-persisted); a weigh-in reroll has no triggerMessageId, so a non-empty write falls back to the most recent user row. The worker also derives the turn from the live anchor (RawEnvelopeBuilder.ts:179-218, ContextStep.ts:92), not the stored trigger content passed at rerollTurn.ts:211, so an edited trigger changes what is re-answered. Code-read only (TASK-1604 Reroll retro).
What: skip trigger-row writes under context.reroll (or prove them idempotent) and decide which turn text a reroll answers.
Acceptance: a real-chain reroll test asserts trigger-row content is unchanged.
<!-- SECTION:DESCRIPTION:END -->
