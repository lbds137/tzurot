---
id: TASK-1647
title: >-
  Provenance confusables: pin the confusables.txt version behind line citations
  and the generated table
status: To Do
assignee: []
created_date: '2026-12-03T22:51:23Z'
labels:
  - area:common-types
  - size:S
  - state:ready
dependencies: []
priority: low
ordinal: 1618000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: the eye-row comments and test descriptors cite confusables.txt line numbers (3159, 4109, 4481, 2426) with no file version named (r6 review finding 4 on PR 2874), and FILE_BACKED_CONFUSABLES does not record which file version generated it. confusables.txt line numbers change with every Unicode release, so the citations are unverifiable as they stand and a future regeneration has no recorded input version.

What: establish (by probe, not guess) which Unicode version the security/latest confusables.txt served when the table was captured; name that version in the eye-row citations and record it beside FILE_BACKED_CONFUSABLES (module JSDoc or an exported constant) together with the generation date; if a generator script exists, make the next regeneration record its own input version.

Acceptance: every file-line citation names the version it cites; the generated table provenance (version + when generated) is discoverable from the module itself; a regeneration records the new version without hand-editing prose.
<!-- SECTION:DESCRIPTION:END -->
