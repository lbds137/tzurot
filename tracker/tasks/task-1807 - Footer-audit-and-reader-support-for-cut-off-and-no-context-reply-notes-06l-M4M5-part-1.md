---
id: TASK-1807
title: >-
  Footer audit and reader support for cut-off and no-context reply notes (06l
  M4+M5 part 1)
status: To Do
assignee: []
created_date: '2026-12-20T16:56:29Z'
labels:
  - area:common-types
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1770000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: owner rulings (2026-12-20, 06l M4 and M5) add two short reply footer notes: cut-off replies (length limit or provider content_filter) and replies generated without history/memories due to context budget. Deck constraint: footer logic carries legacy formats and special cases, so readers/strippers must ship in a release BEFORE any writer emits the new lines so older services never treat them as character speech.

What: (1) write a map of every footer writer, recogniser, stripper, deduper, and measurer plus accepted legacy formats (starting points: common-types footerLines.ts, footerVocabulary.ts, discord.ts; bot-client responseFooter.ts, appendFooterToChunks.ts, editResponse/footer.ts, messageCharacterLookup.ts, buildErrorContent.ts, rerollResultHandler.ts; ai-worker crossTurnDetection.ts; api-gateway transcribe.ts) and review TASK-1677/1678 (and Done TASK-708/713/817/1602/1618); (2) pin current behavior across compact, words, and off styles, legacy formats, and stacked footer kinds; (3) add vocabulary/line-builder support and teach every reader/stripper the new cut-off and no-context lines without emitting them yet; (4) send recommendation for off-mode behavior and exact wording to Deck for owner approval before merge.

Acceptance: written footer map recorded; pre-change characterization tests green; every reader/stripper recognises and strips the new lines (and ignores lookalike character text); off-mode recommendation and exact wording sent to Deck before merge.
<!-- SECTION:DESCRIPTION:END -->
