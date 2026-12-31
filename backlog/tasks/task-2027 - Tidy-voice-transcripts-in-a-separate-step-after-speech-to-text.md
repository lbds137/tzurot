---
id: TASK-2027
title: >-
  Tidy voice transcripts in a separate step after speech-to-text
status: To Do
assignee:
  - tzurot
created_date: '2026-12-31T17:01:28Z'
updated_date: '2026-12-31T17:01:28Z'
labels:
  - area:voice
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1985000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila said on 12-31 that she prefers to read a tidied transcript, and agreed that tidying can be its own step. It matters for the switch to parakeet.cpp: on her 27 measured messages the saved transcripts contain 1 filler word (um, uh) while parakeet.cpp v3 writes 42, plus repeated words. Without this step her transcripts would read messier after switching.

What: the engine output stays as heard; a separate step removes fillers, immediate word repeats and abandoned false starts, and never adds, swaps or summarises words. Start with plain rules in code (free, no extra wait); weigh a small model only if the rules fall short, with cost and delay in numbers.

Decide in the work: whether the posted transcript, the stored text and what the character reads all use the tidied version; whether it is a setting (config cascade, TASK-2024). Deliberate repeats ("very very", "no no") must survive.

Known-words note (Deck 12-31, counted over all 27 messages): both engines miss special words sometimes. v3 vs the saved transcripts is about even on "Claude" (both right 4 of 4 in the same messages, both mix it up with "cloud" elsewhere); v3 wrote "clawed" twice, and real Hebrew-term misses were "gevula" (Gevurah), "tifahet" (Tiferet) and "supranal" (supernal). A list of known words might help either engine (unproven) — not a reason against the model switch.

Acceptance: tests for fillers, repeats, false starts and deliberate repeats; Lila sees before/after examples before it becomes her default.

Order: before parakeet.cpp becomes the default in production, not before it goes on the test bot.
<!-- SECTION:DESCRIPTION:END -->
