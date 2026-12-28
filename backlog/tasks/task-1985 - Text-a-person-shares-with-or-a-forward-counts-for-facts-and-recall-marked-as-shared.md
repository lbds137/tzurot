---
id: TASK-1985
title: >-
  Text a person shares with > or a forward counts for facts and recall, marked
  as shared
status: Done
assignee: []
created_date: '2026-12-27T19:47:36Z'
updated_date: '2026-12-28T00:33:27Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1943000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: owner decision 2026-12-27, "Keep what you share": lines typed with > and forwarded messages count again, for facts and for recall, but marked as shared words. v3.5.2 (TASK-1972) leaves them out.

What:
1. Fact extraction: > lines on the user side go to the model again, fenced as data and labelled as words the person shared, not said. Facts from them are about the sharer (what they shared and what they said about it), never about or credited to the quoted author. The referenced-content block of replies and links stays out.
2. Recall: MemoryNoteSplitRender.ts hides the same lines (the two stripQuoteLines calls); show them with the same label and change spec MEM-ARCH-003 in docs/intent/memory-archive/memory-archive-specs.md.
3. Forwards: stored with their own marker and treated the same (shared with TASK-1975). Check whether rows stored before the marker can be told apart from typed text; if not, say what the TASK-1901 run would do with them before it runs.
4. Quoted text that was cut because its original was deleted stays cut.
5. Episodes marked done since v3.5.2 went live (2026-12-27 19:44 UTC) with a > line dropped need a forced re-extraction. Counting them is a prod read and needs the owner yes, asked together with the release.

Acceptance: tests for a lyric with a comment, a lyric alone (that it was shared is a fine fact, a feeling is not), another person quoted with >, a forward, and a reply; an eval on made-up examples passes before release. The TASK-1901 run waits until this is live.
<!-- SECTION:DESCRIPTION:END -->

Shipped in PR #3146 (merged 2026-12-28 00:30 UTC), not released. Still open outside this card: the real-model eval (TASK-2001, a release gate), and the production count of episodes to redo (point 5), which needs the owner's yes. Forwards stored before this change carry no marker in `memories`; `conversation_history` still knows them for 30 days. Decide how the TASK-1901 run treats them once they are counted.
