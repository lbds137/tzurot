---
id: TASK-1642
title: 'Provenance headers: defuse multi-codepoint confusables (rn-as-m class)'
status: To Do
assignee: []
created_date: '2026-12-03T22:20:44Z'
labels:
  - area:common-types
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1618000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: r5 review on PR 2874 found multi-codepoint confusable reads pass through the provenance defuser untouched: ASCII rn in the m slot (Irnage, Voice rnessage) reads as m when a font ligates or the eye merges the pair, so a forged header can still carry it. The fix shipped in 989247ef3 rules the class out of the current mechanism honestly and pins the pass-through with tests; the builder JSDoc defers this alternative to a follow-up task rather than ruling it out on merit.

What: evaluate a fixed per-slot alternation (e.g. (?:rn) in the m slot) for the known two-glyph reads; keep the linear-time argument intact (no quantifiers added); defuse the pair or record why not, per pair; extend the leaves-untouched tests into defused cases as pairs land.

Acceptance: each known two-glyph read (rn-as-m at minimum) is either defused in neutralizeHeaderMarkers with a red-green test pair, or documented as out of scope with a reason in the same module JSDoc; the flat one-character-per-slot invariant and its count-pinning tests stay true.
<!-- SECTION:DESCRIPTION:END -->
