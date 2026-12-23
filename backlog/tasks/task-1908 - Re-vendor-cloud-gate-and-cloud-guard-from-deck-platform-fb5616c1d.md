---
id: TASK-1908
title: Re-vendor cloud-gate and cloud-guard from deck-platform fb5616c1d
status: In Progress
assignee:
  - tzurot
created_date: '2026-12-23T16:34:31Z'
updated_date: '2026-12-23T19:16:35Z'
labels:
  - area:hooks
  - size:S
  - state:ready
dependencies: []
priority: medium
ordinal: 1867000
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
Why: Deck Platform asked on 2026-12-23. Its canonical bin/cloud-gate and bin/cloud-guard moved on (deck-platform fb5616c1d, PR 413 there) and the copies in .claude/hooks/ are behind. Not urgent.

What changes: (1) test-only cloud runs stop at 98, or at the published stop_pct when that is higher, never above 99; (2) when the gate refuses a test-only run, cloud-guard pushes one commit holding cloud-results/RUN/refused.txt to that run cloud-test/ branch, so cloud-test status reports it as refused; (3) a stale /clear mark from another session no longer blocks this one; (4) a timed-out fetch that leaves a ref lock says so.

How: copy both bodies from deck-platform origin/main, keep the tzurot header in cloud-gate.sh (the role paragraph and the VENDORED line), and set body-sha256 to the new body (Deck gives 13025869eac367f5; recompute it). Diff first: on 2026-12-23 the local differences seen were header and comment wording, among them the Unprobed note in the needs-judgment arm. Check that each comment naming a probe still points at a file in this repo. Read push_marker as new code: it pushes with core.hooksPath=/dev/null, so confirm that it can only reach a cloud-test/ branch and that the repo no-verify rule accepts it for a scratch ref.

Touches: .claude/hooks/cloud-gate.sh, cloud-guard.sh and their two .probe.sh files, plus any prose on the 98 stop in .claude/cloud/step0.md and the orchestration skill. Needs a PR (hooks are review-gated) and a visible subagent, since headless workers cannot edit .claude/hooks.

Acceptance: both bodies match deck-platform at the named sha; both probes pass and cover the raised stop and the refusal marker; Deck Platform has been sent the PR number (closes its TASK-1073 AC 4).
<!-- SECTION:DESCRIPTION:END -->
