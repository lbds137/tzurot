---
id: TASK-1653
title: >-
  Free-router turns hide the routed model in the footer - quotaFallback
  suppression beats the routing arm
status: Done
assignee: []
created_date: '2026-12-04T01:19:17Z'
updated_date: '2026-12-04T23:44:45Z'
labels:
  - area:bot-client
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1629000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
PICK RECORDED 2026-12-04 08:39 EST (owner, relayed via Deck from her AUQ answer): **emoji-compact ships as the default footer form** (Fable's recommendation). HOLD LIFTED — implement once, owner-approved via this pick. Reasons stay words (usage limit reached / out of credit / rate limited = throttle only, decided 12-03 22:18); /inspect remains the words floor; a per-user 'footer style: words' setting is the a11y escape hatch. Mockup matrix: ~/.local/state/lane-meters/footer-matrix-paste.md (19 scenarios, counts mechanically verified; wrap 42 typical / 63 owner best case). Design of record: the Fable tiered design (~/Projects/deck/fable-tzurot-footer-2026-12-03.md; mobile-first follow-up 2 supersedes earlier wording where they differ).

Why: three owner asks of 2026-12-03 (relayed via Deck), now one redesign instead of three patches:
1. Bloat review: the whole footer gets reviewed for bloat before anything is added (owner ruling 20:20; Fable input wanted on what belongs - taste call).
2. Routed model: when the OpenRouter free router serves a turn, the footer should name the model it actually routed to. The response already carries it. Grounding: the routedModel plumbing SHIPPED (TASK-826 Done): readRoutedModel reads metadata.model_name (services/ai-worker/src/services/multimodal/readRoutedModel.ts:18, populated at services/ai-worker/src/services/modelInvocation.ts:224), the field is threaded to bot-client, and buildModelFooterText (packages/common-types/src/constants/discord.ts:442 region) has a routing arm - but it fires ONLY when quotaFallback is undefined, and the guest-mode category renders BARE by the owner-approved composition of TASK-817/826 (PR #2255). A free-router turn has quotaFallback set (guest_mode), so the routed model is invisible exactly where the owner wants it named. Vocabulary SETTLED per TASK-826: the word is (routed), same as /inspect - do not re-decide it.
3. Fallback notice: when a free user is quietly switched from GLM to the OpenRouter free router, the reply should say so (owner picked "yes, show a notice" 20:17) - though she then noted such a notice probably exists already; verify what today's headroom-fallback path actually shows (prior art: TASK-1284 added the (no coding plan key) suffix for keyed-user fallthrough; the route-chain attribution covers promotion-failure swaps) and let the Fable design decide the final form.

Design input (2026-12-03): Fable's footer review + style spec landed at ~/Projects/deck/fable-tzurot-footer-2026-12-03.md (three sections; follow-up 2 - mobile-first, emoji tags - supersedes earlier wording where they differ). Owner pick: "let me see it first" - render matrix mockups in a dev channel (wrap-ruler line first so she reads the wrap point on her phone, then rows in words AND emoji-compact forms, today's footer beside each), then AUQ her with the link. Notable Fable findings folded in: the routed-model arm is skipped whenever quotaFallback is set (discord.ts:719-720); a piggyback denial notice line already exists (responseFooter.ts:164-166) but the deny reason itself never crosses the wire (guestModeOverrides.ts:56-58); with the model footer hidden, swap reasons vanish for non-guests (responseFooter.ts:144).
Related: the misleading rate-limited-vs-no-credits copy is TASK-1654 (root-cause confirmed, proceeds independently). REASON VOCABULARY DECIDED by owner 2026-12-03 22:18 EST (via Deck): Fable's split adopted - plan/window exhaustion = "usage limit reached", short-term request throttle = "rate limited", credit/arrears = "out of credit" per the accepted map. The mockups PRESENT this split; they do not offer it as a choice. The "(routed)" wording and guest-mode no-arrow rule from TASK-817/826 stand unless the Fable design explicitly revises them; any revision is the owner-approved new composition.
OWNER RULINGS 2026-12-04 09:17-09:19 EST (relayed via Deck, folding the mockup feedback):
- Footer style becomes a THREE-WAY SETTING - compact (default) / words / off - per-user AND per-character. It REPLACES the existing on/off footer boolean and the planned words-only setting mentioned above (that escape hatch is no longer a separate item - it is the middle position of this setting). Naming, migration shape and storage are delegated engineering calls.
- Off keeps NOTICES: the off position suppresses only the model/style footer line; system notices (quota fallback, swap reasons, deny notices) still render (owner-confirmed via AUQ).
- Model links stay in BOTH styles: the model/provider links segment survives in emoji-compact and words alike - owner explicit - and width counts should not change from the mockup matrix (wrap 42 typical / 63 best case stands).
- Migration: existing off-users map to off; all others map to compact (the new default); release notes cover the change for existing users.
Deck design notes (09:17 relay, from a grep not a full read - VERIFY AT BUILD TIME): the footer MODEL strip pattern at discord.ts:823 accepts only the " • " separator while the compact mock composes " · " - the stale-pattern silent-failure class; sweep every strip/append pattern, not just the model one, when the compact style lands. Standalone-notice detection patterns differ from the model-footer pattern. Proposed regression shape: a round-trip matrix test asserting stripBotFooters(content + footer) === content across styles x modes x reasons. Words-style history compat: old embeds with words footers keep rendering after the switch.
LAUNCH 2026-12-04 10:06 EST (15:06Z): dispatched as the deck-platform cloud unit (spec docs/local/dispatch/spec-task-1653-r1.md, machine-local; branch feat/footer-style-three-way from origin/develop dac124071f); report reads from sibling ref cloud-results/task-1653/r1. This task stays In Progress until the driver reads the r1 report, opens the PR, and review lands.
Acceptance: one PR implementing the Fable-approved tiered design; the three asks above each demonstrably answered in it (or explicitly declined in the design with the owner's yes); footer length budget stated in the design and pinned by tests; every changed rendering case pinned by a test proven able to fail.
OWNER RULINGS 2026-12-05 (via Deck AUQ): recommendations accepted - never drop the `late` tag; the FOOTER_FAILURE_ONLY_REASON wordings ship as-is. Separately (Lila 12-05): never shorten a displayed model name - show the exact slug sent to the provider. This REVERSES the Fable spec lines 24 (drop vendor prefix) and 85 (truncate at 24 chars) adopted here; the rest of the spec stands. Reason: the vendor prefix is a route signal (OpenRouter slugs carry it, z.ai-direct slugs do not), and the shortening was "a little overly aggressive". Implementation: TASK-1679.
<!-- SECTION:DESCRIPTION:END -->
