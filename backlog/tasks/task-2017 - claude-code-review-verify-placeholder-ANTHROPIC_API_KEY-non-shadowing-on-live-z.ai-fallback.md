---
id: TASK-2017
title: >-
  claude-code-review: verify placeholder ANTHROPIC_API_KEY non-shadowing on live
  z.ai fallback
status: Deferred
assignee: []
created_date: '2026-12-28T22:39:36Z'
labels:
  - area:ci
  - size:S
dependencies: []
priority: low
ordinal: 1975000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: split out of TASK-1752 after PR #3173 (39250338f) shipped the sig_matched exit-status capture fix; live verification that claude-code-action does not shadow the placeholder ANTHROPIC_API_KEY remains unverified.

What: on the first real z.ai fallback run of .github/workflows/claude-code-review.yml, inspect the run log to confirm the fallback step authenticates via ZAI_AUTH_TOKEN without ANTHROPIC_API_KEY shadowing it.

Acceptance: observed real fallback run succeeds (or documents any fix needed) and closes this task.

Promote when: after:2027-01-28 (and event: first real z.ai fallback run of claude-code-review.yml)
<!-- SECTION:DESCRIPTION:END -->



