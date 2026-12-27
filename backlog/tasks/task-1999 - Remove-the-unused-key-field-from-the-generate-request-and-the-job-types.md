---
id: TASK-1999
title: 'Remove the unused key field from the generate request and the job types'
status: To Do
assignee: []
created_date: '2026-12-27T20:36:57Z'
labels:
  - area:common-types
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1957000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: userApiKey is optional in the generate schema and is copied into the job data, but nothing sets it and nothing reads it. The worker looks keys up itself.

What: remove the field from schemas/generation.ts, types/jobs.ts, the generate route and jobChainOrchestrator.ts. Confirm once more that no caller sets it and no worker reads it.

Acceptance: no userApiKey field in any request or job type; the contract tests pass.
<!-- SECTION:DESCRIPTION:END -->
