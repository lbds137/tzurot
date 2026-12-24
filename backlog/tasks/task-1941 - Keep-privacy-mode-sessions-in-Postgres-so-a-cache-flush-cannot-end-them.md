---
id: TASK-1941
title: Keep privacy mode sessions in Postgres so a cache flush cannot end them
status: To Do
assignee: []
created_date: '2026-12-24T09:24:55Z'
labels:
  - area:api-gateway
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1899000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: a privacy mode set on /memory lives only in Redis (keys incognito: and fresh:, services/api-gateway/src/services/MemoryModeSessionManager.ts). A flush or eviction ends every session, including the ones set to last until turned off, and nobody is told: the next chat is remembered again.

What: store sessions in a small table and read them where a turn already reads its persona, so the store being down and the turn not running are one event. Needs a migration and entries in the sync, erase and export lists. The two-switch shape maps one to one: fresh, off the record, incognito = both.

Acceptance: flushing Redis leaves every session in force; account erase removes the rows; a timed session still ends on time.

Not part of TASK-1839. The persistent per-character setting (doc-46) is a different layer.
<!-- SECTION:DESCRIPTION:END -->
