---
id: TASK-1772
title: >-
  Prompt replay command - test prompt variations from Claude Code without a
  deploy
status: Done
assignee: []
created_date: '2026-12-17T12:31:20Z'
updated_date: '2026-12-24T19:31:38Z'
labels:
  - area:prompting
  - size:L
  - state:ready
dependencies: []
priority: medium
ordinal: 1736000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: owner request (Lila, 2026-12-17): test prompt variations by replay directly from Claude Code, without deploying to Railway. Today each prompt question hand-builds its own runner, or needs a dev deploy or an edit to the shared Default system prompt row.

Grounding (read 2026-12-17 at develop 11e65e57e):
- Data source is the DEV database only (Lila, 2026-12-17: prod mirrors to dev nightly). conversation_history, personalities, system_prompts, personas, memories and memory_facts already sync (services/api-gateway/src/services/sync/config/syncTables.ts). The exact prompts are in llm_diagnostic_logs (data.assembledPrompt.messages, plus llmConfig and systemPromptSections), which does not sync today; TASK-1773 adds a one-way copy of the owner's rows.
- TASK-1346 already replayed those payloads against the z.ai endpoint with hardcoded variants: run.mjs, score-v3.mjs, judge.mjs and inspect-logs.mjs. They are gitignored and live in the SECOND checkout, tzurot-b/docs/local/task-1346-eval, not in this one. Use them as the prototype.
- The voice harness (prompt:mine-voice-probes, then eval:voice-replay, voice-judge and voice-verdict) rebuilds prompts from local code, but its arms are hardcoded (services/ai-worker/src/services/eval/voiceArms.ts) and it omits some production blocks (TASK-1010; approximations listed in the voiceReplay.eval.test.ts header).

What: one ops command family, name suggestion prompt:replay, built in two slices.
1. Exact-prompt replay (needs TASK-1773 for production turns; dev's own rows are enough to build and test it). Save a local sample from dev's llm_diagnostic_logs so it outlives the 7 days, then apply variants from a file, with no code edit per variant: replace text inside a named section, replace a whole section, append to the system message, append after history, or remove a tagged block. Run base and variants on the turn's own model and settings, with a model override. This covers Default system prompt wording, hardcoded constraints and post-history instructions.
2. Rebuilt-prompt replay, for PromptBuilder changes and turns older than 7 days. Rebuild prompts from the synced rows with the working tree or another ref, by extending the voice harness. Close TASK-1010 here (missing characterBlurbs and recentDaysDigest) and check rebuilt prompts against the exact logged ones.

Requirements:
- Owner conversations only, with the same filter as mine-voice-probes; output gitignored and mode 600. Print counts, scores and paths by default, never conversation text, so a driver on any lane can run it.
- Dev database only, read-only. No prod access and no owner-run step. State the age of the newest synced turn in the output.
- Always run the base prompt twice, so a difference smaller than normal sampling noise is not reported as a win. Support repeats, interleaving and resume.
- A dry run prints call count and estimated tokens before any spend. Never print API keys.
- A variant whose target text or section is missing fails loudly instead of replaying the base prompt unchanged.
- Scoring: simple pattern counts plus the existing blind, order-swapped voice judge. Let the judge question be set per run, for example agreeableness versus voice fidelity.

Acceptance: from a Claude Code session with no deploy and no database write, one variants file with two wording changes runs on at least 20 saved turns and prints a comparison against base and the base-versus-base noise floor. Tests cover each edit kind and the missing-target failure. The ops CLI reference documents it.

First users: TASK-1739 (post-history line against ledger imagery), the TASK-1346 re-run when a new GLM lands, and the two incidental uses of the word roleplay in the reply prompt (Fourth-Wall Discipline directive; the minors rule in PLATFORM_CONSTRAINTS).
<!-- SECTION:DESCRIPTION:END -->

## Notes

<!-- SECTION:NOTES:BEGIN -->
Slice 1 shipped: PR #2958 rebase-merged 2026-12-18 (automerge on the claude-review round-4 PASS at 32d87603b, after four BLOCK rounds all applied in dispatched fix batches — 14 → 13 → 6 → 3-low findings; the three round-4 lows carried in docs/local/next-pr-lows.md). Acceptance PARTIAL: machinery verified end-to-end at 2 turns (acceptance run accjudge2 + judge smoke); the ≥20-turn run is deferred — trigger: z.ai week reopen Thu 2026-12-24 or Lila's word. TASK-1786 (judge env strip) flipped Done at ship. Remains: slice 2 (rebuilt-prompt replay via the voice harness, closes TASK-1010).
<!-- SECTION:NOTES:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Slice 2 shipped: PR #2973 rebase-merged 2026-12-20 (1ce477980 + fd3dfbb17, R2 claude-review PASS; 5 R2 lows logged in docs/local/next-pr-lows.md; 4 carried #2958 lows folded & fixed; closed TASK-1010). Rebuilt-prompt replay verified live read-only on dev DB (18/20 exact turns matched within 300s trigger window, 18/18 byte parity on S0/S1 static sections, --ref origin/develop worktree clean, prompt:replay run --dry-run verified). Remains: live >=20-turn z.ai replay acceptance run (deferred to z.ai week reopen Thu 2026-12-24 or owner go-ahead).

Deferred trigger: after:2026-12-24 — z.ai week reopen for the live >=20-turn replay acceptance run (or earlier on owner go-ahead).

2026-12-24: the live acceptance run is t1848-normal: 24 rebuilt turns, two wording changes, base twice.

Acceptance run finished 2026-12-24: 88 of 96 calls usable (8 failed: network errors and one rate limit). It printed the comparison against base and the base-versus-base noise floor, on 21, 22 and 19 turn pairs of the 24 saved turns. All acceptance clauses met.
<!-- SECTION:NOTES:END -->
