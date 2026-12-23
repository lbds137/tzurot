---
id: TASK-1821
title: Notify user and abort interrupted rerolls after restart or long outage
status: To Do
assignee: []
created_date: '2026-12-20T18:39:33Z'
labels:
  - area:bot-client
  - area:api-gateway
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1784000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: A reroll interrupted by a restart currently drops silently with no notice to the user, and after an outage longer than the 50-minute job-record TTL a late result cannot find the record and leaves the unused reply memory behind.

What: send a short user notice when a restart drops a reroll, and when a late reroll result arrives without a live Redis job record still request gateway abort by job ID (coordinate with TASK-1590).

Acceptance: unit tests cover user notice on interrupted reroll and gateway abort fallback when the job record has expired.
<!-- SECTION:DESCRIPTION:END -->
