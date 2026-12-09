---
id: TASK-1727
title: >-
  Idea: shared knowledge store for one user, written and read by Tzurot and the
  Chats session
status: To Do
assignee: []
created_date: '2026-12-09T07:26:54Z'
labels:
  - area:db
  - size:L
  - state:owner
dependencies: []
priority: low
ordinal: 1698000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: owner, relayed by the Deck session (2026-12-09): "right now they are siloed from each other so I have to repeat myself a lot". Tzurot and her local Chats conversation-archive session should share one knowledge store for her user, so she does not repeat herself across them. The Tailscale local-model idea (TASK-1726) may enable it.

What: an idea, not a spec. Open questions for design, owner rulings: where the store lives (Tzurot DB reachable over the same tailnet, or local to her machine), and what the Chats session may write. Link to the memory epic if one fits.

Owner question: where should the shared store live, and what may the Chats session write?
Recommendation: decide at design time with the owner; no build before that.
<!-- SECTION:DESCRIPTION:END -->
