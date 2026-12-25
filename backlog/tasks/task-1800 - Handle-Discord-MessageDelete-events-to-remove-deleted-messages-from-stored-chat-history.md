---
id: TASK-1800
title: >-
  Handle Discord single and bulk message deletions in history, memories, facts,
  and recent digests
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-12-20T16:35:18Z'
updated_date: '2026-12-25T18:21:38Z'
labels:
  - area:bot-client
  - size:L
  - state:ready
dependencies: []
priority: high
ordinal: 1763000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: bot-client registers no MessageDelete or MessageDeleteBulk handler (Events.* grep in services/bot-client/src/ shows none); deleted Discord messages remain in stored history until an opportunistic next-trigger sync (services/bot-client/src/services/MessageContextBuilder.ts:261-282). Owner rulings (2026-12-20): remove deleted messages promptly for both single and bulk deletes across history, memories, and learned facts; deleting a character reply forgets its unpinned memory and learned facts while keeping pinned memories and the user message in chat history.

What: (1) add live single and bulk delete handlers in bot-client working on uncached ids (partials or raw events) and calling ConversationSyncService.softDeleteMessages while keeping sync as down-time backstop; (2) link character reply ids to memories (LongTermMemoryService.ts:181-184 currently stores only trigger message id) with multi-chunk semantics matching existing sync; (3) exclude rerolls/edits and bot self-deletes; (4) check at memory-capture and pending_memories retry time whether trigger or reply is already deleted (doc-8); (5) mark recent-days digests stale on deletion (handling zero remaining rows, same pattern as /history purge); (6) send privacy policy wording to Deck for owner review before merge.

Found while reading (2026-12-22, from code, not observed live): (a) softDeleteMessages marks history rows deleted BEFORE it propagates to memories, and propagateDeletionToMemories swallows its errors, so a failed propagation leaves the memory live with nothing that revisits it; this affects the sync path today. Fix the order or make it one transaction. (b) A PluralKit user message is stored under the original id, which PluralKit then deletes, so sync removes that turn and its memory; owner ruling 2026-12-22: a proxied repost counts as moved, not deleted (TASK-1858). Live handling of user-message deletes waits for TASK-1858; the shared deletion step used by the sync does not. (c) discord.js emits no delete event for a channel it has not cached since a restart (DMs, some threads); use raw packets or name the limit.

Owner ruling (2026-12-22): when a character answered several people with one message and that reply is deleted, forget it for everyone it answered: every unpinned memory of that reply and what was learned from it. Pinned memories stay. Edit Response and reroll already change everyone's copy.

Acceptance: failing-first tests cover uncached single/bulk deletes, reply-triggered memory/fact forgetting (pinned preserved), reroll/self-delete exclusion, late-capture guard, and digest staleness; strong review completed (personal data); policy copy approved before merge.

State 2026-12-22: slice A (the shared forget planner, used by the reconnect sync) is #3028. Left: slice B (live single and bulk delete events, plus the approved privacy policy sentence) and slice C (a retry that stores the memory while the delete runs, or is enqueued then for a reply that had none). Before B and C, list every store a turn writes and which outcome a delete has there.

From TASK-1858 (2026-12-23): a live delete event for a user message must be judged by `judgeMissingUserRows` (packages/conversation-history/src/proxyReposts.ts) before anything is forgotten, because PluralKit deletes the original too. `softDeleteMessages` does not ask; it deletes what it is given. The event can arrive before the copy, so an undecided message has to be judged again later: a sync only does that while the message is still in the fetched history.

State 2026-12-25 (unassigned at Deck's ask; idle 25h — last slice-C activity was run tzb-1800c-r3 on 12-24 06:25, assignee moved to TASK-1816/1817): slices B and C remain. The TASK-1858 judge shipped (PR 3070 merged 12-24 23:50Z), so live user-message deletes can already route through it. Still owed before B: the approved privacy-policy sentence (owner review via Deck) and the store inventory both slices need.
<!-- SECTION:DESCRIPTION:END -->
