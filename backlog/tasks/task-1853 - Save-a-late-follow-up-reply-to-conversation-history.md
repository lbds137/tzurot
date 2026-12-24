---
id: TASK-1853
title: Save a late follow-up reply to conversation history
status: To Do
assignee: []
created_date: '2026-12-22T04:30:56Z'
updated_date: '2026-12-24T08:59:06Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1814000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: when a reply outlives its slot, the user gets the timeout notice and later the real reply as a follow-up. recoverLateResult (services/bot-client/src/handlers/lateResultRecovery.ts) does not save that reply to conversation history, because the timeout marker carries no persona id or user message time. The character then has no record of something it said. This applied only to multi-character replies; since PR 3015 it also applies to single message and slash replies.

What: carry the missing fields on the marker (SyntheticTimeoutContext in MultiTagPersistence.ts) and save the follow-up like any other reply, with the privacy mode of the original turn. Decide what happens to the timeout notice row already saved for the same turn, so the turn does not end up with two assistant rows. Do this after TASK-1835, which gives the job its mode.

Acceptance: a real-chain test shows the late reply saved once with the mode of its turn, and nothing readable left behind for a turn that must leave no trace.
<!-- SECTION:DESCRIPTION:END -->
