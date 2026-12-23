---
id: TASK-1877
title: 'Archive summarizer prompt: guard the marker list and fix example 7'
status: To Do
assignee: []
created_date: '2026-12-23T06:33:01Z'
labels:
  - area:ai-worker
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1837000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: two small cards about the same code, folded into one so they ship in one PR. Each old card keeps the detail and the file cites; read it before starting its item.

What:

- [ ] TASK-1237: Guard summarizer prompt's attachment-marker list against QuoteFormatter's status union
  Acceptance: the status union is exported as a const array, and a test checks that each value appears in SUMMARIZER_SYSTEM_PROMPT.
- [ ] TASK-1238: TASK-1226 round-6 nit residue: example 7 pronoun + anyway; archiveSummaryStore fixture versions
  Acceptance: example 7 says "with Jules" and drops "anyway"; the store fixtures read ARCHIVE_SUMMARY_PROMPT_VERSION.

Acceptance: every item above is done or declined with a reason.
<!-- SECTION:DESCRIPTION:END -->
