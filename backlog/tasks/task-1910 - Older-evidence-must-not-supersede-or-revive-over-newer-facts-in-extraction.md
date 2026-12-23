---
id: TASK-1910
title: Older evidence must not supersede or revive over newer facts in extraction
status: To Do
assignee: []
created_date: '2026-12-23T16:58:17Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1869000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: fact extraction decides supersession without comparing evidence dates. FactExtractionService.prepareExtractedFact takes the model-named target and the 0.88 similarity match with no valid_from check, commitExtractionGroup marks the targets superseded with no date in its where clause, and buildFactUpsertSql revives a superseded row whenever the same statement is extracted again. So an episode from August, extracted today, can retire a fact learned in December, or bring back a statement that newer evidence replaced. Read in the code on 2026-12-23; not reproduced and not observed on a live row.

Why now: it blocks TASK-1901. Read-only prod count 2026-12-23: 640 of the 1,042 backfill windows since 2026-07-11 are older than at least one active fact of the same character and persona. Live extraction is mostly in order, but a delayed batch (busy cycles, two channels) can hit it too.

What: newest evidence wins. A fact may supersede only targets whose valid_from is not newer than its own. Decide what happens to an older fact that contradicts a newer one: writing it active leaves two contradicting facts, so the lean is to store it already superseded by the newer fact. A superseded row is revived only by evidence at least as new as the fact that replaced it. Locked, corrected and forgotten facts keep their protections. Enforce it in the commit SQL as well as in the caller.

Acceptance: component tests on PGLite show (1) an older episode does not retire a newer fact, by model index and by similarity; (2) re-extracting a replaced statement from an older episode leaves it superseded; (3) Seattle, Denver, Seattle in date order still ends with Seattle active; (4) each test goes red when its guard is removed.
<!-- SECTION:DESCRIPTION:END -->
