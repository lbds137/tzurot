---
id: TASK-1808
title: >-
  Emit cut-off and no-context reply footer notes and /inspect 100%-drop
  indicator (06l M4+M5 part 2)
status: To Do
assignee: []
created_date: '2026-12-20T16:58:02Z'
labels:
  - area:bot-client
  - size:M
  - state:dependent
dependencies: []
priority: medium
ordinal: 1771000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: companion writer PR for 06l M4 (LLMInvoker.ts:715-724 logs length/content_filter but finishReason is dropped from RAGResponse in ConversationalRAGTypes.ts:293-336 and GenerationStep.ts:469-508) and M5 (ContentBudgetManager.ts:69-190,287-447 and DiagnosticRecorders.ts:265-282 / inspect/views.ts:499-513 do not distinguish 100% history+memory drop or tell the user). Blocked until Part 1 (reader/stripper support) ships in a live release and owner approves exact wording + off-mode behavior.

What: propagate finishReason (length, content_filter) and all-history-and-memories-dropped flag from ai-worker to bot-client; emit the approved footer lines via footerVocabulary/footerLines builders (cut-off replies still remembered); make /inspect clearly state when all history and memories were dropped.

Acceptance: end-to-end tests cover write, chunk split at length limit, Discord read-back, prompt/history stripping, edit, reroll, reply, forward, error paths, and character text resembling a footer; /inspect distinguishes 100% drop; cut-off replies still store memories.
<!-- SECTION:DESCRIPTION:END -->
