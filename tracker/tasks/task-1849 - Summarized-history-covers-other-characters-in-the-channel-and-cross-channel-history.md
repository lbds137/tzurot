---
id: TASK-1849
title: >-
  Summarized history covers other characters in the channel and cross-channel
  history
status: To Do
assignee: []
created_date: '2026-12-22T03:27:01Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1811000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the owner wants every history entry from any AI character summarized (relayed by the Characters session 2026-12-21, not confirmed with her directly). TASK-1847 turns on the existing mode, which leaves two kinds of character text word for word.

Gap 1, other characters in the same channel: renderSummarizedEntry in services/ai-worker/src/services/context/sameChannelRender.ts returns any assistant entry whose personalityId is not the responder unchanged. Exchanges are also segmented around the responder only.

Gap 2, cross-channel history: crossChannelRenderMode is both or user-only (packages/common-types/src/schemas/api/configOverrides.ts), applied by the pure function applyCrossChannelRenderMode in packages/common-types/src/utils/crossChannelEnvironment.ts, called from ContextAssembler.ts. It needs a summarized value plus an async lookup step before the render, and the dashboard option.

Fix shape (code reading only): findUsableAssistantSummariesByTriggerIds in packages/conversation-history/src/assistantSummaryLookup.ts already takes a personalityId, so gap 1 is one lookup per character present, or one query over several ids keyed by character and trigger. Keep the fallback: no usable summary means word for word.

Check while building: persona scope. The lookup filters by personality and trigger id, not persona; confirm a summary of an exchange with another user, or an incognito turn, cannot enter a prompt that would not have carried the original row.

Out of scope: the size of the verbatim window (default 10 exchanges), which is the owner call Characters is raising with her.

Acceptance: with summarized on, older replies by any character in the channel, and character replies in cross-channel groups, render as stored summaries when one exists; both and user-only are unchanged; mode contract table and one real-chain test in the PR.
<!-- SECTION:DESCRIPTION:END -->
