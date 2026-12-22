---
id: TASK-1849
title: >-
  Summarized history covers other characters in the channel and cross-channel
  history
status: Done
assignee: []
created_date: '2026-12-22T03:27:01Z'
updated_date: '2026-12-22T20:24:21Z'
labels:
  - area:ai-worker
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1811000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the owner wants every history entry from any AI character summarized (relayed by the Characters session 2026-12-21, not confirmed with her directly). TASK-1847 turns on the existing mode, which leaves two kinds of character text word for word.

Gap 1, other characters in the same channel: renderSummarizedEntry in services/ai-worker/src/services/context/sameChannelRender.ts returns any assistant entry whose personalityId is not the responder unchanged. Exchanges are also segmented around the responder only.

Gap 2, cross-channel history: crossChannelRenderMode is both or user-only (packages/common-types/src/schemas/api/configOverrides.ts), applied by the pure function applyCrossChannelRenderMode in packages/common-types/src/utils/crossChannelEnvironment.ts, called from ContextAssembler.ts. It needs a summarized value plus an async lookup step before the render, and the dashboard option.

Fix shape (code reading only): findUsableAssistantSummariesByTriggerIds in packages/conversation-history/src/assistantSummaryLookup.ts already takes a personalityId, so gap 1 is one lookup per character present, or one query over several ids keyed by character and trigger. Keep the fallback: no usable summary means word for word.

Check while building: persona scope. The lookup filters by personality and trigger id, not persona; confirm a summary of an exchange with another user, or an incognito turn, cannot enter a prompt that would not have carried the original row.

Out of scope: the size of the verbatim window (default 10 exchanges), which is the owner call Characters is raising with her.

Acceptance: with summarized on, older replies by any character in the channel, and character replies in cross-channel groups, render as stored summaries when one exists; both and user-only are unchanged; mode contract table and one real-chain test in the PR.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
DESIGN CHANGE 2026-12-21 (Lila as relayed by the Characters session, not yet confirmed directly): cross-channel history should behave like this-channel history. Proposed shape: sameChannelRenderMode governs both blocks through one shared renderer and crossChannelRenderMode is retired as a separate choice; the cross-channel on/off switch and the message cap stay.
Why user-only exists: D2 in docs/proposals/backlog/recent-days-digest.md plus the rulings on TASK-1037 and TASK-1038. The digest was built to replace the character side that user-only drops. It was a pair for voice drift, not a duplicate guard. A summarized render drops nothing, so that coupling no longer forces a separate mode. The overlap that remains is a summary and a digest entry covering the same day.
Verbatim window, OWNER QUESTION OPEN: recommendation is that the current channel keeps its own newest 10 exchanges and other channels get none, with word-for-word only as the fallback where no usable summary exists. One total of 10 across all channels would let recent talk elsewhere push the current conversation out of its own window.
Migration, prod counts read 2026-12-21: crossChannelRenderMode user-only on 18 personalities.config_defaults rows and 2 user_personality_configs rows; no other values stored. When this lands, remove the key from all 20 by a data migration that runs after the deploy, and in the same PR stop archivePromotion.ts writing it and drop it from the convergence test there (MEM-ARCH-033 and memory-archive-design.md follow). Until then the 20 stay as they are. The 18 characters inherit the admin mode, so the shared behavior must not go live while that mode still resolves to both.
Cross-channel rows are already limited to the responding character (getCrossChannelHistory takes one personalityId), so gap 1 (other characters) applies only to the current channel.

RULED 2026-12-21 (Lila directly, AskUserQuestion): "Summaries only (Recommended)". The current channel keeps its own newest exchanges word for word per its setting; character replies from other channels are always summaries, or full text where no usable summary exists. This settles the OPEN verbatim question above. Turning it on live is still hers to approve.

RULED 2026-12-21 (Lila, asked directly): lilith-tzel-shani has user-only on prod without the digest; fix is "Add her to the digest (Recommended)". Lila adds the slug to Recent Days Digest Personalities in the prod bot admin settings; not yet confirmed done. The user-only key is still removed by this task.

2026-12-22: goes before TASK-1763 slice 4 (engineering call: both rewrite archivePromotion.ts promoteOne and MEM-ARCH-033/036; this one deletes the crossChannelRenderMode write). Verified: ConfigOverridesSchema is .strip(), so stored crossChannelRenderMode keys are inert once retired; the row cleanup becomes a later optional migration and does not ride this release. Prod and dev counts: no stored sameChannelRenderMode user-only anywhere; cross-channel user-only on 18 personality rows and 2 user rows in each. Lilith digest edit is confirmed in prod (18 entries).

Merged 2026-12-22 as PR 3026 (commits 5b77756b1 and 3717dc6dc on develop). Not live in prod until 3.1.0. Go-live re-check and the trace look are in the 3.1.0 deploy notes in backlog/now.md; stored-value cleanup is TASK-1866.
<!-- SECTION:NOTES:END -->
