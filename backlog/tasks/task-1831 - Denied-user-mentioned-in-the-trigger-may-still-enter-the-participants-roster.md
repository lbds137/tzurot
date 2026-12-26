---
id: TASK-1831
title: Denied user mentioned in the trigger may still enter the participants roster
status: Done
assignee: []
created_date: '2026-12-21T11:27:27Z'
updated_date: '2026-12-26T17:16:32Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1793000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the denylist context filter (PR 3000 line) drops denied personas from stored history, live copies and quotes, but a denied user who is @-mentioned in the TRIGGER message may still reach <participants> with persona bio and guild info. Source: static trace by the driver on develop 8ca7bebf0 (code-read, not runtime-confirmed): `grep -n mergeParticipants services/ai-worker/src/jobs/handlers/pipeline/steps/ContextStep.ts` shows jobContext.mentionedPersonas is merged into participants by mergeParticipants in the context step, with no denylist filter on the mention path, and MemoryRetriever applyStoredGuildInfo refills guild info from the persisted store, so filtering participantGuildInfo alone does not close it.
What: trace mention resolution (contentRewriter.ts mentionedPersonas) to the participants merge; confirm by a PGLite real-chain test; then filter denied persona ids at the mention or participant layer using the DeniedHistoryScope ids.
Acceptance: a trigger that @-mentions a BLOCK-denied user yields no participant entry (bio or guild info) for that persona, pinned by a test that goes red with the filter removed.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
created: 2026-12-26T17:16:32Z

---

Shipped in PR 3108 (807b0abc6): a mention alone no longer adds a participant. The test named for the denied case, plus the review notes, moved to the follow-up card filed the same day.

---
<!-- COMMENTS:END -->
