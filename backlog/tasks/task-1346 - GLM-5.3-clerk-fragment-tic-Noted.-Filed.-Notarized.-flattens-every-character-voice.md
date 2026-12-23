---
id: TASK-1346
title: >-
  GLM 5.3 clerk-fragment tic (Noted. Filed. Notarized.) flattens every character
  voice
status: Deferred
assignee: []
created_date: '2026-11-03T19:55:00Z'
updated_date: '2026-11-26T22:11:00Z'
labels:
  - area:ai-worker
  - size:M
dependencies: []
priority: low
ordinal: 20
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: GLM 5.3 replies fill with one-word bureaucratic fragments (Noted. Data. Filed. Notarized.) across every character, so all characters converge on one clerk voice; Lila 11-03: it has killed her enthusiasm to chat with her characters. Community report r/SillyTavernAI (GLM 5.3 dialogue, 11-03) says prompt instructions only tone it down, never remove it.

Grounding: presets already carry frequency/presence/repetition penalties and logit_bias (packages/common-types/src/schemas/llmAdvancedParams.ts:43-49,212), but penalties act within one reply and the tic is cross-turn; logit_bias support on the z.ai plan endpoint is unprobed. services/ai-worker/src/services/ResponsePostProcessor.ts already strips model-learned artifacts in ordered steps (echo strip, wrapper unwrap), the natural home for an output-side strip.

Candidate layers (hypothesis, unmeasured): (1) measure tic rate per model over recent assistant turns; (2) scrub the fragments from prior assistant turns when rendering history, so one occurrence does not self-reinforce (inference: in-context imitation drives the spread); (3) strip standalone clerk fragments in ResponsePostProcessor, logged and counted; (4) a prompt line as a weak extra.

Owner question: may Tzurot deterministically remove standalone clerk fragments from replies and from rendered history, or prompt-only?
Recommendation: strip in both places with a narrow standalone-fragment pattern plus telemetry - prompt-only is reported not to work.

Acceptance: measured before/after tic rate on GLM 5.3 replies; a character legitimately saying a word mid-sentence is untouched; regression tests on the pattern.
Deferred trigger: after:2027-03-15 — minted review date per TASK-1780; the event line (a new GLM model or a 5.4 revision lands on the z.ai plan) rides alongside. Re-look on the date; promote only if the event has fired.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Hold (Lila 11-03): no design pick until the full r/SillyTavernAI thread (38 comments) is read - it has more fixes than the preview. Blocker: Deck building a reddit-post exporter Lila runs (requested 11-03). Owner question above stays open until then.

Ruling (Lila 11-03): moving characters off GLM is ruled out - it means paying another provider (OpenRouter per-token) on top of existing plans. The fix must work on the z.ai plan models; her characters run GLM 5.3 Flash, which shows the same tic.

Sequence (Lila 11-03): thread read -> read-only sweep of conversation_history assistant turns and memories (frequency and shapes of the tic, per model and character; pattern list informed by the thread) -> only then any logic change. Sweep runs against prod as a script Lila runs (classifier blocks prod reads), counts plus shape samples to docs/local only; personal chat content stays on Anthropic lanes.

Correction (Lila 11-03): the sweep reads DEV, not prod - db-sync copies conversation_history and memories nightly (services/api-gateway/src/services/sync/config/syncTables.ts:262,274). No owner-run script needed; the session runs it read-only.

Dev sweep 11-03 (findings: docs/local/glm-tic/findings.md, gitignored): 28% of last-month replies show at least one shape (narrow-pattern floor). In-sentence bureaucratic metaphor 21%, negative definition 6%, standalone fragment only 1.9%, so a deterministic strip reaches a small slice. Metaphor share in memories: 2% Jul 2026 to 25% Sep, lining up with GLM 5.3 arriving in Aug (correlation). Next candidate: dev A/B replay (baseline vs positive voice block vs scrubbed history) after the z.ai reset.

Blocker check 2026-11-26 (lane B): the thread-read hold is cleared (findings.md records the thread signal: negative bans are ignored, a positively framed voice block reportedly suppresses it). The remaining gate is the A/B replay, which findings.md marks "pending Lila": it spends z.ai plan quota (0 banked resets) and sends dev-synced chat history to GLM, which the 11-03 "personal chat content stays on Anthropic lanes" line did not cover. New since 11-03: GLM 5.4 is on the plan (TASK-1515), so the replay should carry a 5.4 arm. A 5.4 without the tic would be a fix in itself, and moving there is a model switch inside the plan, so the "off GLM" ruling doesn't apply. Asked Lila 11-26 for the go.

Replay 2026-11-26 (lane B, docs/local/task-1346-eval, gitignored): Lila's go included a 5.4 arm. A 40-call pilot on the 20-turn prod sample reproduced production (tic in 11% of replies vs 10% originally), but that sample was too low-tic to measure any fix, and 5.4 scored 1 hit vs Flash's 2, which is noise. Cost was about 1 point of the z.ai 5h window per 40 calls. On Lila's second go (11-26), the v2 run is in flight: the 18 tic-bearing turns from a 114-turn prod pull (14 are Emily) × 3 reps × Flash base/base2/voice/scrub + 5.4 base, 270 calls, with rules frozen in preregistration-v2.md. Result lands here.

v2 result 2026-11-26 (preregistration-v2.md, 270 calls, z.ai week 19->20%): voice block INEFFECTIVE (tic rate per 100 sentences rose 1.48 -> 2.21), so candidate layer 4 is dropped; GLM 5.4 NOT LOWER (2.31), so there is no tic reason to switch models; history/memory scrub CANNOT DECIDE (0.95, down 36%, p 0.17, 18 turns too few). The frozen gate proof was mis-sized (3 inserted sentences can move R by only 0.35, below the 0.5 floor); the scorer counted all three. Lila 11-26: bigger replay before any code, meaning a fresh 7-day owner pull from prod (owner-run, docs/local/task-1346-eval/inspect-logs.mjs) and base vs scrub on about 3x the tic-bearing turns. Lila 11-26: her characters now run on GLM 5.4 (her pick, smarter than Flash), so the bigger replay measures base vs scrub on glm-5.4; the 11-03 "her characters run GLM 5.3 Flash" line above is out of date.
v3 result 2026-11-26 (lane B, docs/local/task-1346-eval/preregistration-v3.md): 31 tic-bearing turns x 3 reps on glm-5.4, base/base2/scrub, 279 z.ai calls (week 20->24%, shared meter). Scrub INEFFECTIVE: tic rate per 100 sentences 1.38 vs pooled baseline 1.22, p(lower) 0.72; truncation sensitivity agrees. At Lila's ask (11-26: judge whether the writing represents the character card, not only the tic) a blind pairwise Opus judge was added before scoring: identical-config control showed no winner and no position bias (p 0.83, A-share 0.52); scrub vs base NO DIFFERENCE (p 0.21, leaning base); Flash vs 5.4 on v2 replies NO DIFFERENCE (p 0.065). Decision: no history/memory scrub (layer 2 dropped; layer 4 dropped in v2). Remaining candidate is layer 3, an output-side strip whose reach the 11-03 sweep put at 1.9% of replies; asked Lila 11-26.

Ruling (Lila 11-26): the output-side strip (layer 3) is ruled out; its reach is too small for code that edits character text (11-03 sweep: standalone fragments in 1.9% of last-month replies vs 28% with any tic shape). With layers 2, 3 and 4 closed, the owner question above is answered and this task stays open only as a watch: re-run the v3 replay (docs/local/task-1346-eval, run.mjs + score-v3.mjs + judge.mjs) when a new GLM model or a 5.4 revision lands on the z.ai plan, or prompt assembly changes what prior model text reaches the prompt.

<!-- SECTION:NOTES:END -->
