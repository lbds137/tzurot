---
id: TASK-1782
title: 'Extraction overshoot: warn-log + salience-truncation decision'
status: To Do
assignee: []
created_date: '2026-12-17T23:59:30Z'
labels:
  - area:ai-worker
  - size:S
  - state:owner
dependencies: []
priority: medium
ordinal: 1745000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: claude-review on PR #2952 (findings 2 and 3). The prompt now caps facts at 10 but nothing records when a model overshoots; responses over the 20-fact backstop are still skipped wholesale, so a flagrant overshoot loses the whole episode (the 68k-char outage response would still fail under the new schema — the prompt cap is what fixes the observed case).
What: (1) warn-log in FactExtractionService when parsed fact count exceeds the prompt cap, so overshoots are measurable; (2) owner decision: for responses over 20, keep top-N by salience instead of dropping all.
Owner question: keep top-N by salience for over-20 responses?
Recommendation: warn-log first, decide with its data — if over-20 overshoots are near-zero, rule the truncation out with that evidence.
<!-- SECTION:DESCRIPTION:END -->
