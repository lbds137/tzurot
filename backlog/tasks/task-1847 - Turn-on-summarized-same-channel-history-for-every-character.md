---
id: TASK-1847
title: Turn on summarized same-channel history for every character
status: Done
assignee: []
created_date: '2026-12-22T03:21:18Z'
updated_date: '2026-12-30T06:27:03Z'
labels:
  - area:ai-worker
  - size:S
  - state:observable
dependencies: []
priority: high
ordinal: 1809000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: long threads feed each character its own older replies word for word. sameChannelRenderMode=summarized swaps those for stored summaries, but it is set for only two characters, one by one.

Verified 2026-12-21 (prod read-only settings and counts, plus code): the admin default is unset, so the hardcoded default both applies (packages/common-types/src/schemas/api/configOverrides.ts). The /admin settings Memory page already exposes the setting (services/bot-client/src/commands/admin/settings.ts builds its pages with buildCascadePages), and an admin value reaches every character without its own override. Summary production is on in prod and is not limited to listed characters (services/ai-worker/src/services/PgvectorMemoryAdapter.ts, enqueue on write). Of memories from the last 7 days, 264 of 288 have a finished summary; a turn with no usable summary renders word for word.

This reverses part of the 2026-11-24 ruling on TASK-1039 that dropped slice 2 (measured default N, override cascade). That read saw no move toward the card register, so this is not expected to cure the shared GLM vocabulary by itself.

Owner question: Should summarized history be the default for everyone who uses the bot, or only for your own chats?
Recommendation: everyone, through the admin setting - it is reversible, needs no deploy, and anyone can still switch it back per character or for themselves.

Acceptance: the chosen tier carries summarized in prod; prod ai-worker logs show summarized > 0 for a character other than the first two; the hardcoded default follows once the admin value has run a week without complaint. TASK-1077 (inspect cannot show substituted turns) stays separate.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
OWNER RULING 2026-12-21 (Lila, AskUserQuestion): "Everyone (Recommended)". She sets This-Channel Content to "Summarize its older replies" on the Memory page of /admin settings in prod. Still to do: her flip, then confirm from the prod ai-worker logs, then change the hardcoded default after a week without complaint.

Log check 2026-12-28 (prod ai-worker logs, read-only; the setting itself was not read). A character with no override of its own was still verbatim at 2026-12-22 03:35 UTC and rendered as summarized from 14:06 UTC, so the admin value took effect between those times (inferred). Every logged reply since then rendered as summarized. Five characters have had replies replaced by summaries (up to 19 in one prompt), at least three beyond the first two; zero-count lines are chats with fewer than 10 completed exchanges. No complaint found in the tracker; look again before the change.

The week ends by 2026-12-29 14:06 UTC. Then change HARDCODED_CONFIG_DEFAULTS.sameChannelRenderMode (type and value) to summarized, decide the two `?? 'both'` fallbacks with it (ContextStep.applySameChannelRender, ContextAssembler renderMode), and update docs/intent/memory-archive/memory-archive-design.md if it states the default.

Shipped 2026-12-30 in PR #3196 (`fe70518fb`, `claude[bot]` PASS @ `c837ea9b9`, 27/27 CI green, 100% patch coverage). Hardcoded default and both `ai-worker` fallback sites now use `HARDCODED_CONFIG_DEFAULTS.sameChannelRenderMode` (`'summarized'`). Folded carried low `#3041 (1)` into `docs/proposals/backlog/recent-days-digest.md` D8. Note: PR #3196 auto-merged to `develop` despite the "Hold merge" PR-body notice (should have been opened as a draft); prod already runs `'summarized'` via `/admin settings`, so prod behavior is unchanged.
<!-- SECTION:NOTES:END -->
