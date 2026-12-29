---
id: TASK-1649
title: >-
  Provenance hand-table invariants: pin NFKC capital coverage, class
  disjointness, keep tie throws in-collection acceptable
status: Merged
merged_into: TASK-1886
assignee: []
created_date: '2026-12-03T23:29:54Z'
updated_date: '2026-12-23T06:37:00Z'
labels:
  - area:common-types
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1626000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: r7 review findings 2-4 on PR 2874 (none blocking; verdict recorded no correctness/security/performance defects). Finding 2: the NFKC-sweep coverage test asserts only for labels starting with a folded capital — if a swept codepoint ever folded to a capital heading no label, sweptInRange would rise with zero assertions run (unreachable today: all six label capitals start at least one label). Finding 3: the linear-time JSDoc claims no two quantifiers are adjacent because a concrete label-letter class separates them — true today (verified by hand over all 361 entries) but pinned by no test, and 02-code-standards requires the claim pinned or hedged; the tables are the drifting side. Finding 4 (optional): the tie builds rowKeys at collection time, so one bad descriptor fails the whole file (~617 tests) instead of one named test — reviewer judged acceptable as is; note kept for a future touch.

What: one test-only change in packages/common-types/src/utils/attachmentProvenance.test.ts. (a) In the uppercase-fold branch of the NFKC-sweep coverage test, count forged assertions and expect the count toBeGreaterThan(0), mirroring the lowercase branch throw. (b) New test: no codepoint in FILE_BACKED_CONFUSABLES or EYE_CONFUSABLES matches HEADER_NOISE_SOURCE, HEADER_INVISIBLE_CHARS, the colon class, or Ps/Pe — the exact check the r7 reviewer ran by hand. (c) Optional, only if touching the tie anyway: move key building inside the it and collect bad descriptors into one assertion message.

Acceptance: (a) mutating a swept capital to fold to a letter heading no label reddens the count assertion; (b) temporarily inserting a whitespace or Mn codepoint into a hand table reddens the disjointness test; both restored green; full file suite green; no src changes.

Folded into TASK-1886 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1886 tracks it.
<!-- SECTION:DESCRIPTION:END -->
