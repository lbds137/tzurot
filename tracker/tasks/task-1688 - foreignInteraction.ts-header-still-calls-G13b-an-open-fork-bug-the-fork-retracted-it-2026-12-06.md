---
id: TASK-1688
title: >-
  foreignInteraction.ts header still calls G13b an open fork bug; the fork
  retracted it 2026-12-06
status: To Do
assignee: []
created_date: '2026-12-06T12:21:54Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1661000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: services/bot-client/src/utils/foreignInteraction.ts:7 says the fork gateway can deliver foreign interactions ("an open fork bug whose mechanism is not yet identified; see doc-109 G13b") and that the guard is "the defense against it". The fork retracted G13b on 2026-12-06 (doc-109 2026-12-06 entry: the 09-30 twin-authored row was a misread; a live two-app probe delivered 0 foreign interactions). TASK-1157 wrote the current wording from the since-superseded 2026-10-04 status.
What: reword the header - the guard is defense-in-depth against a non-Discord gateway delivering foreign interactions; no known live bug; cite doc-109. Keep the guard itself.
Acceptance: header matches doc-109 status of record; no behaviour change.
<!-- SECTION:DESCRIPTION:END -->
