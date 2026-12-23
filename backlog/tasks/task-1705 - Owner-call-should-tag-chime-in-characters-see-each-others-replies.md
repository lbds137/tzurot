---
id: TASK-1705
title: 'Owner call: should tag chime-in characters see the replies of the others'
status: To Do
assignee: []
created_date: '2026-12-06T16:32:52Z'
labels:
  - area:bot-client
  - size:S
  - state:owner
dependencies: []
priority: low
ordinal: 1677000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: TASK-1604 retro found the tag chime-in fan-out (/chime-in tag:) has no stated product rule for visibility between the characters it summons. Today (code-read, not runtime-confirmed) chimeInTag.ts:303-313 submits one independent weigh-in turn per sampled character, sequentially, with no message and no shared state; replies push-deliver in completion order (chimeInTag.ts:11-19, documented as an accepted tradeoff). Each ai-worker job builds its own channel history at job time (channelHistoryHydration.ts:76-92), so whether character B sees the reply of character A depends on timing, not on a rule.
What: decide the rule, then pin it with the TASK-1700 real-chain test for Chime In. Options: keep independent turns (current); or make later characters see earlier replies (needs ordering, see MultiTagCoordinator note at chimeInTag.ts:14-19).
Owner question: When several characters chime in on one tag, should each see the other characters replies from the same fan-out?
Recommendation: Keep independent turns - the independence is a documented design tradeoff and ordering would need a second coordinator state machine for slash invocations.
<!-- SECTION:DESCRIPTION:END -->
