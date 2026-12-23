---
id: TASK-1733
title: stripErrorSpoiler strips only the first spoiler match
status: Done
assignee: []
created_date: '2026-12-09T23:14:38Z'
updated_date: '2026-12-10T03:45:54Z'
labels:
  - area:common-types
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1703000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: ERROR_SPOILER_PATTERN in packages/common-types/src/constants/error.ts is non-global and unanchored, so stripErrorSpoiler removes only the first match. formatPersonalityErrorMessage puts the personality message first, so a personality message carrying its own spoiler leaves the ref spoiler in the persisted error turn (MessageHandler.ts stripErrorSpoiler call near line 519; SlotDeliveryService.ts near line 274). Found by claude-review on PR 2906 (18:04 round). What: anchor the strip to the end of the string, or strip the exact formatErrorSpoiler(category, referenceId) string as stripFooterCarriedSpoiler does. Check the actionMessage branch, which puts the spoiler mid-string. Acceptance: a test with a personality message containing its own spoiler asserts the saved content has no ref. Verify the red-green cycle first. Currently hedged in buildErrorContent.ts docblock.

Lila 12-09: first PR after the beta.257 release. Also carries PR 2906 review round 9: (1) add a two-token stripErrorSpoiler test in error.test.ts and confirm it goes red before the fix; (2) replace "separate follow-up" in buildErrorContent.ts with this task id, or drop it once fixed; (3) fix or drop the "Not verified beyond that case" hedge there; (4) quotaFallback.ts docblock: fix the "so" non-sequitur and remove the duplicate of the inline comment at about lines 562-566.
<!-- SECTION:DESCRIPTION:END -->
