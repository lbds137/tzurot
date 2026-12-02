---
id: TASK-1628
title: Episode supersession retrieval follow-up polish (PR 2860)
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-02T08:44:46Z'
updated_date: '2026-12-02T20:27:09Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1613000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: PR 2860 (TASK-671) shipped retrieval-side episode supersession demotion, annotation, and forgotten exclusion; round 2-4 reviews surfaced non-blocking follow-up polish items that must live in tracker rather than local notes (runtime PR). What: (1) Surface originalScore and superseded marker on DiagnosticMemoryEntry in DiagnosticCollector.buildMemoryEntry (services/ai-worker/src/services/DiagnosticCollector.ts:165) so future score-penalty calibration does not mix raw and penalized scores. (2) Keep the inline replacement update when MemoryBudgetManager drops a superseded chunk group head under tight token budget (services/ai-worker/src/services/context/MemoryBudgetManager.ts:128) and add a tight-budget seam test. (3) Defer or batch PgvectorSiblingExpander.expandWithSiblings (services/ai-worker/src/services/PgvectorSiblingExpander.ts:56) so discarded over-fetch tail rows do not pay per-group sibling queries, and align clean-turn vs matched-turn chunk-sibling ordering. (4) Replace channelBudgetOverride formula copy in MemoryRetriever.ts with a base-limit seam (channelBudgetBaseLimit) inside PgvectorChannelScoping.waterfallMemoryQuery. (5) Thread captured factsInPromptEnabled into retrieveFactsWithReservedCount so the kill switch is read once per turn. (6) Document and test soft-deleted intermediate facts in episodeSupersessionQuery.ts, add a PGLite LIMIT 200 truncation test proving forgotten rows survive, narrow or document the personaId null arm, label pre-filter MemoryRetriever logs as candidates under over-fetch, document forgotten-successor exclusion in memory-archive spec, and cover the two remaining applyRetrievalOptions branches in MemoryRetriever.test.ts. Acceptance: all items resolved or explicitly dispositioned with unit and PGLite component coverage, pnpm test and pnpm quality green.
<!-- SECTION:DESCRIPTION:END -->
