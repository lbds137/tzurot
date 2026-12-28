---
id: TASK-1643
title: >-
  doc-14 reopened - UX enforcement move (ESLint rules + ratchet for vocabulary
  drift) - Tzurot B theme
status: Done
assignee: []
created_date: '2026-12-03T22:32:19Z'
updated_date: '2026-12-28T08:40:38Z'
labels:
  - area:tooling
  - size:M
  - state:ready
dependencies: []
priority: medium
ordinal: 1623000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the owner reopened doc-14 on 2026-12-03 (verbatim: "it is kind of a thorn in my side and I keep seeing little inconsistencies in random places"); her slotting call via AUQ: run it ALONGSIDE stability, enforcement first. This is the enforcement half, slotted NOW as the Tzurot B lane theme next to the doc-11 stability epic (agentic scaffolding keeps the main slot).

What: extend UX enforcement so new drift is structurally blocked - ESLint rules plus a literal-adoption ratchet per platform-portable-ux-design.md section 1 move 3 and section 4.5. FIRST check what is already enforced, so nothing is duplicated:
- ops commands:audit (already in CI) covers the command-grammar slice: category coverage, command/subcommand descriptions, subcommand naming, option-name drift, component-handler completeness (packages/tooling/src/dev/commandsAuditChecks.ts).
- ESLint no-raw-content-literals AST rule + shrinking allowlist (PR-3/#1745); ModalBuilder ban + danger-button-order rule (PR-0/#1740); selector-description live-tree invariant test (PR-5/#1748).
Uncovered candidates from section 4.5 + G10: vocabulary-registry adoption (entity emojis, badges, legends - the inconsistency class the owner keeps seeing), raw customId split ban (currently a PR-9/10 rider; may pull forward), list-grammar and timestamp conventions.

Assignee: Tzurot B claims with -a. Related: doc-14, TASK-1644 (the Fable-weeks sweep waves).
<!-- SECTION:DESCRIPTION:END -->

## Notes

Slice plan (Tzurot B, 2026-12-13, from an inventory of existing enforcement):
- Slice 1 (SHIPPED #2912, a5f6023c4): `@tzurot/no-raw-entity-glyphs` - shrink-only ratchet on raw ENTITY_EMOJI glyph literals in services/bot-client/src, seeded from the rule's own run; badges out of scope (they reuse glyphs by design).
- Slice 2 (SHIPPED #2914, 44483061b): `@tzurot/no-raw-custom-id-split` - shrink-only ratchet, 14 splits in 9 files grandfathered (seeded from the rule's run); `utils/customIdFamily.ts` (defineCustomIdFamily) exempt by constant; shared `bot-client-scope.ts` helper for both ratchets. Review lows carried in docs/local/next-pr-lows.md "From #2914" for slice 3.
- Slice 3 (SHIPPED #2915, 59efe6d62 + 26262025c): `@tzurot/no-raw-discord-timestamp` - ratchet-only (formatDiscordTimestamp already existed); raw `<t:` literals + discord.js `time()` calls, 6 sites in 5 files grandfathered; migration is TASK-1747 (lane A). Shared `report-excerpt.ts` for both ratchets (CPD fix); #2914 lows folded. Review lows carried in docs/local/next-pr-lows.md "From #2915".
- Slice 4 (SHIPPED #2917, merge a2c33299a): `@tzurot/no-inline-bullet-separator` - list grammar (spec 2.4/2.5); a bullet is a marker only when line-leading AND followed by content, so bare separator constants (FOOTER_DELIMITER) count; LISTING_BULLET exempt. 18 sites in 12 files grandfathered; migration is TASK-1748 (lane A). Shared `budget-report.ts` (reportOverBudget) across the four ratchets (CPD fix); #2915 lows folded. Review lows 1, 2 and 4 carried in docs/local/next-pr-lows.md "From #2917"; low 3 (design-doc row) fixed on develop.
- Next slice: none scoped; the remaining spec checks need an inventory pass first.

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
12-13 slice 3 grounded: formatDiscordTimestamp ALREADY EXISTS (common-types dateFormatting.ts:464, ~16 bot-client callers) — prior note that the helper is a bot-client runtime file to write was stale. Slice 3 = ratchet-only: @tzurot/no-raw-discord-timestamp (raw <t: literals + discord.js time()), 6 sites/5 files grandfathered; migration filed separately (runtime, lane A). Spec docs/local/dispatch/task-1643-discord-timestamp-ratchet.md.

12-13 slice 4 scoped (list grammar): spec §2.4/§2.5 make · the inline separator; checkable piece = inline • (17 sites/11 files; the first grep count of 15/9 missed two backslash-u2022 escape sites, caught by the full-tree cloud lint) → rule no-inline-bullet-separator, line-leading • bullets sanctioned (LISTING_BULLET). Row grammar (numbering, └) already structural via listEmbedBuilder. → and — ruled out for linting: mostly semantic (old → new), not separators. Spec docs/local/dispatch/task-1643-inline-bullet-ratchet.md.

12-15 Deck (fleet CLAIM-STALE): set back to To Do; Tzurot B stopped, no activity since 12-13. No branch/PR open. Pick up from the Description when Tzurot B next runs.

Verified done on develop (ce7445151, 6f0394d25, 64ff1c76b, 19d5dd442): all 4 scoped ESLint ratchets registered in packages/tooling/src/eslint/index.ts and wired in .husky/pre-push. Badges were scoped out by design; follow-up migrations are tracked in TASK-1745, TASK-1747, and TASK-1748.
<!-- SECTION:NOTES:END -->
