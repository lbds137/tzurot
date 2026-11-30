---
id: TASK-1621
title: >-
  Weekly-audit repo-deletion-safety section prints admin-scoped repo settings to
  the public log
status: To Do
assignee: []
created_date: '2026-11-30T20:18:00Z'
labels:
  - area:tooling
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1607000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the weekly audit reads repo settings with the admin-scoped PAT and prints the deletion-safety verdict to the CI step log — maintainer-only data on a public destination, the same reasoning that redacted advisory detail (TASK-1611). The reviewer notes it is much less sensitive, and the same facts may already be public via the public rulesets API on this repo.
What: probe FIRST whether the deletion-safety facts are already public through the rulesets/branch-protection API (public repo, no token): if yes, record an accepted-as-public ruling (owner call); if no, extend the publicLog redaction to that section.
Acceptance: a recorded ruling with the probe output; redaction shipped if the probe shows non-public data.
Promote when: the next weekly-audit touch or the next security-surface pass.
<!-- SECTION:DESCRIPTION:END -->
