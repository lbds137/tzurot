---
id: TASK-1604
title: >-
  Testing discipline: a new mode entering existing machinery needs a mode
  contract and a real-chain test
status: In Progress
assignee:
  - tzurot-b
created_date: '2026-11-28T23:34:00Z'
updated_date: '2026-12-06T15:07:13Z'
labels:
  - area:testing
  - size:M
  - state:ready
dependencies: []
priority: high
ordinal: 1594000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: one owner prod smoke of beta.253 (Lila 11-28) found three bugs in the two features that had just shipped (TASK-1601, 1602, 1603), and no test or review round had caught any of them. They share one shape: a NEW MODE ran through EXISTING machinery under a semantics that machinery never assumed. Reroll means "as of the original reply", but the context fetch, the DB hydration and the sync delete pass all assume "as of now" (1601, 1603). Edit Response means "the user's own text", but the text may carry our own footer (1602). Each module was unit-tested with its neighbours mocked. 02-code-standards already holds the right principles (Core Principle 7 wiring test; the two-way sweep), but nothing makes them fire at authoring time, so they did not.

Ownership (Lila 11-28): the GENERIC discipline, items (1) to (3), belongs to Seyag, so every project gets it. Handed to the Seyag session 11-28 as a generic unit for its testing-discipline skill and review check. Tzurot keeps items (4) and (5), wires the skill into its spec template, and thins its duplicate rule text (02-code-standards Core Principle 7, the two-way sweep, the tzurot-testing seam elaborations) to pointers once the Seyag skill lands. Until it lands, the TASK-1603 fix PR carries a mode contract by hand. Seyag tracks it as seyag TASK-280. Second Lila ruling 11-28: the whole test-tier taxonomy moves to Seyag too. That covers the five tiers, schema vs contract, golden-fixture contracts, the decision flowchart, the suffix-to-tier guard, property and mutation testing, per-tier triggers and the definition of done; it was sent to Seyag as a second unit. When it ships, Tzurot thins TESTING.md § Test Tier Taxonomy and its neighbours, plus the tzurot-testing skill, down to the project wiring: the suffix map, PGLite, the runner commands and the Machloket harness. guard:test-taxonomy must then point at the new home rather than break.

What: (1) Mode contract. When a spec or PR adds a mode, flag or entry point into an existing pipeline (reroll, weigh-in, edit, chime-in), it carries a table: every input the pipeline reads and every side effect it has (DB writes and deletes, sync, memory, cache, hydration), the mode's required semantics for each row, and the test that pins each row. Lives in tzurot-orchestration spec template + PR template; the rule line goes in 02-code-standards beside the two-way sweep. (2) The review agent checks for the table and challenges missing rows. (3) At least one real-chain test per mode, with only external boundaries faked (Discord, Prisma or PGLite, model client), proven red against a mutation. (4) Retro pass: run the contract now on Reroll (both shapes), Edit Response, Chime In and Edit Character, and file what it finds before the next smoke does. (5) Backstop: doc-114 handler-level e2e (Machloket) for these flows. Whether that tier can see DB side effects like 1603 is unverified; check when the unit is picked.

Acceptance: the Seyag skill and review check ship (Seyag's PR); Tzurot's spec template points at it and its duplicate text is thinned to pointers, in one reviewed PR; the retro pass on the four flows is recorded with any findings filed; the TASK-1603 fix PR is the first to carry a mode contract.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
11-29 (from Seyag): seyag 0.3.248 (seyag PR #481) shipped TASK-280 (skill §5 "A new mode into an existing pipeline": the mode-contract table, a real-chain test per mode shown red under a mutation, the reviewer check) and TASK-281 (references/test-tiers.md). The install goes through Deck. Still pending in Seyag: the delegation skill's reviewer-brief clause, and seyag TASK-283 (suffix classifier, doc sync guard, distribution command). Seyag will send versions for both. Tzurot wiring for item (2): add this line to the CI review prompt in .github/workflows/claude-code-review.yml, which must land on a main-cut branch (guard:workflow-sync): "If the PR adds a mode, flag or entry point to an existing pipeline, check for the mode-contract table (seyag:testing-discipline §5): no table, or a mode-sensitive input or side effect with no row, is a finding."

12-06 (tzurot-b): retro pass (item 4) run at 0e75f7655. There were four read-only audits, one per flow. All are code-read only; no tests were run.
- Method check: the Reroll audit independently surfaced both known rows. The first is the context window "as of the original reply" (TASK-1601). The second is the sync delete pass bound, pinned at ConversationSyncService.component.test.ts:671 by the 1603 fix.
- Findings filed:
  - TASK-1692 (high): visibility PATCH, no cache invalidation.
  - TASK-1693: text edits, no invalidation.
  - TASK-1694: stale dashboard session replay.
  - TASK-1695: sync collation damage on an edited multi-chunk reply.
  - TASK-1696: personal chime-in stores the sentinel in LTM.
  - TASK-1697: anonymous chime-in row under the invoker persona.
  - TASK-1698: reroll max-age, epoch, LTM and cross-channel anchored to now.
  - TASK-1699: reroll re-runs trigger-row writers.
  - TASK-1700: real-chain test per mode, plus the smaller unpinned rows.
- The shared shape across all four flows: the tests that pin each mode mock the seam the mode crosses.

Retro mode contracts (code-read, 0e75f7655):

Reroll

| Input or effect | Required semantics in the new mode | Pinning test |
| --- | --- | --- |
| Live Discord fetch window | as of the original reply (createdBefore bound) | `MessageContextBuilder.test.ts:1125` pins the weigh-in `before` id bound only, as a unit test with the seam mocked (`DiscordChannelFetcher.test.ts:1016` is the generic before-parameter test, not reroll-specific); the createdBefore time bound is unpinned; real-chain: GAP (TASK-1700) |
| Sync delete pass | bounded by the anchor; absence beyond the window is not delete evidence | `ConversationSyncService.component.test.ts:671` |
| Max-age cutoff | anchored to the original reply | GAP (TASK-1698) |
| STM context epoch | the epoch in force at the original reply | GAP (TASK-1698) |
| LTM retrieval | upper bound at the original reply | GAP (TASK-1698) |
| Cross-channel history | createdBefore the original reply | GAP (TASK-1698) |
| Trigger-row writers | not re-persisted | GAP (TASK-1699) |
| Turn text answered | the stored trigger content | GAP (TASK-1699) |
| Memory createdAt | consistent with the committed row createdAt | GAP (TASK-1700) |
| Sync edit pass under reroll | does not rewrite the new reply | GAP (TASK-1700) |
| Duplicate detection and usage rows | owner product call | GAP (TASK-1704) |

Edit Response

| Input or effect | Required semantics in the new mode | Pinning test |
| --- | --- | --- |
| Sync collation of an edited multi-chunk reply | round-trips losslessly | GAP (TASK-1695) |
| Memory after an edit | resynced or explicitly left | GAP (TASK-1695) |
| editedAt | written once, by the PATCH | GAP (TASK-1700) |
| allowedMentions on edit calls | NO_MENTIONS | GAP (TASK-1700) |
| thinkingContent | cleared or kept deliberately | GAP (TASK-1700) |
| Footer stripping | user text, not model output (TASK-1602) | `editResponse.test.ts:490` |

Chime In

| Input or effect | Required semantics in the new mode | Pinning test |
| --- | --- | --- |
| LTM user message | not the weigh-in sentinel | GAP (TASK-1696) |
| Persisted personaId when incognito | not the invoker's persona | GAP (TASK-1697) |
| Dedup key | distinguishes incognito | GAP (TASK-1700) |
| STM epoch with incognito:false | retained | GAP (TASK-1700) |
| Unanchored delete pass | bounded | GAP (TASK-1700) |
| Tag fan-out | owner product call | GAP (TASK-1705) |

Edit Character

| Input or effect | Required semantics in the new mode | Pinning test |
| --- | --- | --- |
| Personality cache on text edit | invalidated | GAP (TASK-1693) |
| Personality cache on visibility change | invalidated | GAP (TASK-1692) |
| Dashboard session vs out-of-band writes | not replayed over them | GAP (TASK-1694) |
| Session key after slug rename | follows the new slug | GAP (TASK-1694) |
| Slug uniqueness race | 409, not 500 | GAP (TASK-1700) |
| Cleared required field | rejected, not silently ignored | GAP (TASK-1700) |
| displayName when omitted | unchanged, not overwritten with name | GAP (TASK-1700) |
| isPublic in the update schema | applied or rejected, not dropped | GAP (TASK-1700) |

Acceptance clause "the TASK-1603 fix PR is the first to carry a mode contract" cannot be met as written. The 1603 fix (26d14bad8) shipped inside release PR #2838 as a hotfix. The adjacent feature PR #2837 carries a sync-anchor table, not a §5 mode contract. The Reroll retro table above stands in as the first full contract. The next PR that adds a mode is the first to carry one under the new rule.

Item 5 (doc-114 e2e backstop) is deferred. The handler-level e2e for these four flows is a "Later unit" in doc-114. It is blocked on the https-only origin check in getConfig (discordInstanceOrigin.ts) against the http harness. DB side effects remain unverified, because that tier observes the Discord API surface only. Promote when: doc-114 schedules its handler-level unit. That unit then needs a DB observation path for a 1603-shaped check.

Scope split (announced 12-06): the test-tier taxonomy thinning (TESTING.md § Test Tier Taxonomy, plus repointing guard:test-taxonomy) moves to TASK-1701. The reason is that the seyag bin/test-tiers check is a plugin bin CI cannot run, so the guard repoint needs a design slice of its own. The develop PR covers the mode-contract rule, the spec-template and PR-template wiring, and the CP7 and seam-elaboration pointers. The two-way sweep stays in 02-code-standards, because seyag §4 does not cover it.
<!-- SECTION:NOTES:END -->
