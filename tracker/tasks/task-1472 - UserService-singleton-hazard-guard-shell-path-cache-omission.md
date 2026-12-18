---
id: TASK-1472
title: 'UserService singleton-hazard guard: shell-path cache omission'
status: Deferred
assignee: []
created_date: '2026-11-20T00:12:00Z'
labels:
  - area:api-gateway
  - size:S
dependencies: []
priority: low
ordinal: 1472000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: docs/reference/architecture/epic-identity-hardening.md related-items note: if UserService is ever promoted to a singleton, the shell-path cache omission becomes a hazard and needs the guard (or a documented ruling-out). Pure conditional today - the signal arrives on its own.
What: on promotion, add the singleton-hazard guard for the shell-path cache or record why it is not needed.
Promote when: UserService is promoted to a singleton.
Deferred trigger: after:2027-03-15 — minted review date per TASK-1780; the event line (UserService becomes a module-level singleton) rides alongside. Re-look on the date; promote only if the event has fired.
<!-- SECTION:DESCRIPTION:END -->
