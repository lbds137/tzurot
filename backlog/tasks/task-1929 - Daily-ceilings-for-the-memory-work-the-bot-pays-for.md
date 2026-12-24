---
id: TASK-1929
title: Daily ceilings for the memory work the bot pays for
status: To Do
assignee: []
created_date: '2026-12-24T01:34:28Z'
labels:
  - area:ai-worker
  - size:S
  - state:owner
dependencies: []
priority: medium
ordinal: 1888000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: fact extraction has a daily limit per character only, archive summaries have a global daily cap, and no cap was found for roster blurbs and the recent-days digest (inferred from a search). When the z.ai plan key is absent this work goes to the paid OpenRouter route, and only a boot log line says so.

Owner question: What daily ceilings should apply to memory work the bot pays for, and may it ever use the paid OpenRouter route by itself?
Recommendation: one global daily ceiling for all of it, and the paid route only behind an explicit setting - cheap to build, and it protects the plan without limiting anyone in normal use.

What: measure the real daily counts first, then set the ceiling from them.

Acceptance: a test shows work stops at the ceiling and resumes the next day; without the setting, a missing plan key skips the work and alerts the owner.
<!-- SECTION:DESCRIPTION:END -->
