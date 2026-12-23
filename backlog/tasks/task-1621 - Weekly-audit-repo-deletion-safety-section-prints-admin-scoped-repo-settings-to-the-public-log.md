---
id: TASK-1621
title: >-
  Weekly-audit repo-deletion-safety section prints admin-scoped repo settings to
  the public log
status: Done
assignee: []
created_date: '2026-11-30T20:18:00Z'
updated_date: '2026-12-02T21:24:43Z'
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

Probe 2026-12-02 (unauthenticated curl, no token, lbds137/tzurot): ruleset list PUBLIC (both rulesets, ids/names/enforcement); ruleset details PUBLIC — deletion rules per branch (develop refs/heads/develop, main ~DEFAULT_BRANCH), required_status_checks contexts (13-14 each), pull_request/non_fast_forward rules; no bypass arrays present, so today's "not bypassable" lines are public-derived too. CAVEAT: whether a NON-empty bypass array would render unauthenticated is unprobed (repo has none; reopen if one is added). NOT public: delete_branch_on_merge — REST returns null unauthenticated, positive-controlled on facebook/react, microsoft/vscode, torvalds/linux, vercel/next.js (all null while web_commit_signoff_required returns real values; matches the tool's own JSDoc: REST nulls it even for the fine-grained admin PAT — GraphQL is the only read). Ruling (owner, 2026-12-02, AUQ pick relayed by the Deck session): redact the bool on public logs — the publicLog gate ships for the `delete_branch_on_merge` line + finding messages; per-branch lines stay public (probe-proven). Accept-as-public declined. Inference channel (claude-review r1 on PR #2867, documented not closed per its recommendation): public CRITICAL severity + public per-branch lines DETERMINE the bool whenever a branch is deletion-reachable (CRITICAL present = true; absent with a reachable branch = false) — accepted deliberately, alarm over secrecy; recorded in formatRepoSettingsReport's JSDoc and the health.ts section comment.
<!-- SECTION:DESCRIPTION:END -->
