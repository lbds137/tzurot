---
id: TASK-2008
title: 'Reference and memory reads: repeat the ownership checks at read time'
status: To Do
assignee: []
created_date: '2026-12-28T09:21:55Z'
labels:
  - area:db
  - size:M
  - state:ready
dependencies: []
priority: low
ordinal: 1966000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: small hardening left over from the same review as TASK-1978. The writes are already checked; the reads trust them.

What: FactStore.findActiveFactsBySourceMemoryIds takes the persona as well as the character; PersonaResolver.loadPersonalityOverride also requires that the persona belongs to the user; decide whether the diagnostic route in api-gateway should apply the /inspect redaction itself or whether the bot stays the only place.

Acceptance: a test per read with a row that belongs to somebody else, and the third point decided with its reason written here.
<!-- SECTION:DESCRIPTION:END -->
