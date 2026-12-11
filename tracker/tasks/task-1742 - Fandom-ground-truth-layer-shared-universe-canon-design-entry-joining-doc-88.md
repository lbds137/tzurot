---
id: TASK-1742
title: 'Fandom ground-truth layer (shared-universe canon): design entry joining doc-88'
status: To Do
assignee: []
created_date: '2026-12-11T05:57:54Z'
labels:
  - area:ai-worker
  - size:M
  - state:dependent
dependencies: []
priority: medium
ordinal: 1710000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Lila one-liner 2026-12-10 22:4x EST, relayed by Deck (verbatim): "fandom ground truth layer for shared universes" - priority "medium high" in her words, filed MEDIUM. Characters played from one fandom universe drift apart on shared facts: names, relationships, events, timeline. A canonical ground-truth layer pins those facts so every persona in a universe reads the same lore.

What: the consistency-focused narrowing of doc-88 candidate scope "Cross-character world knowledge" (a shared world/canon store multiple characters draw from, distinct from per-user memories). Shape to design: per-universe canon store (entities, relations, events); ingestion path; prompt-build injection so a character turn receives relevant canon; deterministic precedence for canon vs persona-headcanon with disclosure. Not a new subsystem: this task JOINS doc-88 - the theme owns the design pass (Phase C, sequenced behind doc-12 observability and the doc-8 memory-epic learnings). This task exists to carry the owner ask at queryable priority so the drain queries see it, and to hold the design entry when doc-88 narrows.

Acceptance: (a) doc-88 design pass carries the ground-truth narrowing as a first-class option with the Lila line attached; (b) owner-approved design before any build; (c) when built: a character turn in a shared universe receives canon facts in context, and canon-vs-headcanon conflicts resolve deterministically with disclosure.
<!-- SECTION:DESCRIPTION:END -->
