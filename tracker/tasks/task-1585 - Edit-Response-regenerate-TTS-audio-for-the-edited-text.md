---
id: TASK-1585
title: 'Edit Response: regenerate TTS audio for the edited text'
status: In Progress
assignee:
  - tzurot
created_date: '2026-11-28T04:52:00Z'
updated_date: '2026-11-30T18:25:00Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1575000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila rulings 2026-11-27 (edit) and 2026-11-30 AUQ (widened to reroll): when a reply that carried TTS voice audio is edited OR rerolled, regenerate the audio from the new text and reattach it instead of only removing it. PR 2833 shipped the removal (stale audio would speak the old text).
What: after a successful Edit Response, or after a successful Reroll commit, on a reply that had a TTS attachment, run TTS on the new text through the normal per-user TTS path (same billing and BYOK rules as a generation) and attach it to the last chunk. One shared gateway route + reattach mechanism serves both entry points.
Acceptance: editing or rerolling a voiced reply leaves a voice attachment that speaks the new text; an unvoiced reply stays unvoiced; voice turned off skips silently; TTS failure leaves the text intact and says so.
<!-- SECTION:DESCRIPTION:END -->
