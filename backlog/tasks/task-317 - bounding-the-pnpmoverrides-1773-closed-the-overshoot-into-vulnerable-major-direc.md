---
id: TASK-317
title: pnpm.overrides bounding follow-up (undershoot direction)
status: Done
assignee: []
created_date: '2026-07-23T00:00:00Z'
updated_date: '2026-12-27T21:43:46Z'
labels:
  - area:tooling
  - origin:review
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 317000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Surfaced 2026-07-23 (#1773 review, non-blocking) — bounding the pnpm.overrides (#1773) closed the overshoot-into-vulnerable-major direction but opened the INVERSE silent-drift: a future advisory whose fix only lands in the next major (crossing one of the new `<X.0.0` ceilings) is silently blocked — `pnpm install` keeps resolving the old, now-known-vulnerable major until someone manually raises the cap. **Fix shape**: teach `pnpm ops security:advisories` to flag "advisory fix crosses an override ceiling" as a distinct actionable case (separate from the existing "transitive-only, needs manual override bump"), and/or note it in `05-tooling.md`. **Promote when**: an advisory's fix version exceeds one of the override ceilings, or the next `security:advisories` enhancement.

**Why:** The bounding sweep trades one silent-drift failure for another; detection closes the new gap the same way #1768 closed the old one.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Shipped in PR #3144 (5ae8b0f21): added seventh scope override-ceiling + blockingOverrides to security:advisories, extracted advisories-overrides.ts and advisories-workspace.ts, fixed parseOverrideKey for >=/> selectors + single-pass classifyAdvisoryScope in round 2, and folded PR #2975 round 1 carried lows (a, b, d, e).
<!-- SECTION:NOTES:END -->

## Comments

<!-- COMMENTS:BEGIN -->
author: digest-pass
created: 2026-09-04 19:36
---
Pass 2026-09-04 (TASK-888 half 1, priority-low digest): KEEP. `security:advisories` still has no distinct "advisory fix crosses an override ceiling" case — the detection gap the bounding sweep opened is still open. Evidence: `git grep -n "override ceiling\|crosses an override" packages/tooling/src` → 0 matches.
---
<!-- COMMENTS:END -->
