---
id: TASK-1702
title: 'Voice transcript footer: render "via Mistral" instead of "Transcript: Mistral"'
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-06T15:34:55Z'
updated_date: '2026-12-06T16:53:32Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1665000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: owner ruling (relayed by Deck, 12-06): the transcript attribution line should mirror the route tag on character replies (via z.ai), so it reads "via Mistral" rather than "Transcript: Mistral".

What: the line is built in services/bot-client/src/services/VoiceTranscriptionService.ts:175 from FOOTER_LABELS.transcript (packages/common-types/src/constants/footerVocabulary.ts:130). Change the rendered shape to "-# via [name](<url>)", keep the link. BOT_FOOTER_PATTERNS is generated from the same vocabulary, so the new shape must strip from channel history AND the legacy "Transcript:" shape must keep stripping (the round-trip strip test covers both). Sweep forwardedMessageUtils.ts and SnapshotFormatter.ts comments that name the old shape, and the api-gateway transcribe.ts:156 comment.

Related: TASK-1679 drops the "Model:" label from the response footer (owner ruling 12-06) and edits the same FOOTER_LABELS vocabulary; land the two together or back to back.

Acceptance: a voice transcript reply ends "-# via Mistral" (linked); old "Transcript:" lines in history still strip; tests pin both.
<!-- SECTION:DESCRIPTION:END -->
