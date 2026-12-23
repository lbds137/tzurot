---
id: TASK-1909
title: Recheck that a memory is still visible when fact extraction commits
status: To Do
assignee: []
created_date: '2026-12-23T16:49:51Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1868000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: fact extraction reads normal memories, then waits for the model. If the user deletes or purges one of them during that wait, the commit still writes a fact citing the deleted memory, and the character can recall it until some later deletion runs the fact cascade. Read in the code (the claim in factGroupCommit.ts updates memories by id with no visibility check, FactExtractionService.ts reads visibility normal only at the start); not reproduced.

What: make the claim in factGroupCommit skip memories that are no longer normal, for the normal and the forced path. Decide what the rest of the group does: a fact built from several memories cannot be split, so the group is probably retried without the deleted ones. A retry must not bill twice for work already done.

Acceptance: a component test hides a source memory between the read and the commit, and shows that no normal fact cites it afterwards; the other memories of the group still get their facts.

Note 2026-12-23: PR 3055 (TASK-1910) moves the write of each fact from factGroupCommit.ts to factSupersessionWrite.ts (writePreparedFact). The claim on the source memories stays in factGroupCommit.ts. Start from develop after that PR merges.
<!-- SECTION:DESCRIPTION:END -->
