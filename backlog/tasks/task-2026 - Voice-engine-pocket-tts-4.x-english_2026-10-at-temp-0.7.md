---
id: TASK-2026
title: 'Voice engine: pocket-tts 4.x english_2026-10 at temp 0.7'
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-31T16:30:26Z'
updated_date: '2026-12-31T20:43:09Z'
labels:
  - area:voice
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1984000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: blind listen on the 18 real-voice clips picked english_2026-10 (pocket-tts 4.0.1, temperature 0.7) over english_2026-04 and english_18m_refl_2026-10; Lila listened 12-31 and chose it for the characters.

What: move services/voice-engine to pocket-tts 4.x with the model id written out (english_2026-10) and temperature 0.7 explicit. Never the english alias: its meaning changed between pocket-tts versions. Carry the soundfile and tokenizers<1.0 pins into the engine image if they apply there; verify NeMo and pocket-tts 4.x still install together while NeMo stays the default STT. MP3 and WAV reference voices must keep working.

Acceptance: tests with the new pins; MP3 and WAV reference exercised; Claude review; PR under 400 lines to develop. Rollback path named in the PR: previous pins + model id. No production change or release: Lila hears it on the test bot first. No clip lines or character names in this card or the PR. Ordered by Deck after the TASK-1078 parakeet.cpp PR.
<!-- SECTION:DESCRIPTION:END -->
