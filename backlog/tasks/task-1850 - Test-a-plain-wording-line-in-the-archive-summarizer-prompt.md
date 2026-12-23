---
id: TASK-1850
title: Test a plain-wording line in the archive summarizer prompt
status: To Do
assignee: []
created_date: '2026-12-22T03:29:20Z'
updated_date: '2026-12-22T04:48:28Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1812000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: summaries are much shorter than the replies, but what is left keeps nearly the same density of the shared legal and bookkeeping vocabulary. Characters session measured 1,156 memories from an October export: 148 hits in summaries against 1,743 in the full text, but 2.2 against 2.7 hits per 1,000 words, and 18 percent of memories with a hit have a summary that keeps one.

What: try one line in SUMMARIZER_SYSTEM_PROMPT (services/ai-worker/src/services/archiveSummary/archiveSummaryPrompt.ts) asking for plain wording without the character metaphors, and compare old and new on the same sample.

Acceptance: hits per 1,000 words before and after on one sample, with a check that facts and attribution did not get worse (the TASK-1226 defects). Changing the live prompt and re-summarizing old rows is the owner call.
<!-- SECTION:DESCRIPTION:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Related 2026-12-21: TASK-1346 v3 found no gain from removing tic sentences from context on glm-5.4, so a voice benefit from summaries is not established. See TASK-1848 and TASK-1852 before treating this as a voice fix.
<!-- SECTION:NOTES:END -->
