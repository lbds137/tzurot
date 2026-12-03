---
id: TASK-1639
title: 'Machloket carry-over: persona and character-history import'
status: To Do
assignee: []
created_date: '2026-12-03T18:36:07Z'
updated_date: '2026-12-03T18:38:07Z'
labels:
  - area:machloket
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1620000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Machloket Server launch-readiness list (machloket-server TASK-382..386) hands this to Tzurot via Deck, 2026-12-03. Lila ruled on 11-28 that her Tzurot user and personas must carry over to Machloket with their existing character history. The server side is proven (M3 webhook persona + persistence); what is open is the carry-over mechanism.

What: decide and spec the mechanism, then deliver the Tzurot side. Recommendation: IMPORT the history - channel mapping alone (the doc-110 bridge/mirror idea) carries personas forward but not the archive, so it fails the stated condition; mirroring stays a complementary forward-going piece, not a substitute. Scope per persona: persona definition + memory layer (doc-8 summaries, commitment facts, voice anchors) + recent conversation history; the full message archive is optional. Tzurot likely owes a deterministic per-persona export whose shape the Machloket Server migration tool reads (Deck: MS can build the tool if needed).

Decision split: the mechanism is the driver call (Deck, 2026-12-03); product scoping (how much history, what she would lose) goes to Lila via AskUserQuestion at unit start - recommendation above is the default.

Slot: after stability work, alongside doc-11 (December goal: stability first). Related: doc-110, TASK-1138, TASK-1341, doc-114. Acceptance: mechanism chosen, export shape specced, the choice sent to Machloket Server via Deck.
<!-- SECTION:DESCRIPTION:END -->
