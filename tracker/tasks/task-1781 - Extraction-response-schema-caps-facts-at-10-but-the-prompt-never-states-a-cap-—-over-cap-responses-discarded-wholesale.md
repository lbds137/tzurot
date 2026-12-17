---
id: TASK-1781
title: >-
  Extraction response schema caps facts at 10 but the prompt never states a cap
  — over-cap responses discarded wholesale
status: To Do
assignee: []
created_date: '2026-12-17T23:04:51Z'
updated_date: '2026-12-17T23:07:40Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: high
ordinal: 1744000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: runtime-confirmed on prod during the TASK-1779 outage re-run (2026-12-17). The extraction response schema caps facts at 10 items (services/ai-worker/src/services/extraction/extractionPrompt.ts:31, z.array(extractedFactSchema).max(10), unchanged since shadow-mode commit 3c0c6fb91) and parseResponse fail-to-skips the WHOLE response on overflow (FactExtractionService.ts:375) — a batch whose model response carries 11+ facts writes zero facts, completes as success, and its episodes stay uncovered forever. The tuned prompt (same file, buildExtractionPrompt) actively encourages splitting into more facts and never states any cap, so prompt and response contract disagree. Evidence: re-run window 0ab28f66/aff280f5 returned a 68,484-char JSON, logged "Extraction response failed schema — skipped" issues=[{path:[facts],code:too_big,maximum:10}]; user-visible memory degradation — facts silently never stored. First beta.258 schema-fail 12-13 20:48Z, two minutes after the outage onset (20:46Z); pre-outage occurrence untestable (no transport instrumentation before beta.259).

Owner question: which shape should the fix take? Recommendation: prompt states the cap (return at most 10 facts, most salient first) AND the schema backstop raises to 20 — near-miss responses still land, true overflow still fails visibly (logged skip), no silent truncation. Alternatives: raise the schema cap only (accept bigger batches, no prompt change), or prompt-cap only (schema unchanged). This changes what gets remembered (user-visible), so it needs your word before building.

User-visible semantics if approved: extraction currently throws away any batch whose response exceeds 10 facts; after the fix the model self-caps at the most salient 10 per window (or the schema accepts up to 20 on near-miss), so conversations that previously lost all their facts keep them.

Promote when: owner picks the shape. Then implementation dispatch (schema + prompt + tests in extractionPrompt.test.ts; pin that an 11-fact fixture with the raised cap parses and a 21-fact one still fails).

DECISION (Lila 2026-12-17, in-pane via AskUserQuestion): prompt cap + schema backstop 20 — the prompt gains "return at most 10 facts, the most salient ones"; the schema raises .max(10)→.max(20) so near-miss responses land; true overflow still fails visibly (logged skip, no silent truncation). State moved to ready. Implementation dispatch is the next unit; after it ships + deploys, re-run the 121 outage-window episodes (mechanics + 24h jobId-dedup caveat recorded on TASK-1779).

RELEASE RIDE (Lila ruling via Deck, relayed 18:08 2026-12-17): beta.260 cuts once this merges to develop with green review — all 33 develop commits plus the fix. Dependabot alert 215 gets its disposition at preflight; after the deploy, the 39 outage windows re-run against prod (new jobIds or wait out the 24h jobId dedup from 22:55Z). The release-PR merge still needs Lila's word IN-PANE — a relayed ruling does not clear the session classifier. Report the release tag and the re-run's restored-fact count to Deck (uds:/run/user/1000/cc-socks/3318172.sock).
<!-- SECTION:DESCRIPTION:END -->
