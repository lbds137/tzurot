---
id: TASK-1810
title: >-
  Honor large shortening edits on user messages and protect enriched unedited
  rows during history sync (06l M2)
status: To Do
assignee: []
created_date: '2026-12-20T17:00:15Z'
labels:
  - area:conversation-history
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1773000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: ConversationSyncService.applyEdits (packages/conversation-history/src/ConversationSyncService.ts:152-164,333-355) and conversationSyncDiff.ts:76-87,99-124 apply the 80% shrink guard to all roles (blocking genuine large shortening edits on user messages) while overwriting unedited user rows whose stored content legitimately differs from raw Discord text due to vision descriptions (visionDescriptionWriter.ts:81-95), attachment markers (ConversationPersistence.ts:354-357), [Reference N] links (ReferenceFormatter.ts:105), or mention resolution (ReferenceExtractor.ts:104-106). Owner ruling (2026-12-20, 06l M2): honor large shortening edits for user messages while keeping the shrink guard for assistant replies, and stop sync from overwriting unedited rows carrying image descriptions, attachment markers, or references.

What: (1) scope the 80% shrink guard in conversationSyncDiff.ts to assistant messages only so user shortening edits persist; (2) stop sync from overwriting stored enriched user rows (vision descriptions, attachment markers, references/resolved mentions) when the Discord message was not edited (check editedTimestamp / enriched markers / comparison normalization).

Acceptance: unit tests in conversationSyncDiff and ConversationSyncService pin that user shortening edits below 20% persist, assistant shrink guard remains active, and unedited rows with vision descriptions, attachment markers, or references are not overwritten by sync.
<!-- SECTION:DESCRIPTION:END -->
