---
id: TASK-1630
title: >-
  cache:prefix-diff only diffs the system message and is blind to history
  divergences in real-messages mode
status: To Do
assignee: []
created_date: '2026-12-02T16:38:11Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1614000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: realMessagesEnabled has been ON in prod since 2026-09-08 (6c133831c), so conversation history and cross-channel history ship as separate user/assistant messages after messages[0] (system). extractPromptRow in packages/tooling/src/cache/prefix-diff.ts:123 reads only the system message and compares only systemPrompt. During TASK-1560 prod triage on channel 1498247824662335608, cache:prefix-diff reported 13/13 consecutive pairs IDENTICAL while 48/71 <30m prod pairs actually diverged inside history messages[1..N-2] (quoted_messages relative timestamps, history eviction, image_descriptions churn, reactions). What: extend packages/tooling/src/cache/prefix-diff.ts to compare the full shared prefix messages[0..min(old.length,new.length)-2] when multi-message prompts are present, reporting the first diverging message index, role, and offset (and rendering the divergence window from that message under --show-divergence) alongside the system-prompt section annotation when divergence lands in message 0. Acceptance: cache:prefix-diff detects and reports divergences inside history/cross-channel messages as well as the system prompt, never prints IDENTICAL when shared history messages differ, and unit tests in packages/tooling/src/cache/prefix-diff.test.ts cover multi-message prefix matches, mid-history divergences, role shifts, and window evictions.
<!-- SECTION:DESCRIPTION:END -->
