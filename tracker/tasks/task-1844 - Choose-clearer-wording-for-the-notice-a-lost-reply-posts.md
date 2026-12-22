---
id: TASK-1844
title: Choose clearer wording for the notice a lost reply posts
status: To Do
assignee: []
created_date: '2026-12-22T01:35:21Z'
labels:
  - area:bot-client
  - size:S
  - state:owner
dependencies: []
priority: low
ordinal: 1806000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: when a single reply times out or is lost, TASK-1798 posts the existing timeout text: "The response took too long to generate. Please try again with a simpler message." (packages/common-types/src/constants/error.ts, ApiErrorCategory.TIMEOUT). For a reply lost to a restart that is misleading: the message was not too complex, and simplifying it does not help.

What: give the lost-reply notice its own text, used by the TASK-1798 notifier and by the restart-discard notice in TASK-1843. The generic timeout text stays for real model timeouts.

Owner question: What should the notice say when a reply was lost because the bot restarted or the job never came back?
Recommendation: "I was restarted while working on this. Please send your message again." for a known restart, and the current timeout text otherwise, because only the restart case is known to be unrelated to the message.

Acceptance: the approved text appears for a restart discard, a live timeout keeps its own text, and one test pins each.
<!-- SECTION:DESCRIPTION:END -->
