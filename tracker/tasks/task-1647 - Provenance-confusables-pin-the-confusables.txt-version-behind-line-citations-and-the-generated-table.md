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

What: establish (by probe, not guess) which Unicode version the security/latest confusables.txt served when the table was captured; name that version in the eye-row citations and record it beside FILE_BACKED_CONFUSABLES (module JSDoc or an exported constant) together with the generation date. Commit the generator itself (r7 review finding 1: the table is described as pure generated data, but neither generator nor input is in the tree, so nobody can re-derive it) — a `pnpm ops` dev command under packages/tooling/src/dev/ with a colocated test, that reads a confusables.txt input, applies the selection rule v2 (skeleton equivalence, letter-shaped, no NFKC fold to the target) plus the eye-block overrides, and emits the FILE_BACKED_CONFUSABLES rows; run it in --check mode in CI so the committed data cannot drift from the generator; the regeneration records its own input version.

Acceptance: every file-line citation names the version it cites; the generated table provenance (version + when generated) is discoverable from the module itself; the generator is committed with a colocated test and a CI --check mode proves the committed data matches its output; a regeneration to a new Unicode version is one command plus a data commit, no hand-editing prose.
<!-- SECTION:DESCRIPTION:END -->
