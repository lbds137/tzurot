---
id: TASK-356
title: Refresh sticker/poll descriptions when a message is edited
status: Deferred
assignee: []
created_date: '2026-07-30 04:47'
updated_date: '2026-09-04 19:37'
labels:
  - 'size:S'
  - 'area:bot-client'
dependencies: []
priority: low
ordinal: 356000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Sticker/poll descriptions are rendered into the message content at fetch/persist time (services/bot-client/src/utils/stickerPollDescriptions.ts, shipped in #1868). The edit path (ConversationSyncService content updates) re-syncs message text from the Discord snapshot, so a persisted row for a sticker/poll message could keep a stale description — and a row persisted BEFORE #1868 shipped keeps no description at all until something rewrites it.
Fix shape: confirm whether the sync diff's content comparison sees the rendered description (it compares against the Discord snapshot text, which does NOT include the bracket lines) — if the two forms differ, the diff may either no-op forever or thrash. Decide: render descriptions in the sync path too, or exclude the bracket lines from the comparison.
Promote when: a poll question is edited and the character quotes the old one, OR the sync diff shows repeated no-op churn on sticker/poll rows. Surfaced 2026-07-30 by PR #1868 round-5 review (explicitly flagged out of scope).
Deferred trigger: after:2027-03-15 — minted review date per TASK-1780; the event line (a stale-poll quote or repeated no-op sync churn appears) rides alongside. Re-look on the date; promote only if the event has fired.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
author: digest-pass
created: 2026-09-04 19:37
---
Pass 2026-09-04 (TASK-888 half 1, priority-low digest): KEEP. Trigger (a poll question edited + character quoting stale text, or repeated no-op churn) hasn't been observed; the underlying sync-diff content-comparison question is still unresolved in code. Evidence: `grep -n "content" services/bot-client/src/services/channelFetcher/SyncExecutor.ts` → only a raw `content: m.content` field; no rendered-description-aware comparison found.
---
<!-- COMMENTS:END -->
