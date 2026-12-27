---
id: TASK-1995
title: 'When two characters share a name, a mention picks your own first'
status: To Do
assignee: []
created_date: '2026-12-27T20:36:57Z'
labels:
  - area:identity
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1953000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: names are not unique. When you mention a name that belongs both to your own character and to somebody else's public one, you mean yours.

What: pickBestCandidate in packages/identity/src/personality/PersonalityLoader.ts gets one more term, ownership by the person asking, above the others. Trace the loader cache first: if its key is the name alone, it needs the person too, or one person's answer is served to another.

Acceptance: tests with a private character of your own beside a public one of the same name (yours wins for you, the public one for others), also when the other person asked first and the cache is warm.
<!-- SECTION:DESCRIPTION:END -->
