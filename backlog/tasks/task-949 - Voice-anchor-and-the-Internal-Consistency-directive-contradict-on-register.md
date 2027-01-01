---
id: TASK-949
title: Voice anchor and the Internal Consistency directive contradict on register
status: Done
assignee: []
created_date: '2026-09-13T01:19:00Z'
updated_date: '2027-01-01T06:08:07Z'
labels:
  - area:ai-worker
  - size:S
  - state:dependent
dependencies: []
priority: medium
ordinal: 946000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Status 2026-10-12 (backlog review Batch A): part 2 (the reply-length clause) appears SHIPPED: services/ai-worker/src/services/prompt/VoiceAnchorFormatter.ts has no length or reply clause (grep for "length|reply" matches only `fields.length`), and commit 48a8b06fc "fix(ai-worker): drop the length clause and pet names from the voice anchor drift note" touched it. Part 1 was applied to the Default system prompt row on dev 2026-09-13 (see the comment below). Remaining: the PROD row write (owner-run command, classifier-blocked for agents) and a fresh debug payload from a conversation with an established metaphor system to verify the acceptance.

Why: a debug payload from a long-running conversation shows the model re-litigating one rule five separate times in a single reasoning trace, and losing on the axis that matters. The trace names both rules against each other explicitly, quoting the drift instruction and then overriding it by citing the internal consistency directive.

The conflict: the voice anchor (injected into the final user turn) says that pet names, running metaphors, sign-offs and habitual structure appearing in history but not in the anchor fields are drift and must not be carried forward. Protocol directive 17 (Internal Consistency, in system_prompts.content) says to track details established within a conversation and not contradict them without narrative justification. A running metaphor built up over a day satisfies both descriptions, and nothing arbitrates.

The precedence lattice has a hole. Directive 20 (System Prompt Primacy) orders system directives above conversational history. The anchor claims it outranks every earlier TURN. Neither states how the anchor relates to the system directives, which is exactly where the conflict sits.

Observed outcome: the anchor won on the cheap signals and lost on the expensive one. The model dropped the habitual emoji sign-off and the pet names, then preserved the entire drifted ledger-and-archive metaphor system by reclassifying it as earned continuity. The shipped reply opened with that register and carried it throughout, while the anchor fields describe the character as warm, bubbly and enthusiastic. The model never compared its draft against the anchor examples because it spent its budget adjudicating the drift rule.

Second defect, independent of the first: the anchor instructs the model to match the reply length these fields describe, but no anchor field describes length (personality_tone is five adjectives). The instruction cannot be followed as written, and the trace visibly flounders before picking an arbitrary word count. Directive 14 already owns length calibration.

Fix shape, part 1: scope the internal consistency directive to FACTS. Something like - Internal Consistency governs facts: names, relationships, events, physical descriptions, promises made. It does not govern voice. Register, metaphor systems, pet names and sign-offs are governed by the voice anchor. That single scoping removes the five-way litigation.

Fix shape, part 2: drop the reply-length clause from the anchor and let directive 14 own length, or give the anchor a real length field to point at.

IMPORTANT - this is a DATA edit, not a code change. Directive 17 lives in system_prompts.content, not in source. Per TASK-159 (verified by query 2026-09-04) the shared Default row is id 39e0f96c-c59c-58df-9aa8-c9ee0bd54136, is_default, used by 205 of 208 personalities and identical on dev and prod, so this is a one-row edit applied to both environments. system_prompts is sync-tracked, so LWW on updated_at applies - see 03-database.md. The anchor half (part 2) is assembled in code and is a normal PR.

This PROMOTES TASK-159, whose stated trigger is the next edit of the Default prompt. Fold its directive renames into the same one-row edit rather than touching the row twice.

Evidence is a local debug payload containing personal conversation content - do not attach it to any tracked surface. The finding above is the extractable part.

Acceptance: the two rules no longer conflict on register, verified by a fresh debug payload from a conversation carrying an established metaphor system, in which the reasoning trace resolves the drift question once rather than repeatedly and the reply register matches the anchor fields. If the register still fails to shift, the anchor is being outweighed by history volume rather than by instruction conflict, and that is a separate finding worth recording.
<!-- SECTION:DESCRIPTION:END -->

## Comments

<!-- COMMENTS:BEGIN -->
author: agent
created: 2026-09-13

---

2026-09-13: part 1 APPLIED to the Default system prompt row on dev (Internal Consistency scoped to facts; Precedence Over History names the anchor rank; Voice Fidelity added without a length clause). Prod write is the owner's command (classifier-blocked for the agent); before/after JSON under docs/local/default-prompt-{before,after}-2026-09-13.json. Part 2 (drop the reply-length clause from the code-side anchor) is branch fix/anchor-length-clause. Acceptance still needs a fresh debug payload from a conversation with an established metaphor system.

---

author: agent
created: 2026-12-28T08:04:10Z

---

Acceptance checked 2026-12-28 on fresh dev conversations: not met, the register question is still reopened in the reasoning. The shared prompt and the voice anchor also differ on the exception: the anchor requires the facts to record it, the shared prompt does not. TASK-950 comes first; then align the two texts. The design choice is with the owner, through TASK-2003.

---

author: owner-ruling
created: 2026-12-28T13:19:41Z

---

Owner ruling 2026-12-28: saved facts decide which habits of speech a character keeps, not the user reaction in the chat. Blocked on TASK-950; after it, align the shared prompt and the voice anchor on "recorded in the facts".

---

author: agent
created: 2027-01-01T04:15:20Z

---

Progress 2027-01-01: dev Default row updated (Voice Fidelity = TASK-2003 report option-A wording, "recorded in the facts ... without debating it"), byte-verified. Anchor slim is PR 3208. Acceptance: 4 replay generations on the new text show zero audit/ledger register; the resolves-once trace check awaits prompt:replay keeping thinking text (TASK-2003 sub-item, in flight). Review round 1 (BLOCK, 3 findings): (1) medium — deploy order: the drift rule now lives only in the Default row; the prod row write is a stated precondition for any release carrying PR 3208 (PR body + prod-lines.md carry it); (2) low — the 3 non-Default personalities (Calinette 95927db9, Desidara bed08eea, Nevae 6a4e415d) sit on rows with NO Voice Fidelity directive; the anchor pointer names nothing for them. Recommendation: add the Default row's Voice Fidelity text to those 3 rows, dev first, prod on your word — owner call, recorded here, not silently widened. (3) low — rename voiceAnchorDriftNote to match the pointer shape; fixup in flight.

---

ACCEPTED 2027-01-01 (evidence: `reports/prompt-replay/run-task949-accept3/`, rebuilt from develop 15e8ba2ba + the updated dev row, model glm-5.3-flash):

- Payloads: 20/20 rebuilt Emily turns carry the aligned row text ("recorded in the facts ... without debating it") and the anchor pointer ("Voice Fidelity decides what carries over from past replies"); the old 4-sentence anchor drift note is gone (0 hits on its distinctive sentences). Remaining "drift" words in payloads are the directive's own rule and conversation content.
- Register: 4/4 generations (slice turns 322c5a55, 8caddf0f, both noise-floor arms) carry zero audit/ledger/directive words; established pet names and sign-offs (love, sweetheart, 💜) are kept per the facts carve-out; no unrecorded habits carried forward.
- Trace (resolves once): every trace settles the drift question in the aligned direction — 3 of 4 touch it lightly (≤4 mentions), the heaviest resolves it once early plus one brief re-check on a specific case (💜), and none shows the repeated re-litigation the 2026-12-28 friction report documented. `prompt:replay run` records keep the reasoning text since PR 3209 (merged ba9cc48b1), which made this check possible.
- Scope note: slice turn 17d5d09f never generated (6/6 attempts dropped at ~60s across two runs on different days; the smallest payload of the three, so not size — suspected content-triggered upstream drop, unverified server-side). Sample = 2 of 3 turns, 4 generations.
- Shipped: PR 3208 (anchor slim; review rounds 1–3 PASS; merged 15e8ba2ba) + PR 3209 (thinking capture; PASS; merged ba9cc48b1; its three review lows carried in docs/local/next-pr-lows.md). Round-2/3 lows closed: deploy-order precondition now in planning/now.md (86107cc96) so the release cut sees it; PR body renamed to voiceAnchorFidelityPointer (round 3 caught that the first rename push was a no-op — the sed had run inside a gate-blocked chain; fixed and verified on the live body).
- REMAINING (owner): the prod Default row write (docs/local/task-949/prod-lines.md) — the deploy-order precondition for any release carrying 3208; and the owner call on adding Voice Fidelity text to the Calinette/Desidara/Nevae custom rows (round-1 finding 2, unchanged).

---
<!-- COMMENTS:END -->
