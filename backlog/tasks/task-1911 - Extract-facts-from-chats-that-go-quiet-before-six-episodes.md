---
id: TASK-1911
title: Extract facts from chats that go quiet before six episodes
status: To Do
assignee: []
created_date: '2026-12-23T16:58:31Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1870000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the extraction trigger collects episodes per channel and character and fires at six. A chat that goes quiet earlier keeps a partial list until its 7-day TTL, and those episodes never get facts. ExtractionTrigger.ts accepts this and names a periodic flusher as the follow-up if it turns out to matter. It does: a replay of the trigger over prod metadata (2026-12-23, read-only, docs/local/task-1901-split.ts) puts 2,269 of the 5,198 uncovered episodes since 2026-07-11 in this group, about 225 to 610 a month and still going on.

What: a scheduled sweep that extracts episodes left unstamped for some days, whatever the group size. memories.facts_extracted_at is the durable record, so it can select from Postgres and needs no Redis list. It would also pick up batches lost to the busy cap or a failed parse; bound the retries so a batch that always fails is not billed for ever. Oversized memories that were split into chunks are recorded under an id that matches no row (LongTermMemoryService.ts, 28 episodes), so cover those too.

Depends on the guard that keeps older evidence from superseding newer facts.

Acceptance: a component test shows a three-episode chat gets its facts after the wait, a finished episode is not run again, and a batch that keeps failing stops after its cap.
<!-- SECTION:DESCRIPTION:END -->
