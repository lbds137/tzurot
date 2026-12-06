---
id: TASK-1696
title: >-
  Personal chime-in stores the weigh-in sentinel as the user message in
  long-term memory
status: To Do
assignee: []
created_date: '2026-12-06T15:18:10Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1669000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: for a non-incognito chime-in (the context-menu default on a normal reply, utils/messageCharacterLookup.ts:99-101) the current turn is WEIGH_IN_MESSAGE (bot-client characterTurn.ts:82), and the memory write stores contentForStorage = the raw turn text (ai-worker PromptBuilder.ts:212; ConversationalRAGService.ts:352,365-373), attributed to the invoker persona. LTM then holds rows of the form [Reply naturally to the context above] -> reply, which are later retrieved. Code-read only (TASK-1604 Chime In retro); whether an upstream step substitutes the stored content for weigh-in was not found but not ruled out.
What: decide what a personal chime-in memory should store (skip, or the reply alone), implement, pin with a real-chain test.
Acceptance: a personal chime-in writes no memory row containing the sentinel.
<!-- SECTION:DESCRIPTION:END -->
