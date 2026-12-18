---
id: TASK-233
title: 'Watch retry volume/latency after maxRetries: 0 ships'
status: Deferred
assignee: []
created_date: '2026-07-08 00:00'
updated_date: '2026-09-04 19:36'
labels:
  - 'origin:review'
  - 'area:ai-worker'
  - 'size:S'
dependencies: []
priority: low
ordinal: 233000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->

Watch retry volume/latency after `maxRetries: 0` ships — The 429-storm fix (#1556) set `maxRetries: 0` on both ChatOpenAI builds, moving ALL retry responsibility onto LLMInvoker's outer ladder. Net effect for transient 5xx blips: the SDK's in-attempt retries (which could absorb a brief blip inside one 3-min window) are gone, so a 5xx now consumes a full outer-ladder attempt instead. Intended for 429s (kills the ~9-min burn) but changes retry timing/volume against upstream for the 5xx class too. **Promote when**: post-#1556 prod metrics show attempt-count or latency regression on transient-5xx bursts (or a user reports slower recovery from a provider blip). Surfaced 2026-07-08 (PR #1556 round-2 review).

**Why:** Confirm the blast radius is benign, not just intended.
Deferred trigger: after:2027-03-15 — minted review date per TASK-1780; the event line (retry metrics regress post-1556) rides alongside. Re-look on the date; promote only if the event has fired.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
author: digest-pass
created: 2026-09-04 19:36
---
Pass 2026-09-04 (TASK-888 half 1, priority-low digest): KEEP. `maxRetries: 0` is still set on both `ChatOpenAI` builds in `ModelFactory.ts` (#1556's change is intact). This is a watch item — silence alone isn't a reason to rule out per the watches criteria, and no prod-metrics evidence either way is available from a code-only pass. Evidence: `git grep -n "maxRetries: 0" services/ai-worker/src` → present at `ModelFactory.ts:481` and `:544`.
---
<!-- COMMENTS:END -->
