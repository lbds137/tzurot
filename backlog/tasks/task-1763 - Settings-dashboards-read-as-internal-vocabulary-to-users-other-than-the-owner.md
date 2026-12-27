---
id: TASK-1763
title: Settings dashboards read as internal vocabulary to users other than the owner
status: Done
assignee: []
created_date: '2026-12-14T06:17:33Z'
updated_date: '2026-12-27T05:03:07Z'
labels:
  - area:bot-client
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1727000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the owner (2026-12-14, screenshot of the channel Memory page) judged the settings dashboard confusing for other users. Observed on that page: each setting shows a value line and a source line with no labels ("Enabled" / "Set here", "10" / "Auto (default)"), so it reads as two settings or as a contradiction; names are pipeline vocabulary (Verbatim Exchanges, This-Channel Content: Every turn, Cross-Channel Content: Both sides, Share Chat History: Always Shared); numbers have no direction (Memory Relevance 0.5); "Auto (follows Max Messages)" points at a setting on another page; one emoji marks several different things (scroll for This-Channel Content, Share Chat History and the value Always Shared); "Set here" never says whether here is the channel, the character or the user.

What (owner ruling 2026-12-14, AskUserQuestion: plain wording + help, no regrouping, no behaviour change): plain-language names; a one-line description per setting (embed line and/or the edit select menu option description); a labelled source line (e.g. Source: this channel / Default); numbers carry their direction and meaning; cross-references name the page they point at; one distinct emoji per concept. Applies to every settings dashboard sharing the builder (channel, character, defaults, admin system), not only this page.

Where: services/bot-client/src/utils/dashboard/settings/settingsConfig.ts and SettingsDashboardBuilder.ts (labels and source rendering), settingsIndexView.ts.

Acceptance: a reader who has never seen the code can say what each setting does, what its current value means and where it was set, from the dashboard alone; snapshot or builder tests pin the new labels; seyag:accessibility pass (source marker is not colour alone).
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Re-raised 2026-12-21 (Lila, relayed by the Characters session): "the settings are labyrinthine and confusing tbh. they really really need streamlining". This may supersede the 2026-12-14 no-regrouping ruling; confirm with Lila first, with a before/after mock-up. Points raised: (1) the admin panel does not say which bot it belongs to, or that global settings stay on that bot; (2) how much past a character rereads is spread over This-Channel Content, Verbatim Exchanges, Cross-Channel History, Cross-Channel Content, Cross-Channel Max Messages, Archive Split Render and the Recent Days list; (3) 11 pages mix rollout switches (Archive Summary Enqueue, Promotion Opt-Out) with everyday ones; (4) raw slugs are shown; (5) Set here, Parent Value and Auto (from admin) leave the layering to the reader. Related: doc-106.

RULED 2026-12-21 (Lila, asked directly): "Yes, mock-up first (Recommended)". Regrouping is now allowed, which supersedes the 2026-12-14 no-regrouping ruling. Next step: a before/after mock-up; nothing is built until she approves it.

More evidence for the mock-up, 2026-12-21. Lila directly, on Archive Split Render: "I dont even understand what split render does" (apostrophe dropped). Lila relayed by Characters: "I'm not even sure if individual characters have like their own override or if there's actually an admin level setting that kind of sets the character override. Like it's a mess." Both exist: a five-layer cascade, admin lists that name characters (digest, archive split), and archivePromotion.ts writing crossChannelRenderMode user-only into the character layer unprompted. Mock-up ideas (from Characters, not Lila): show the value in effect plus one sentence saying who set it; move per-character lists onto the character page as on/off; nothing automatic writes into a layer that looks like a personal choice.

Owner ruling 2026-12-21 (asked directly, mock-up shown first): "Yes, build this (Recommended)". Approved shape: admin home page plus 8 topic pages (Chat history, Long-term memory, Voice, Display and images; Automatic memory work, Models, Limits and free use, Safety and sync); the bot is named first; plain setting names; one line under each setting saying who decided it; choices described by what the character will see; the three admin ID lists (archive split render, recent-days digest, promotion opt-out) become one Automatic / Always on / Always off switch on the character page; the bot stops writing crossChannelRenderMode into the character layer; every other setting stays. The mock-up is a local owner-review file.
Build order, one PR each: (1) who-decided line and bot name, display only; (2) plain names and choice descriptions, display only; (3) home page and 8 topic pages; (4) character switch, data change, replaces the three lists and the promotion write. The merged older-replies setting is TASK-1849 and lands with its own mode contract; until then the two content settings sit side by side on the Chat history page. Each step reaches prod only with a release the owner approves.

2026-12-21 findings for the character switch (slice 4), read-only prod reads: Lilith coverage is 176 of 1952 memories used in the last 30 days (9 percent, bar is 95): 1623 never summarized, 176 done at v2, 110 done at v1, 21 pending, 19 failed, 3 dead. Loop by code reading: enqueueSummaryRefreshes in factRetrievalHelper.ts fills old memories only for characters already on archiveSplitRenderPersonalities, so Automatic cannot turn on for an unlisted character with a large backlog without a fill step. The digest list holds 18 names, the split-render list 17 (Lilith missing). Digest limits: RECENT_DAYS_DIGEST in constants/recentDaysDigest.ts, hard cap 450 tokens in the prompt, 10 generations per sweep, z.ai route only; 6 stored digests averaged 1224 characters. OPEN for Lila at slice 4: the Characters session suggests digest on for everyone by default with a per-character off switch. Not her ruling. Count active user-and-character pairs first.

Slice 1 (who-decided line, bot name in titles) merged to develop as PR #3017 on 2026-12-22. Not live in prod until a release. Slice 2 (plain names, choice descriptions, plus review findings 1-3 of #3017) is next.

Slice 2 (plain names and per-choice explanations) merged as PR #3019 on 2026-12-22. Its nine review lows ride slice 3 (listed in docs/local/next-pr-lows.md); the screens have not been viewed in Discord. Slices 3 (home page plus 8 topic pages) and 4 (per-character switch) remain.

Slice 3 (home page plus 8 topic pages) merged as PR #3020, commit b4c0494b8, on dev since 2026-12-22 12:14 UTC. Nobody has looked at the screens in Discord yet; that look is with the owner. Next: slice 4, the per-character switch, ordered with TASK-1849.

Lila ruled 2026-12-22 (ask tool): the recent-days recap is on for every character by default, with a per-character off switch. Built with slice 4 (character switch); goes live for everyone only after the voice test (TASK-1848) shows the recap is not harming how characters sound. The approved mock-up line for condensed memories plus recap becomes two controls. Order: TASK-1849 ships before slice 4.

Slice 4 semantics confirmed by the owner 2026-12-22: owner-only switches; condensed memories Automatic / Always on / Always off, Always on takes effect at once (a memory without a summary shows the user message plus up to 700 characters of the reply and queues the missing summary); recent-days recap Use the default / On / Off per character, default off until TASK-1848. Build in three parts: resolver and storage with no visible change, then the switches, then the recap default.

2026-12-22: slice 4a spec drafted (resolver and id-keyed map, no visible change); PR 3026 merged so it can start.

Ruled by Lila 2026-12-22 (AskUserQuestion, Yes, rename it): the settings label Character's older replies becomes Older character replies. Ships with slice 4b.

Slice 4a merged 2026-12-22 as #3027 (d682782f4): readers resolve a per-character memory switch by id, explicit choice first, then the admin lists. No writer yet, nothing visible. Next: 4b-1 owner-only save route plus the six #3027 review lows; 4b-2 the page; 4c the recap default (off until TASK-1848).

Slice 4b-1 merged 2026-12-22 (PR 3029, b14940323): owner-only PATCH /api/admin/settings/character-memory-switches saves one character's condensed/recap choice. No visible change yet. Next: 4b-2 (character settings page), then 4c (bot-wide recap default, off until TASK-1848; takes the four open #3029 lows).

Slice 4c test gap (found while writing the 4b-2 PR): nothing asserts directly that saving a character memory switch moves admin_settings.updatedAt, so that a bot-wide settings page already open is refused on its next save. The refusal itself is pinned (systemSettings.component.test.ts, a stale token is rejected with 409). Add in 4c: PATCH character-memory-switches, then PATCH /system with the token read before it, expect 409.

Slice 4b-2 merged: PR #3030 (0c3b23439), the owner-only memory switches page in /character settings. Remaining: 4c (bot-wide recap default, off until TASK-1848; takes the review lows from #3029 and #3030). Order: TASK-1467 goes first.

Slice 4c merged 2026-12-23 as PR 3041 (6e8375c8a): one bot-wide switch, off by default, gives every character the recent-days recap; a character's own page can still switch it off. Turning it on waits for TASK-1848. That completes the approved build order (slices 1 to 4). Converting and retiring the old slug lists is its own task, after the 3.1.0 deploy.

2026-12-27: the open part of the voice test moved from TASK-1848 to TASK-1967; turning the bot-wide recap on waits for that card.
<!-- SECTION:NOTES:END -->
