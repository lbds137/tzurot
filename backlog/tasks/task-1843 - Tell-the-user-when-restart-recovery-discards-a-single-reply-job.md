---
id: TASK-1843
title: Tell the user when restart recovery discards a single-reply job
status: Done
assignee: []
created_date: '2026-12-22T01:11:14Z'
updated_date: '2026-12-27T02:41:31Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1805000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: owner ruling (2026-12-20): a lost or timed-out reply always shows a short notice in channels, DMs and slash commands. TASK-1798 covers jobs whose tracker slot times out while the bot is up. SingleJobRecovery.discard (services/bot-client/src/services/SingleJobRecovery.ts) still drops a persisted context at startup with only a warn log: older than the slot lifetime, personality no longer accessible, or source message unavailable. The user sees nothing. The fourth reason, channel unavailable, has nowhere to post.

What: for the discard reasons that still have a reachable channel, post the same timeout error TASK-1798 posts, reusing its notifier path where it fits. The age gate runs before any Discord fetch today and SingleJobRecovery.test.ts pins that, so a notice for an expired context needs a deliberate change there: bound the fetches so a boot after a long outage does not burst into the Discord rate limit. A context from a very long outage may deserve silence; pick a cutoff and record it. No new user-facing wording without the owner.

Related: TASK-1798 (live timeouts, merged in PR 3015), TASK-1821 (rerolls after a restart), TASK-824 (operator visibility of the same discards), TASK-1793 (redelivery).

Acceptance: a test per discard reason pins either the notice or the recorded reason for silence, and a recovery scan with many expired contexts stays inside the chosen fetch bound.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Silence cutoff: 2h (EXPIRED_NOTICE_MAX_AGE_MS; SINGLE_JOB_CONTEXT_TTL_SEC=7200s so 40m-2h outages survive in Redis while re-adoption stays gated at 40m). Fetch bound: 10 expired-context channel fetches per boot (MAX_EXPIRED_DISCARD_NOTICES=10, keeping boot REST calls under Discord rate limits and RECOVERY_TIMEOUT_MS=30s; entries >2h skip before consuming budget).

Merged in PR #3121 (2026-12-27). First cloud run green (tzb-1843-cf306dd09e-20261227T020851Z); 1 review round, 0 med+ findings (6 lows recorded on TASK-1775).
<!-- SECTION:NOTES:END -->
