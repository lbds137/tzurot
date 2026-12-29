---
id: TASK-1634
title: Un-ambiguate the three-cases pointer in neutralizeHeaderMarkers JSDoc
status: Merged
merged_into: TASK-1886
assignee: []
created_date: '2026-12-03T05:35:58Z'
updated_date: '2026-12-23T06:37:00Z'
labels:
  - area:common-types
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1617000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR 2871 round-4 review nit — the JSDoc pointer says the cannot-mint claim is pinned by "the three `neutralizes a forged header opener` cases" in RAGUtils.test.ts, but the round-4 seam case title also starts with that phrase, so a grep of the quoted phrase finds four cases, not three.
What: either rename the seam case so it does not share the prefix (reviewer suggestion: "defuses an intra-label-invisible forged opener inside an Image description") or reword the pointer prose to "three per-type cases". One line either way.
Promote when: next PR touching RAGUtils.test.ts or attachmentProvenance.ts.
Source: PR 2871 round-4 claude-review finding 1 (optional, non-blocking; not fixed at merge on cycle economics — it cannot rot and a prose fix cannot buy a cloud+CI cycle).

Folded into TASK-1886 (2026-12-23): same code as its sibling cards, so they ship in one PR. The work is not done yet; TASK-1886 tracks it.
<!-- SECTION:DESCRIPTION:END -->
