---
id: TASK-1670
title: >-
  Free-tier fair-share and vision-fallback meters consume before the call and
  never refund zero-spend failures
status: To Do
assignee: []
created_date: '2026-12-05T17:08:10Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1643000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: .claude/rules/01-architecture.md (Spend-Idempotent Retries) requires zero-spend failures to be counter-neutral (consume-then-refund). FreeTierRequestQuota.tryConsume advances the user window ZADD, the active ZADD and the NX-gated global INCR (FreeTierRequestQuota.ts:217-229) with no refund path; VisionFallbackQuota.ts:81 INCRs per image the same way. A guest hitting 429s on a :free route burns window slots and global daily units, then gets the FREE_TIER_QUOTA bring-your-own-key denial instead of a transient message. Consume sites: FreeTierRequestQuota.ts:220-228, ZaiFreeTierAdmission.ts:131, quotaFallbackRunner.ts:367, visionAuthResolver.ts:453, VisionFallbackQuota.ts:81.

What: tryConsume returns a refund handle that undoes exactly what this call advanced (ZREM the requestId, DECR global only if this call won the NX marker); callers refund on a zero-spend failure, gated symmetrically with consume. Related: TASK-1580.

Acceptance: per-site tests for a 429 turn leaving counters unchanged and a spent turn keeping its unit.

Source: cloud ultrareview of a 32-file slice (2026-12-05); mechanism spot-checked by code reading in the main checkout, not runtime-confirmed.
<!-- SECTION:DESCRIPTION:END -->
