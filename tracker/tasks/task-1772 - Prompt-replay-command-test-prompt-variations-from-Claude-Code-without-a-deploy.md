---
id: TASK-1772
title: >-
  Prompt replay command - test prompt variations from Claude Code without a
  deploy
status: To Do
assignee: []
created_date: '2026-12-17T12:31:20Z'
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
- Data source is the DEV database (Lila, 2026-12-17: prod mirrors to dev nightly, so nothing needs to read prod). services/api-gateway/src/services/sync/config/syncTables.ts syncs conversation_history, personalities, system_prompts, personas, memories and memory_facts. It excludes llm_diagnostic_logs (the exact messages array of each request, kept 7 days) and the recent-days digests, so exact production prompts are NOT in dev; prompts are rebuilt from the synced rows.
- TASK-1346 already replayed those payloads against the z.ai endpoint with hardcoded variants: run.mjs, score-v3.mjs, judge.mjs and inspect-logs.mjs. They are gitignored and live in the SECOND checkout, tzurot-b/docs/local/task-1346-eval, not in this one. Use them as the prototype.
- The voice harness (prompt:mine-voice-probes, then eval:voice-replay, voice-judge and voice-verdict) rebuilds prompts from local code, but its arms are hardcoded (services/ai-worker/src/services/eval/voiceArms.ts) and it omits some production blocks (TASK-1010; approximations listed in the voiceReplay.eval.test.ts header).

What: one ops command family, name suggestion prompt:replay, built in two slices.
1. Rebuild and replay. Take the owner's own turns from dev, rebuild each prompt with the working tree's PromptBuilder, then apply variants from a file, with no code edit per variant: replace text inside a named section, replace a whole section, append to the system message, append after history, or remove a tagged block. Run base and variants on the character's own model and settings, with a model override. Extend the voice harness rather than starting a second one. This covers Default system prompt wording, hardcoded constraints and post-history instructions.
2. Branch comparison and fidelity. Compare the working tree's PromptBuilder against another ref, so a code change can be judged before it ships. Close TASK-1010 here (missing characterBlurbs and recentDaysDigest), and check rebuilt prompts against exact ones from dev's own llm_diagnostic_logs.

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
