---
id: TASK-2046
title: Voice re-transcriptions update stored context and record STT engine version
status: In Progress
assignee:
  - tzurot
created_date: '2027-01-02T04:14:31Z'
updated_date: '2027-01-02T09:12:55Z'
field_updated_at:
  status: '2027-01-02T09:12:55.742Z'
  assignee: '2027-01-02T09:12:55.742Z'
labels:
  - area:voice
  - area:bot-client
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 2003000
workflow_history:
  - at: '2027-01-02T04:14:38Z'
    status: To Do
  - at: '2027-01-02T09:12:55Z'
    from: To Do
    status: In Progress
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Post-3.9.0 follow-up (owner rule relayed via Deck peer message cb446bdf, 2027-01-01).

Why: Re-running **Transcribe Voice Message** on an already-transcribed voice message currently cannot reach characters in conversation context:
1. Our command reply is excluded from extended context by `isOwnCommandReply` (`services/bot-client/src/services/channelFetcher/messageTypeFilters.ts:73`, `:95`).
2. `transcribeVoiceMessage` passes `checkCacheFirst: true` (`services/bot-client/src/commands/transcribeVoiceMessage.ts:79` -> `services/bot-client/src/utils/voiceTranscriptionHelper.ts:260`), and `VoiceTranscriptCache` defaults to `INTERVALS.VOICE_TRANSCRIPT_TTL` = 1 hour (`packages/common-types/src/services/VoiceTranscriptCache.ts:39-44`, `packages/common-types/src/constants/timing.ts:155`), so a rerun within an hour returns the stale cached transcript.
3. Stored `ConversationHistory` rows (`prisma/schema.prisma:867-880`) keep their initial transcript because `recoverEmptyDbContent` in `packages/common-types/src/utils/historyMerger.ts:25-54` preserves non-empty DB rows over extended context.

What (owner rules):
- Newest transcription wins, whoever ran it and regardless of which STT engine ran (no engine ranking).
- A failed or empty transcription result never replaces a good existing transcript.
- A manual rerun always produces a fresh transcript (bypasses read cache) and refreshes `VoiceTranscriptCache`.
- Update only existing stored `ConversationHistory` row(s) matching the target Discord message id (do not create new history rows for messages not already stored).
- Store STT engine name + version metadata with each transcript (internal metadata, not user-visible).
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Re-running Transcribe Voice Message bypasses cache read, produces a fresh transcript, and refreshes `VoiceTranscriptCache`.
- [ ] #2 Existing stored `ConversationHistory` row(s) for that voice message update to the newest non-empty transcript regardless of caller or engine (no engine ranking); messages with no existing DB row are not newly inserted.
- [ ] #3 A failed or empty rerun leaves the existing stored transcript and cache intact.
- [ ] #4 STT engine name and version are persisted alongside the transcript (not rendered in user-facing output).
- [ ] #5 Unit/component tests cover cache bypass+refresh, DB row overwrite vs non-insert, empty/failed preservation, and engine+version storage.
<!-- AC:END -->
