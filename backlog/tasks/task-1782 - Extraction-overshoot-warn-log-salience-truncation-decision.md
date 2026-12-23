---
id: TASK-1782
title: 'Extraction overshoot: warn-log + salience-truncation decision'
status: To Do
assignee: []
created_date: '2026-12-17T23:59:30Z'
updated_date: '2026-12-23T10:46:45Z'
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

Evidence note (2026-12-18, outage re-run diagnosis): this exact silence cost a four-probe investigation. The outage requeue left 12 completed `written=0` jobs; because the wholesale skip logs nothing, distinguishing cap-skip from legit-zero required the queue-state probe, per-job timestamps, and a usage-row fingerprint that came back confounded (GLM reasoning tokens inflate tokens_out) — a warn-log carrying the parsed fact count would have settled it with one log grep. The multi-episode zero-windows (4ep ↔ 13k out, 6ep ↔ 10.6k out, ≤10 facts asked) are the suspected over-20 responses this task's log would make countable.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
2026-12-23, read-only prod logs: 84 extraction groups completed since the 10-fact prompt cap and 20-fact backstop shipped (2026-12-18 to 12-23), with 0 responses rejected by the schema. That is the evidence the recommendation asked for, so keeping the top facts of an over-20 response looks unnecessary. Overshoot between 11 and 20 is still not logged.
<!-- SECTION:NOTES:END -->
