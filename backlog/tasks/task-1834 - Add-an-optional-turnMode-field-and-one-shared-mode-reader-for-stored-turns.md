---
id: TASK-1834
title: Add an optional turnMode field and one shared mode reader for stored turns
status: Done
assignee: []
created_date: '2026-12-21T23:18:54Z'
updated_date: '2026-12-22T01:35:19Z'
labels:
  - area:conversation-history
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1796000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a turn mode is stored as two overlapping marks (incognito, incognitoKind) that readers interpret separately, and fresh turns store nothing. Privacy modes need one value that every reader agrees on.

What: (1) add one optional field turnMode { usesPast, leavesTrace, knowsYou } to the stored-row metadata schema; (2) one shared function resolves a stored row to a mode: the stricter of turnMode and the older incognito + incognitoKind marks when both are present (summon = all three off; session = keeps usesPast and knowsYou; mark without kind = treated as summon), a malformed turnMode reads as all off, and a row with neither stays unknown so legacy inference still runs; (3) row readers (digest selection and generation, cross-channel history, message lookup, reroll, tooling miners) go through it or through one shared SQL predicate. No writer sets the field in this release. Request, response and job schemas get the field in TASK-1835, beside the code that uses it: they strip unknown keys rather than reject them, so an early declaration would only be ignored.

Acceptance: existing rows behave exactly as before; a row carrying only turnMode is honoured by every reader over PGLite.
<!-- SECTION:DESCRIPTION:END -->
